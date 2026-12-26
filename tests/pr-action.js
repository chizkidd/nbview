// Tests for the pull request Action (.github/actions/pr-diff). The script is taken out of action.yml and run the way
// actions/github-script runs it, with a stand-in for GitHub, so what is tested is exactly what ships.
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const yml = fs.readFileSync(path.join(__dirname, '..', '.github', 'actions', 'pr-diff', 'action.yml'), 'utf8');
const script = yml.slice(yml.indexOf('script: |\n') + 'script: |\n'.length).replace(/^ {10}/gm, '');
const AsyncFunction = (async () => {}).constructor;

const START = '1'.repeat(40), HEAD = '3'.repeat(40), BASE = '4'.repeat(40);
const MARK = '<!-- nbview-pr -->';
const fail = (status, message) => Object.assign(new Error(message), { status });

async function act({ files, comments = [], event = {}, compare, denied, baseUrl = 'https://nbview.org/' } = {}) {
  const log = { created: [], updated: [], asked: [], summary: '', warnings: [] };
  const rest = {
    pulls: { listFiles: async () => files },
    repos: { compareCommitsWithBasehead: async a => { log.asked.push(a.basehead); if (compare) throw compare; return { data: { merge_base_commit: { sha: START } } }; } },
    issues: {
      listComments: async () => comments,
      createComment: async a => { if (denied) throw denied; log.created.push(a); },
      updateComment: async a => { if (denied) throw denied; log.updated.push(a); },
    },
  };
  const github = { rest, paginate: (fn, args) => fn(args) };
  const pull_request = event === null ? undefined : { number: 7, state: 'open', base: { ref: 'main', sha: BASE }, head: { ref: 'fix', sha: HEAD, repo: { full_name: 'ana/r' } }, ...event };
  const core = { info() {}, warning: m => log.warnings.push(m), summary: { addRaw(t) { log.summary += t; return this; }, async write() {} } };
  process.env.NBVIEW_BASE_URL = baseUrl;
  await new AsyncFunction('github', 'context', 'core', script)(github, { payload: { pull_request }, repo: { owner: 'o', repo: 'r' } }, core);
  log.body = (log.created[0] || log.updated[0] || {}).body || '';
  return log;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const nbFile = (filename, status = 'modified', more = {}) => ({ filename, status, ...more });

test('a pull request from a fork links to exact commits, never to branch names', async () => {
  const r = await act({ files: [nbFile('dir/my nb.ipynb'), nbFile('lib.py')] });
  assert.deepStrictEqual(r.asked, [`main...${HEAD}`]);
  assert.strictEqual(r.body, `${MARK}\n### Notebook diffs\n- \`dir/my nb.ipynb\`: [Diff in nbview](https://nbview.org/compare/github/o/r/${START}...${HEAD}/dir/my%20nb.ipynb) · [View](https://nbview.org/github/o/r/blob/${HEAD}/dir/my%20nb.ipynb)`);
  assert.strictEqual(r.created[0].issue_number, 7);
});

test('a merged pull request is measured from the commit GitHub recorded', async () => {
  assert.deepStrictEqual((await act({ files: [nbFile('a.ipynb')], event: { state: 'closed' } })).asked, [`${BASE}...${HEAD}`]);
});

test('new, deleted and renamed notebooks get the links that work for them', async () => {
  const r = await act({ files: [nbFile('new.ipynb', 'added'), nbFile('gone.ipynb', 'removed'), nbFile('b.ipynb', 'renamed', { previous_filename: 'a.ipynb' })] });
  const [, , added, removed, renamed] = r.body.split('\n');
  assert(added.includes(`(new): [View](https://nbview.org/github/o/r/blob/${HEAD}/new.ipynb)`) && !added.includes('compare'), added);
  assert(removed.includes(`(deleted): [View the old version](https://nbview.org/github/o/r/blob/${START}/gone.ipynb)`), removed);
  assert(renamed.startsWith('- `b.ipynb` (was `a.ipynb`): [Diff in nbview]'), renamed);
});

test('if the starting commit cannot be looked up, nbview is left to find it', async () => {
  const r = await act({ files: [nbFile('a.ipynb'), nbFile('gone.ipynb', 'removed')], compare: fail(404, 'Not Found') });
  assert(r.body.includes('(https://nbview.org/compare/github/o/r/pull/7/a.ipynb)') && r.body.endsWith('- `gone.ipynb` (deleted)'), r.body);
});

test('a file name cannot add links or break out of its formatting', async () => {
  const r = await act({ files: [nbFile('a`](https://evil.example) `b\n# c).ipynb')] });
  const line = r.body.split('\n')[2];
  assert.strictEqual(r.body.split('\n').length, 3, r.body);
  assert(line.startsWith('- `` a`](https://evil.example) `b # c).ipynb ``: [Diff in nbview](https://nbview.org/'), line);
  assert(line.includes('c%29.ipynb)'), 'a closing bracket would end the link early');
});

test('the comment is updated in place, and only a comment that is really the marker’s', async () => {
  const comments = [
    { id: 1, body: `quoting ${MARK}`, user: { type: 'User' } },
    { id: 2, body: `${MARK} mine`, user: { type: 'User' } },
    { id: 3, body: `${MARK}\nold`, user: { type: 'Bot' } },
  ];
  const r = await act({ files: [nbFile('a.ipynb')], comments });
  assert(r.updated.length === 1 && r.updated[0].comment_id === 3 && !r.created.length, r);
  const none = await act({ files: [nbFile('lib.py')], comments });
  assert(/no longer changes any notebooks/.test(none.updated[0].body) && !none.asked.length, none);
  const quiet = await act({ files: [nbFile('lib.py')] });
  assert(!quiet.created.length && !quiet.updated.length, quiet);
});

test('a token that may not comment puts the links in the job summary; other failures still fail', async () => {
  const r = await act({ files: [nbFile('a.ipynb')], denied: fail(403, 'Resource not accessible by integration') });
  assert(r.summary.includes('[Diff in nbview]') && /pull_request_target/.test(r.warnings[0]), r);
  await assert.rejects(act({ files: [nbFile('a.ipynb')], denied: fail(500, 'boom') }), /boom/);
});

test('hundreds of notebooks stay under the size GitHub accepts', async () => {
  const r = await act({ files: Array.from({ length: 900 }, (_, i) => nbFile(`folder/notebook-${i}.ipynb`)) });
  const shown = (r.body.match(/Diff in nbview/g) || []).length;
  assert(r.body.length < 65536 && shown > 100 && r.body.endsWith(`And ${900 - shown} more.`), { length: r.body.length, shown });
});

test('no inputs are pasted into the script, nothing is checked out, and other events are ignored', async () => {
  assert(!script.includes('${{'), 'an expression inside the script can run code');
  assert(!/checkout/.test(yml.replace(/^\s*#.*$/gm, '')), 'this Action must never check out the pull request');
  const r = await act({ files: [nbFile('a.ipynb')], event: null });
  assert(!r.created.length);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log('PASS ', t.name); } catch (e) { failed++; console.log('FAIL ', t.name, '\n      ', e.message); }
  }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
})();
