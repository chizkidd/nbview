/* Notebook diff engine: pure functions, no DOM. Used by the Compare view and by the tests.
   diffLines(a, b)          -> [{ t: 'eq' | 'del' | 'add', text }]
   diffCells(aCells, bCells) -> [{ kind: 'same' | 'added' | 'removed' | 'modified' | 'moved', a, b, lines, outputsChanged, outputLines }] */
(function (root) {
  'use strict';

  const MAX_DP = 4000000; // cells in a diff table; bigger inputs fall back to "replace everything"

  const join = s => (Array.isArray(s) ? s.join('') : typeof s === 'string' ? s : '');
  const norm = s => { const t = join(s); return t.includes('\r') ? t.replace(/\r\n?/g, '\n') : t; };
  const stripAnsi = s => (s.includes('\x1b') ? s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '') : s);

  // Longest common subsequence over two arrays of comparable keys; returns matched index pairs.
  function lcs(a, b) {
    const n = a.length, m = b.length;
    if (!n || !m) return [];
    if ((n + 1) * (m + 1) > MAX_DP) return null;
    const w = m + 1;
    const t = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        t[i * w + j] = a[i] === b[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
      }
    }
    const pairs = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) { pairs.push([i, j]); i++; j++; }
      else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) i++;
      else j++;
    }
    return pairs;
  }

  // Longest increasing subsequence of `seq` (values), returned as indices into `seq`.
  function lis(seq) {
    const tails = [], prev = new Array(seq.length).fill(-1);
    for (let k = 0; k < seq.length; k++) {
      let lo = 0, hi = tails.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (seq[tails[mid]] < seq[k]) lo = mid + 1; else hi = mid; }
      if (lo > 0) prev[k] = tails[lo - 1];
      tails[lo] = k;
    }
    const out = [];
    for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = prev[k]) out.push(k);
    return out.reverse();
  }

  // Patience-style alignment: trim the common start and end, anchor on items that occur exactly once on each
  // side, then align what lies between the anchors (small gaps with the exact LCS). Stays fast and sensible
  // on thousands of cells where a plain LCS table would be too big.
  function alignRange(a, as, ae, b, bs, be, out) {
    while (as < ae && bs < be && a[as] === b[bs]) { out.push([as, bs]); as++; bs++; }
    const tail = [];
    while (as < ae && bs < be && a[ae - 1] === b[be - 1]) { ae--; be--; tail.push([ae, be]); }
    if (as < ae && bs < be) {
      const countA = new Map(), posB = new Map();
      for (let i = as; i < ae; i++) countA.set(a[i], (countA.get(a[i]) || 0) + 1);
      for (let j = bs; j < be; j++) posB.set(b[j], posB.has(b[j]) ? -1 : j);
      let anyCommon = false;
      const anchors = [];
      for (let i = as; i < ae; i++) {
        const j = posB.get(a[i]);
        if (j !== undefined) {
          anyCommon = true;
          if (countA.get(a[i]) === 1 && j >= 0) anchors.push([i, j]);
        }
      }
      if (anchors.length) {
        let ci = as, cj = bs;
        for (const k of lis(anchors.map(x => x[1]))) {
          const [i, j] = anchors[k];
          alignRange(a, ci, i, b, cj, j, out);
          out.push([i, j]);
          ci = i + 1; cj = j + 1;
        }
        alignRange(a, ci, ae, b, cj, be, out);
      } else if (anyCommon) {
        const mid = lcs(a.slice(as, ae), b.slice(bs, be));
        if (mid) for (const [i, j] of mid) out.push([as + i, bs + j]);
      }
    }
    for (let k = tail.length - 1; k >= 0; k--) out.push(tail[k]);
  }

  function align(a, b) {
    const out = [];
    alignRange(a, 0, a.length, b, 0, b.length, out);
    return out;
  }

  const TOKEN = /\s+|[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/g;
  const MAX_WORD_LINE = 4000;  // characters per line for the word-level diff
  const MAX_WORD_PAIRS = 300;  // paired lines per cell
  const WORD_SIMILAR = 0.4;

  // Which parts of two similar lines differ: segments for the old line and for the new line, as [{ t: 'eq' | 'chg', text }].
  function diffWords(a, b) {
    const x = a.match(TOKEN) || [], y = b.match(TOKEN) || [];
    const pairs = align(x, y);
    const inX = new Set(pairs.map(p => p[0])), inY = new Set(pairs.map(p => p[1]));
    const runs = (tokens, kept) => {
      const out = [];
      tokens.forEach((tok, i) => {
        const t = kept.has(i) ? 'eq' : 'chg';
        if (out.length && out[out.length - 1].t === t) out[out.length - 1].text += tok;
        else out.push({ t, text: tok });
      });
      return out;
    };
    let shared = 0;
    for (const [i] of pairs) shared += x[i].length;
    return { old: runs(x, inX), new: runs(y, inY), ratio: shared / Math.max(a.length, b.length, 1) };
  }

  // Marks changed words on removed/added lines that sit next to each other and are mostly alike.
  function markWords(lines) {
    let budget = MAX_WORD_PAIRS;
    for (let i = 0; i < lines.length && budget > 0;) {
      if (lines[i].t !== 'del') { i++; continue; }
      const dels = [], adds = [];
      while (i < lines.length && lines[i].t === 'del') dels.push(lines[i++]);
      while (i < lines.length && lines[i].t === 'add') adds.push(lines[i++]);
      for (let k = 0; k < Math.min(dels.length, adds.length) && budget > 0; k++, budget--) {
        const d = dels[k], a = adds[k];
        if (d.text.length > MAX_WORD_LINE || a.text.length > MAX_WORD_LINE) continue;
        const w = diffWords(d.text, a.text);
        if (w.ratio >= WORD_SIMILAR && w.ratio < 1) { d.parts = w.old; a.parts = w.new; }
      }
    }
    return lines;
  }

  function diffLines(a, b) {
    const x = norm(a) === '' ? [] : norm(a).split('\n');
    const y = norm(b) === '' ? [] : norm(b).split('\n');
    const out = [];
    let ai = 0, bi = 0;
    for (const [i, j] of align(x, y)) {
      while (ai < i) out.push({ t: 'del', text: x[ai++] });
      while (bi < j) out.push({ t: 'add', text: y[bi++] });
      out.push({ t: 'eq', text: x[i] });
      ai = i + 1; bi = j + 1;
    }
    while (ai < x.length) out.push({ t: 'del', text: x[ai++] });
    while (bi < y.length) out.push({ t: 'add', text: y[bi++] });
    return markWords(out);
  }

  const SIMILAR = 0.4;           // cells less alike than this are never called the same cell
  const ALL_PAIRS = 40000;       // removed x added cells in one gap that are all tried against each other
  const NEAR = 8, RARE = 8;      // in a bigger gap: how far around the expected place to look, and how common a shared word may be
  const PAIR_BUDGET = 30000000;  // lines and characters read while pairing cells, for the whole notebook

  // Words of three letters or more. Scripts written without spaces count by character.
  const WORDS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}_]{3,}/gu;
  const MAX_WORDS_TEXT = 20000; // characters of a cell that are split into words

  const EDGE_TEXT = 2000;       // longer cells have lines and words enough to go by

  const tally = items => { const m = new Map(); for (const x of items) m.set(x, (m.get(x) || 0) + 1); return { size: items.length, of: m }; };
  // Counted once per cell and kept, since a cell is compared with many others. Blank lines say nothing about likeness.
  const linesOf = c => c.lineTally || (c.lineTally = tally(c.text.split('\n').map(s => s.trim()).filter(Boolean)));
  const wordsOf = c => c.wordTally || (c.wordTally = tally(c.text.slice(0, MAX_WORDS_TEXT).toLowerCase().match(WORDS) || []));

  // The share of two tallies that they have in common, 0 to 1, and the most it could be judging by size alone.
  const most = (x, y) => (x.size && y.size ? (2 * Math.min(x.size, y.size)) / (x.size + y.size) : 0);
  function shared(x, y, work) {
    if (!x.size || !y.size) return 0;
    const [few, many] = x.of.size < y.of.size ? [x.of, y.of] : [y.of, x.of];
    let common = 0;
    for (const [k, n] of few) common += Math.min(n, many.get(k) || 0);
    work.done += few.size;
    return (2 * common) / (x.size + y.size);
  }

  // 0 to 1: how alike two cells of one type are. The best of: lines in common, words in common, and the same start and
  // end, which is what tells for one-liners. Rewritten prose keeps most of its words but none of its lines. Unrelated
  // code shares more words than unrelated prose does, so there words count for less.
  function similarity(x, y, work) {
    const a = x.text, b = y.text;
    if (a === b) return 1;
    const la = linesOf(x), lb = linesOf(y);
    if (!la.size || !lb.size) return la.size === lb.size ? 1 : 0;
    const wa = wordsOf(x), wb = wordsOf(y), byWord = x.type === 'code' ? 0.8 : 1;
    const long = Math.max(a.length, b.length), short = Math.min(a.length, b.length);
    work.done++;
    if (Math.max(most(la, lb), byWord * most(wa, wb), short / long) <= SIMILAR) return 0;
    let p = 0, s = 0;
    if (long <= EDGE_TEXT) {
      while (p < short && a[p] === b[p]) p++;
      while (s < short - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
      work.done += p + s;
    }
    return Math.max(shared(la, lb, work), byWord * shared(wa, wb, work), (p + s) / long);
  }

  // Which added cells are worth comparing with each removed one. All of them in an ordinary gap. In a big one, those
  // around the same relative place, and those that share a word few other cells have, which finds cells that shifted.
  function candidates(removed, added) {
    const n = removed.length, m = added.length;
    if (n * m <= ALL_PAIRS) { const all = added.map((_, j) => j); return () => all; }
    const where = new Map();
    added.forEach((c, j) => {
      for (const w of wordsOf(c).of.keys()) {
        const at = where.get(w);
        if (!at) where.set(w, [j]); else if (at.length <= RARE) at.push(j);
      }
    });
    return i => {
      const js = new Set();
      const mid = Math.round((i * m) / n);
      for (let j = Math.max(0, mid - NEAR); j <= Math.min(m - 1, mid + NEAR); j++) js.add(j);
      let left = 4 * RARE;
      for (const w of wordsOf(removed[i]).of.keys()) {
        const at = where.get(w);
        if (!at || at.length > RARE) continue;
        for (const j of at) js.add(j);
        if ((left -= at.length) <= 0) break;
      }
      return [...js].sort((x, y) => x - y);
    };
  }

  // Pairs the removed and added cells of one gap, keeping their order, so that the pairs are as alike as possible taken
  // together. Taking the first good partner for each cell instead would let a deleted cell claim its neighbour's.
  // Returns [i, j] pairs. This is a heaviest increasing subsequence: best[] is a Fenwick tree of prefix maxima over j.
  function pairGap(removed, added, work) {
    const m = added.length;
    if (!removed.length || !m) return [];
    const near = candidates(removed, added);
    const best = new Array(m + 1).fill(null);
    const upTo = j => { let top = null; for (let k = j; k > 0; k -= k & -k) if (best[k] && (!top || best[k].sum > top.sum)) top = best[k]; return top; };
    for (let i = 0; i < removed.length && work.done < PAIR_BUDGET; i++) {
      const found = [];
      for (const j of near(i)) {
        if (removed[i].type !== added[j].type) continue;
        const like = similarity(removed[i], added[j], work);
        if (like <= SIMILAR) continue;
        const before = upTo(j);
        // Only what is above the threshold counts, so that two doubtful pairs do not outweigh one good one.
        found.push({ i, j, before, sum: like - SIMILAR + (before ? before.sum : 0) });
      }
      // Entered only now, so that a cell never follows itself.
      for (const f of found) for (let k = f.j + 1; k <= m; k += k & -k) if (!best[k] || f.sum > best[k].sum) best[k] = f;
    }
    const pairs = [];
    for (let f = upTo(m); f; f = f.before) pairs.push([f.i, f.j]);
    return pairs.reverse();
  }

  // Cells that carry the same id on both sides, as a map from old index to new index. Jupyter keeps a cell's id when it
  // is edited or dragged. Other tools number cells by position or make new ids on every save, so ids that contradict
  // the text are ignored: a cell found unchanged elsewhere, whose old id now belongs to another cell.
  function sameIds(A, B, pairs) {
    const index = list => {
      const at = new Map();
      for (const c of list) if (c.id) at.set(c.id, at.has(c.id) ? -1 : c.index);
      return at;
    };
    const inA = index(A), inB = index(B);
    let agree = 0, against = 0;
    for (const [i, j] of pairs) {
      if (!A[i].id || !A[i].text.trim()) continue;
      if (A[i].id === B[j].id) agree++; else if (inB.has(A[i].id)) against++;
    }
    const out = new Map();
    if (against * 4 > agree) return out;
    for (const [id, i] of inA) {
      const j = inB.get(id);
      if (i >= 0 && j >= 0 && A[i].type === B[j].type) out.set(i, j);
    }
    return out;
  }

  const MOVE_LENGTH = 10; // shorter cells, such as plt.show(), are too common to call moved

  // Left-over cells whose exact text occurs once in each notebook: the same cell, somewhere else.
  function movedText(A, B, keysA, keysB, usedA, usedB) {
    const once = keys => { const at = new Map(); keys.forEach((k, i) => at.set(k, at.has(k) ? -1 : i)); return at; };
    const inB = once(keysB), out = new Map();
    for (const [k, i] of once(keysA)) {
      const j = inB.get(k);
      if (i >= 0 && j >= 0 && !usedA.has(i) && !usedB.has(j) && A[i].text.trim().length >= MOVE_LENGTH) out.set(i, j);
    }
    return out;
  }

  // The text of a code cell's outputs, for the optional output comparison. Images count as one marker.
  function outputText(cell) {
    const outs = cell && Array.isArray(cell.outputs) ? cell.outputs : [];
    const parts = [];
    for (const o of outs) {
      if (!o || typeof o !== 'object') continue;
      if (o.output_type === 'stream') {
        let t = stripAnsi(join(o.text));
        if (t.includes('\r')) t = t.replace(/\r\n/g, '\n').replace(/[^\n]*\r/g, '');
        parts.push(t);
      }
      else if (o.output_type === 'error') parts.push(stripAnsi(Array.isArray(o.traceback) && o.traceback.length ? o.traceback.join('\n') : `${o.ename || 'Error'}: ${o.evalue || ''}`));
      else if (o.data && typeof o.data === 'object') {
        if (o.data['text/plain'] != null) parts.push(stripAnsi(norm(o.data['text/plain'])));
        else parts.push('[' + (Object.keys(o.data)[0] || 'output') + ']');
      }
    }
    return parts.join('\n').replace(/\n+$/, '');
  }

  // Images in a cell's outputs, kept as data so a changed plot can be looked at rather than described.
  function imageOutputs(cell) {
    const outs = cell && Array.isArray(cell.outputs) ? cell.outputs : [];
    const found = [];
    for (const o of outs) {
      if (!o || typeof o !== 'object' || !o.data || typeof o.data !== 'object') continue;
      for (const mime of ['image/png', 'image/jpeg', 'image/svg+xml']) {
        const data = norm(o.data[mime]);
        if (!data) continue;
        found.push({ mime, data });
        break;
      }
    }
    return found;
  }

  function describe(cell, index) {
    const type = cell && typeof cell === 'object' && typeof cell.cell_type === 'string' ? cell.cell_type : 'raw';
    return {
      index,
      id: cell && typeof cell.id === 'string' ? cell.id : '',
      type,
      text: norm(cell && cell.source),
      outputs: type === 'code' ? outputText(cell) : '',
      images: type === 'code' ? imageOutputs(cell) : [],
    };
  }

  function diffCells(aCells, bCells) {
    const A = aCells.map(describe), B = bCells.map(describe);
    const keysA = A.map(c => c.type + '\u0000' + c.text), keysB = B.map(c => c.type + '\u0000' + c.text);
    let pairs = align(keysA, keysB);
    const ids = sameIds(A, B, pairs);
    if (ids.size) {
      // Line the notebooks up again with the ids deciding, and the text only for cells without one in common.
      const taken = new Set(ids.values());
      pairs = align(keysA.map((k, i) => (ids.has(i) ? 'id\u0000' + A[i].id : k)), keysB.map((k, j) => (taken.has(j) ? 'id\u0000' + B[j].id : k)));
    }

    // Cells that are in both notebooks but out of order: by id, then by text.
    const usedA = new Set(pairs.map(p => p[0])), usedB = new Set(pairs.map(p => p[1]));
    const moved = new Map([...ids].filter(([i]) => !usedA.has(i)));
    for (const [i, j] of moved) { usedA.add(i); usedB.add(j); }
    for (const [i, j] of movedText(A, B, keysA, keysB, usedA, usedB)) moved.set(i, j);
    const from = new Map([...moved].map(([i, j]) => [j, i]));

    const out = [], work = { done: 0 };
    const both = (a, b) => ({ kind: a.text === b.text ? 'same' : 'modified', a, b });
    let ai = 0, bi = 0;
    // The cells between two that line up. What was removed comes first, and a moved cell is listed where it is now.
    const flush = (toA, toB) => {
      const removed = A.slice(ai, toA).filter(c => !moved.has(c.index)), added = B.slice(bi, toB).filter(c => !from.has(c.index));
      const partner = pairGap(removed, added, work);
      partner.push([removed.length, -1]);
      let i = 0, j = bi;
      for (const [pi, pj] of partner) {
        while (i < pi) out.push({ kind: 'removed', a: removed[i++] });
        for (const end = pj < 0 ? toB : added[pj].index; j < end; j++) out.push(from.has(j) ? { kind: 'moved', a: A[from.get(j)], b: B[j] } : { kind: 'added', b: B[j] });
        if (pj >= 0) { out.push(both(removed[pi], added[pj])); i = pi + 1; j++; }
      }
      ai = toA; bi = toB;
    };
    for (const [i, j] of pairs) {
      flush(i, j);
      out.push(both(A[i], B[j]));
      ai = i + 1; bi = j + 1;
    }
    flush(A.length, B.length);
    // Two plots can share the same text marker, so the image data is part of what decides "outputs changed". The
    // lists are compared in place: joining every plot into one key string would copy the whole image payload again,
    // once per side, and a notebook of large plots is megabytes of base64.
    const sameImages = (a, b) => {
      const x = a.images || [], y = b.images || [];
      if (x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) {
        if (x[i].mime !== y[i].mime || x[i].data !== y[i].data) return false;
      }
      return true;
    };
    for (const e of out) {
      if (e.kind === 'modified' || e.kind === 'moved') e.lines = diffLines(e.a.text, e.b.text);
      if (e.a && e.b) e.outputsChanged = e.a.outputs !== e.b.outputs || !sameImages(e.a, e.b);
      if (e.outputsChanged) {
        let cached = null;
        Object.defineProperty(e, 'outputLines', {
          enumerable: true,
          configurable: true,
          get() {
            if (!cached) cached = diffLines(e.a.outputs, e.b.outputs);
            return cached;
          },
        });
      }
      // Only a changed cell, or one added or removed, is ever drawn with its images; the rest would otherwise keep
      // every plot of both notebooks alive for as long as the view is open.
      if ((e.kind === 'same' || e.kind === 'moved') && !e.outputsChanged) {
        e.a.images = [];
        e.b.images = [];
      }
    }
    return out;
  }

  function summarize(entries) {
    const s = { added: 0, removed: 0, modified: 0, moved: 0, same: 0, outputsChanged: 0 };
    for (const e of entries) { s[e.kind]++; if (e.outputsChanged) s.outputsChanged++; }
    return s;
  }

  const api = { diffLines, diffWords, diffCells, summarize, outputText, imageOutputs };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.nbvDiff = api;
})(typeof window !== 'undefined' ? window : globalThis);
