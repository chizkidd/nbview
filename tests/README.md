# Tests

Regression tests for the sanitizer, size limits, input parsing, accessibility and the exports. They run offline: a small local server hosts the site and GitHub is stubbed.

```
npm install
npx playwright install --with-deps chromium
npm test
```

## Options

- `npm test -- <text>` runs only the tests whose name contains that text.
- `BROWSER=firefox npm test` and `BROWSER=webkit npm test` run them in Firefox and Safari’s engine. Install them first with `npx playwright install firefox webkit` (WebKit may also need `npx playwright install-deps webkit` on Linux).
- `CHROMIUM_PATH=/path/to/chromium npm test` uses a Chromium you already have.
- `node tests/live.js` is an optional smoke test against the real GitHub and needs network access. Add `LIVE_VIA_CURL=1` if the browser itself has no internet access. Unauthenticated GitHub API calls are limited to 60 an hour.

## Changelog references

`npm test` runs `node scripts/check-changelog-refs.mjs` before the browser suite. It reads the pull request numbers and commits cited in `CHANGELOG.md` and fails when the commit is not an ancestor of the tag for that section, which catches an entry filed under a release that did not ship it. The Unreleased section, a version heading that has no tag yet, and a shallow clone are skipped and named, so the depth-1 CI checkout does not fail on history it does not have. Cite a new entry as `(#104)`; the Releasing steps in [MAINTENANCE.md](../MAINTENANCE.md) say the same.

## A fresh machine, and CI

Node 20 or newer; the workflow pins 24. There is no lockfile on purpose: `package-lock.json` is ignored, and the two dev dependencies are pinned to exact versions in `package.json`. Install with `npm install`; `npm ci` has nothing to read and fails.

```
npm install
npx playwright install --with-deps chromium
npm test
```

`--with-deps` installs the libraries Chromium needs, and a set of fonts, through the platform package manager, so those three commands work on a bare image. That step needs `sudo` on Linux, which CI images have. If it is refused, install the libraries separately with `npx playwright install-deps chromium`, or point the tests at a browser you already have:

```
CHROMIUM_PATH=/path/to/chrome npm test
```

A browser unpacked by hand also needs its libraries on the loader path:

```
LD_LIBRARY_PATH=/path/to/usr/lib/x86_64-linux-gnu CHROMIUM_PATH=/path/to/chrome npm test
```

GitHub Actions: `.github/workflows/tests.yml` runs those commands in that order, on every pull request and every push to `main`.

Every test runs offline except `node tests/live.js`, which is not part of `npm test`.

## Fonts

The browser tests need no font installed. `harness.js` gives every page the site’s own faces from `assets/fonts/`, so line boxes, wrapping and scrolling measure the same on a machine with none at all. Without that, text falls back to the system faces at the end of each stack, a bare container has none of them, and it collapses to zero height.

Opening the app yourself on a bare Linux machine is the case that needs one: install a font package first, or the page looks empty.

```
sudo apt-get install -y --no-install-recommends fonts-dejavu-core
```

`npx playwright install-deps chromium`, or the `--with-deps` flag above, also pulls in fonts, along with the browser’s other system libraries.

## Files

- `preview.js`: Node tests for the link-preview function in `functions/` (it makes no network requests; no browser).
- `landing.js`: Node tests that every address the two rendered pages print actually resolves: a route with a missing `#` or a missing path segment fails here, not in production.
- `embed.js`: Node tests for the embed Function: which addresses may be embedded, and the headers and shell the frame receives.
- `count.js`: Node tests for the counters: the fixed list of event names, the numbers written, the page and JSON totals, and the Do Not Track opt-out.
- `auth.js`: Node tests for the sign-in Function: status, the redirect and its state cookie, the code exchange, revocation, and the failure message.
- `pr-action.js`: Node tests for the pull request Action: its script is taken from `action.yml` and run against a stand-in for GitHub.
- `sw.js`: Node tests for the offline shell: what it caches, what it never caches, and when a cached copy is refreshed.
- `prose.js`: Node tests that no tracked text file outside `assets/vendor/` uses an em dash or en dash, and that the Markdown prose and the visible text of the rendered pages keep their curly quotes and plain spaces, so the docs and the page copy cannot drift back to straight punctuation.
- `harness.js`: starts the server (sending the headers from `_headers`, so tests run under the real CSP) and browser and stubs GitHub (`open()`), gives every page the repo’s own fonts so layout does not depend on the fonts a machine has installed, plus small notebook builders.
- `run.js`: the tests, one `test(name, fn)` each. Every test also hands the text it leaves on screen to a final test, which checks that the viewer’s own copy has no straight punctuation.
- `png.js`: reads a screenshot and reduces it to the average colour of blocks, so a visual baseline compares layout and colour instead of pixel-for-pixel output.
- `visual/`: the committed screenshots the visual tests compare against. After a deliberate visual change, regenerate them with `UPDATE_VISUAL=1 npm test -- "visual"` and look at the new images before committing them; a mismatch writes the actual screenshot to `tests/out/visual-<name>.png`.
- `live.js`: the optional real-GitHub smoke test.
