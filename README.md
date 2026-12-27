# nbview

[![tests](https://github.com/chizkidd/nbview/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/chizkidd/nbview/actions/workflows/tests.yml)

A client-side Jupyter notebook viewer for GitHub repos (public, and private with a read-only token). No server: the browser fetches the `.ipynb` straight from GitHub and renders it, so there’s nothing to crash or queue.

**Live at [nbview.org](https://nbview.org)**

## What it does

- Browse any user, org or repo (`chizkidd`, `owner/repo`, or a pasted GitHub URL), and click the branch or tag pill in the breadcrumbs to switch refs without leaving the current folder or notebook (branches and tags load only when opened)
- See every notebook in a repository on one page with **All notebooks** in a folder toolbar, ordered by path, or newest first with last-commit dates when a token is saved, with a live path filter and a toggle back to path order (long folders and repository lists also filter in place)
- Render `.ipynb` files: markdown, LaTeX (KaTeX), syntax-highlighted code, text, HTML tables (with **Copy CSV** and **CSV** download), images and plots (with **Save**), SVG, audio and video outputs, ANSI-colored tracebacks, progress bars, plus click any `In [n]:` or output prompt to collapse or expand individual cells (author `collapsed`, `source_hidden`, `outputs_hidden` and `hide-input`/`hide-output` metadata are honored automatically)
- An image hosted anywhere other than GitHub appears as **Image from example.com** with a **Show** button until it is clicked, so simply opening a notebook cannot make your browser call the author’s server; audio and video from elsewhere become a link that names the host
- Inspired by nbviewer: Jupyter classic typography, Pygments-style Python colors, upright math, and long equations that wrap instead of running off the page
- Open notebooks from any direct `.ipynb` URL that allows cross-origin reads, from a Hugging Face Hub, GitLab or Codeberg blob link, from a gist link (including multi-notebook gists with file switcher tabs and pinned gist revisions), or from a local file
- Open and compare notebooks from **private repos** with a fine-grained GitHub token (Contents: Read-only), or with one-click **Sign in with GitHub** where the site has a GitHub App configured
- nbviewer links work too: paste one into the box, or just change `nbviewer.org` to `nbview.org` in the address bar
- Shareable URLs, e.g. `nbview.org/github/owner/repo/blob/main/path/to/notebook.ipynb`, `/github/owner/repo`, `/gist/{id}/{file}`, `/compare/github/owner/repo/old...new/path.ipynb` and `/compare/github/owner/repo/pull/12/path.ipynb` (the `#/...` forms work too), with tailored link-preview cards (file name, cell number, repo/folder or diff summary) when pasted into Slack, Reddit, X and similar, plus a “Copy link” button on every notebook and GitHub diff, a **Copy** button on every code cell, and a `#` button on every cell that copies a link straight to that cell at the commit (`...?cell=12`)
- A Contents menu built from the notebook’s headings, Find in notebook (press `/`; matches highlight in code, text and outputs, even in very large notebooks, with next and previous), keyboard shortcuts (press `?` or click `?` in the top bar for the list; `j`/`k` step cells or Compare changes), a **Notebook notes** summary when a notebook has errors, out-of-order runs, unexecuted code or heavy outputs, plus hide code, hide outputs, line numbers, wrap long lines, download, open in Binder (standard JupyterLab, so widgets work) or Colab
- Compare notebooks: use Compare on any GitHub notebook (pick another branch from clickable pills, enter a tag or commit, pick any earlier commit in the file’s history, filter that list by message, author or date, or paste a different notebook, even on branches with `/` in their name, public or private), on a gist (earlier revisions), on a local file or a notebook opened by URL; or compare any two notebooks by link, gist link or `owner/repo/path.ipynb` (different repos and branches are fine), two local files, or one of each: a link on one side and a file from disk on the other. A comparison with a file on either side has no address to share, because the file stays in the browser, so **Swap sides** on the result flips the two sides where they are. Changed lines highlight the changed words, and changes show cell by cell, in one column (unified) or side by side, with optional output changes. A changed image output, such as a plot, can be inspected **Side by side**, with a **Slider** curtain, or as a **Pixel diff** highlight, a notebook renamed between the two versions is compared by following its old path, and any diff can be downloaded with **Export HTML** as a self-contained, script-free HTML report.
- Plotly charts can run: a chart that was saved with its data shows a “Run interactive chart” button, and clicking it zooms, pans and hovers inside an isolated frame (off until you click)
- Export a notebook as a Python script, Markdown, a standalone HTML page, or a PDF (via your browser’s print dialog), all built locally in your browser
- Download a **clean copy** of the notebook itself: outputs and execution counts removed, or only the markdown cells, so a notebook can be shared without uploading it anywhere
- **Embed** a notebook: the Embed dialog builds an `<iframe>` snippet for `/embed/...` with optional cell ranges (`?cells=2-5`), `?hide-code=1`, `?hide-outputs=1`, and `?theme=light|dark`, and posts its rendered height (`nbview:height`) so host pages can auto-resize the frame (the rest of the site still can’t be framed)
- Notebooks you open are kept in this browser (alongside the cached syntax and math libraries) so they still read with no network; the home page lists them on a **Saved for offline reading** shelf with per-notebook remove, a one-click clear button, and `offline` badges on **Recently opened**
- Light and dark mode, following your system until you pick one
- **Browser extension and PR Action (optional):** install the zero-permission [browser extension](extension/README.md) for one-click **Open in nbview** and **Diff in nbview** buttons directly on GitHub, or add the reusable [PR diff Action](.github/actions/pr-diff/README.md) to post `nbview.org` diff links on pull requests touching `.ipynb` files

nbview is an independent project and is not affiliated with Project Jupyter or nbviewer.

## Limits

- The notebook list reads the repository tree in one request. With a token saved it also asks for each notebook’s last commit, one request per notebook for up to 100 notebooks, and orders the list newest first; signed out, or past 100 notebooks, the list is ordered by path and says why.
- Folder browsing and gists use the GitHub API: 60 requests/hour per IP without a token. Sign in, or add a token via the “Private repos” button in the top bar, for 5,000/hour. Opening a public notebook uses raw.githubusercontent.com and doesn’t count. Opening a private notebook uses one Contents API request (with the token).
- API responses are cached in the tab (sessionStorage). Signed out, a copy is reused for 30 minutes without asking GitHub again, because even a 304 spends one of the 60 requests an hour: a scripted session of 20 folder, repository and notebook visits over an hour took 6 requests instead of 16 at five minutes. With a token the copy is fresh for 5 minutes and is then revalidated with GitHub’s ETag, which answers 304 with no body when nothing changed. That saves bytes, not time: `If-None-Match` is not a CORS-safelisted header, so the browser sends a preflight first, and I measured two requests on the wire for a revalidation against one for a plain GET.
- Notebook JavaScript is never executed. Bokeh outputs are skipped, and ipywidgets show only their saved state, read-only (progress bars, labels, HTML, values; open the notebook in Binder or Colab to use them); static images, tables and text render normally. The one exception is Plotly figures that were saved as data: they only run after you click “Run interactive chart”, inside a frame the browser isolates from this page (no access to your tokens, storage, cookies or the page, and no network), using the Plotly library served from this site. Charts over about 3 million values or with more than 200 traces don’t run, and at most 8 run at once.
- HTML in notebooks is sanitized: scripts, forms and form controls are removed, and author CSS is limited to colors, borders, fonts and layout (no positioning, no `url()`), scoped to the cell it came from. Only http and https notebook links are accepted.
- Size limits keep one cell from freezing the tab: notebooks over 10 MB (including local files) ask before opening, outputs over 1 MB sit behind a “Show output” button, code cells over 200 KB are shown without syntax colors, and equations over 4,000 characters or 40 levels of nesting, or beyond the first 2,000 in a notebook, are shown as plain TeX. A cell that fails to render is replaced by a notice with its raw source.
- Safari is slower than Chrome and Firefox on very large notebooks: about 3x slower for thousands of cells, and a single markdown cell with over 1 MB of text and no spaces or line breaks can freeze the tab for many seconds.
- Compare’s history list follows the notebook’s current path, which is what GitHub’s commits API reports for a path, so after a rename or move the list starts at the rename and the dialog says so. Comparing across a rename still works: when one side is missing, Compare asks GitHub what was renamed between the two versions and reads the old path, then says which path it followed.
- Private repos need a token with **Contents: Read** access to them, and with a token saved your own repository list includes them (other people’s lists show public repos only). Create a fine-grained token and select only the repos you want to read; a classic token with no scopes only covers public repos. nbview only ever reads with the token, and it never leaves this browser except to api.github.com. Sign in with GitHub is read-only too: it covers only the repos you pick on GitHub and lasts eight hours, after which you sign in again (an organization’s repos may need an owner’s approval). A site still on the older OAuth app gets a token that can also write; its dialog says so. With Sign in with GitHub, the only server-side step is exchanging GitHub’s one-time code for that token; no notebook content is ever sent to it.

## Privacy

- Notebooks are fetched and rendered in your browser. There is no nbview server that sees them. Link previews are built from the address alone (file name and repo), never from the notebook’s contents.
- Images in a notebook are held back unless they come from GitHub’s own file hosts, the normal case for saved plots and relative paths. Anything else is shown as **Image from example.com** with a **Show** button and is fetched only when clicked, so a third-party host learns neither your IP address nor which notebook you are reading. The same goes for every other way HTML, SVG or CSS can load a file. Every image is also requested without a Referer. Everything else (scripts, math fonts, page fonts) is served from nbview.org itself.
- The optional GitHub token, your recently opened list and (after a sign-in) your GitHub account name stay in this browser’s local storage. Copies of notebooks you open are kept in IndexedDB for offline reading, capped at twelve notebooks and 8 MB, and cleared from the home page. The token is sent only to api.github.com, never to raw.githubusercontent.com or to notebook image hosts. Use a fine-grained token limited to the repos you need, with Contents: Read-only.
- nbview.org uses Cloudflare’s privacy-focused analytics (page views, no cookies). The same points, at more length, are on `/privacy`, linked from the home page.
- Page-view analytics cannot see a notebook screen, because the viewer is one hash-routed page. So the page posts one word to `/count` (`open`, `compare`, `embed`) and the Function adds one to a counter in the KV binding `COUNTS`; totals print at `/count`, a page anyone can open, and the same numbers are JSON at `/count?format=json`. Nothing about the visitor is stored, no cookie is set, and a browser sending Do Not Track or Global Privacy Control is not counted. Bind the namespace once (Workers & Pages → the project → Settings → Bindings → KV namespace, variable name `COUNTS`); without it the endpoint answers 204 and records nothing.

## Development

There is no build step: the repo is served as-is by Cloudflare Pages, and every push to `main` deploys to nbview.org.

### Folder structure

```
nbview/
├── index.html           page shell and static home text
├── _redirects           nbviewer-style /url and /urls paths -> /#/... routes (the domain swap)
├── functions/           /github, /gist and /compare: redirect to the viewer, and answer link-preview crawlers with a card made from the link
│                        /embed: the same page without the toolbar, framed by other sites; /auth: optional GitHub sign-in
│                        /compare-jupyter-notebooks and /view-ipynb-from-github: rendered pages for the two searches the
│                        viewer answers, since the app itself is one hash-routed page a crawler cannot index;
│                        /privacy: what stays in the browser, what goes to GitHub, what the site records
│                        /count: one word per notebook opened, comparison shown or embed, and nothing else;
│                        the totals it holds, printed as a page for anyone who asks
├── manifest.webmanifest  name, colours and icon for a home screen install
├── favicon.ico          the tab icon browsers request by name, alongside the SVG and PNG ones
├── _headers             security headers: strict CSP (no forms, only this site can frame it, scripts from this site only)
├── sw.js                the service worker: an offline copy of the shell, stamped CSS and JS, and lazy syntax/math libs
├── sandbox/plotly/      the page inside the isolated chart frame
├── robots.txt           allow all crawlers, points to the sitemap
├── llms.txt             plain-language summary and link formats for AI agents (llmstxt.org)
├── sitemap.xml          the home page, the two guide pages and the privacy page
├── .well-known/
│   ├── ard.json         an empty Agentic Resource Discovery manifest: nbview publishes no MCP server or agent,
│   │                    so the endpoint says so instead of answering with the app shell
│   └── security.txt     how to report a security problem
├── assets/
│   ├── css/style.css
│   ├── js/
│   │   ├── app.js       routing, GitHub fetching, notebook rendering
│   │   ├── export.js    builds the .py, .md, .html, diff .html and clean .ipynb exports
│   │   ├── diff.js      cell and line diff used by Compare
│   │   ├── embed-boot.js  turns an /embed/... address and options into the viewer's route and reports height
│   │   ├── auth-callback.js  hands a sign-in token to the page that opened it
│   │   └── theme.js     restores light/dark theme before first paint
│   ├── icon.svg         the [ ] cell mark, used for the tab icon and the wordmark (with favicon-16/32/48, apple-touch-icon, icon-512)
│   ├── fonts/           Inter, JetBrains Mono and Source Serif 4 (self-hosted, Latin)
│   ├── vendor/          marked, DOMPurify, highlight.js, KaTeX, served from this site (no CDN)
│   ├── screenshots/     captures of the home page for the install prompt
│   ├── og-light.png     1200x630 link-preview image (og-dark.png is the dark variant)
│   └── og-dark.png
├── .github/actions/pr-diff/  reusable GitHub Action that comments nbview diff links on notebook PRs
├── extension/           Manifest V3 browser extension (Open in nbview and Diff in nbview buttons on GitHub)
├── scripts/check-changelog-refs.mjs  fails when a changelog entry cites a commit outside its release tag
├── scripts/stamp-assets.mjs  writes the ?v= content hash for CSS and JS into index.html and functions/embed/[[path]].js
├── tests/               regression tests (Playwright)
├── package.json         dev dependencies for the tests only
├── CHANGELOG.md
├── MAINTENANCE.md       yearly and per-release chores
├── LICENSE
└── README.md
```

### Run locally

`python3 -m http.server` in this folder, then open http://localhost:8000. The `_redirects` rules and the `functions/` link previews only apply on Cloudflare Pages, not locally.

### Tests

`npm install && npx playwright install --with-deps chromium && npm test` (there is no lockfile: the two dev dependencies are pinned exactly in `package.json`). More options, other browsers and the setup for a bare machine or CI are in [tests/README.md](tests/README.md).

CSS and JS are requested with a content hash (`?v=…`), so a deploy can never pair new markup with a stylesheet a browser cached earlier. After editing those files, run `npm run stamp`; `npm test` fails if the stamp is stale. The hash is what does the work: Cloudflare Pages sends its own four-hour `Cache-Control` for assets and ignores one set in `_headers`, so a repeat visit revalidates because the URL changed, not because a header asked it to.

The changelog is checked the same way: `npm test` fails when an entry cites a pull request or commit that is not an ancestor of the tag for its section, so an entry filed under the wrong release is caught before it ships. New entries cite theirs as `(#104)`.

The home page, a notebook and a folder are also compared against committed screenshots, so a layout or colour change that still passes every text test fails the build. After a deliberate visual change, regenerate them with `UPDATE_VISUAL=1 npm test -- "visual"` and look at the new images before committing.

An installed copy runs from `sw.js`: the page, its stamped CSS and JS, and the icons are cached on install, so repeat visits paint from disk and the app still opens with no network. Navigations are fetched from the network first, so a deploy takes effect on the next load. `/auth/*` and `/embed/*` are never cached. Notebooks you open are kept separately in IndexedDB (at most twelve, 8 MB in total and 2 MB each, oldest dropped first), so a saved notebook reads with no network and says when it was saved; opening a notebook you have not saved offline shows the offline page.

### Optional: GitHub sign-in

Private repos work with a pasted token out of the box. One-click sign-in needs a GitHub App, which is configured on the hosting side, not in the repo:

1. Register a GitHub App with the callback URL `https://nbview.org/auth/callback` (for a preview deployment, that deployment’s `/auth/callback`). Keep **Expire user authorization tokens** on, turn the webhook off, and give it one repository permission: **Contents: Read-only**. Let any account install it.
2. Generate a client secret. No private key is used.
3. Set these for the Pages project, then redeploy: `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` (as a secret) and `GITHUB_APP_SLUG`, the last part of the App’s public link (`github.com/apps/<slug>`).

The token dialog shows the sign-in button only when `/auth/status` reports a sign-in. The App’s token reads only the repositories the user picks and ends after eight hours; the refresh token GitHub sends with it is dropped on the server. `/auth/logout` revokes the token with GitHub when it is removed here.

The older setup, a GitHub OAuth app with `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`, still works when no App is set, but its token can read and write every repository the user can. When moving to the App, leave both old values in place for a week or two: nbview uses them to revoke the old tokens as people come back. Then delete the OAuth app, which ends the rest.

### Upkeep

Yearly and per-release chores are in [MAINTENANCE.md](MAINTENANCE.md).

See [CHANGELOG.md](CHANGELOG.md) for what changed in each release.
