# Changelog

All notable changes to nbview. Dates are when the release’s last change landed on `main`. Versions below 1.0 may still change how things work.

## [Unreleased]

### Security
- **Updated libraries.** DOMPurify 3.5.3 fixes published security advisories in 3.4.16; nbview does not use the options they affect. Also updated: marked 18.4.5, highlight.js 11.13.0, KaTeX 0.19.8 and plotly.js 4.4.0.
- **A notebook can no longer make your browser call another host by itself.** The guard that holds back outside images only looked at a plain `<img src>`, so a notebook could still make the browser call its author’s server, and hand over the reader’s IP address, through `srcset`, `<picture>`, addresses without `https:`, audio and video, video posters, SVG images, filters, fills and masks, table backgrounds, and CSS that hid `url()` behind `var()` or an escape. All of these are now removed or held back before the HTML reaches the page, in notebooks, folder READMEs and saved widgets, and the Content-Security-Policy only plays media from GitHub or from inside the notebook. Audio and video from elsewhere appear as a link that names the host.
- **Relative images in HTML outputs load from the repo.** They used to be requested from nbview.org, which showed a broken image and told the site a file name out of the notebook. A local file’s relative images are no longer requested at all.
- **Sign in with GitHub can be read-only.** With a GitHub App configured, signing in gives nbview read access to the repositories you pick on GitHub and nothing else. It ends after eight hours; after that public repos keep working and the top bar says **Sign in again**. The longer-lived token GitHub offers for renewing a sign-in is dropped on the server. The dialog, your own repository list and the error for a private repo all link to the page where repositories are picked.
- **Old sign-ins that could also write are retired.** On your next visit after a site switches to the App, nbview revokes the old token with GitHub and asks you to sign in again. A site that still uses the older OAuth app says plainly that its token can write.
- **Signing out reports whether GitHub revoked the token.** `/auth/logout` used to answer success even when GitHub could not be reached.
- **The sign-in token is no longer placed in the token box.** Only a token you pasted yourself is shown there for editing.

- **A notebook cannot pose as part of the page.** Notebook HTML could reuse the page’s own ids and class names. A notebook could turn off the keyboard shortcuts with an open `<dialog>`, look like nbview’s own Find bar, or make the branch menu’s code send requests to GitHub. Ids from a notebook now carry the `user-content-` prefix GitHub uses, names that belong to the page are set apart, and dialogs, pop-ups, `<template>`, tab order and data attributes are removed. Links, table styles and SVG references inside a notebook still work.
- **The browser now refuses unchecked HTML.** The site’s policy turns on Trusted Types, so in browsers that support it (Chrome, Edge and recent Safari among them) text can only become HTML through the notebook sanitizer or one small helper that strips anything able to run. The chart frame is exempt because Plotly needs it; it stays sandboxed.
- **A larger attack collection in the tests.** More than 30 attempts to get a script past the sanitizer run as an HTML output, in Markdown, in a widget and again in the exported `.html` file with its own protection removed. None of them ran, before or after these changes.

### Fixed
- **Compare matches the right cells.** An edited cell could be paired with a deleted neighbor, and the wrong cell shown as removed. Cells are now matched by the best fit for the whole stretch. Reworded Markdown is recognized by its words, so a rewritten paragraph is one modified cell more often, and a cell rewritten in place is recognized by its Jupyter cell id.
- **Long runs of edited cells stay readable.** Past 200 edited cells in a row, all of them turned into removed plus added cells.
- **Pull request diffs show only what the pull request changes.** The browser extension and the PR Action compared with the base branch as it is now, so everything merged since the pull request started showed up as if it had been undone. On one real pull request that changed a single cell, 125 cells were shown as changed. Both now start from the commit where the pull request split off.
- **Pull requests from forks work in the extension and the PR Action.** They looked for the fork’s branch in the original repository. The Action’s setup now uses `pull_request_target`, because GitHub does not let a `pull_request` workflow comment on a fork’s pull request. **If you already use the Action, update your workflow file** as its README shows. Where it may not comment, the links go to the job summary.
- **New and deleted notebooks can be compared.** A notebook that exists on one side only shows every cell as added or removed, instead of an error, and a renamed one is found under either name.
- **Embedded notebooks load again.** The embed page’s own security policy blocked the `<base>` tag it relies on, so its scripts and fonts were requested from the wrong address and every embed showed an error. The tests now load the real embed page, under its real policy, inside another site’s page.
- **An unclosed tag no longer spills into the next cells.** A Markdown cell with an unclosed `<a>`, `<b>` or `<font>` turned the cells after it into part of the link, or bold, or colored.
- **Links to a place in the notebook work in more cases.** They now find `<a name="...">`, headings whose id is a common word such as `links`, and targets linked from an HTML output, which used to open a new tab.

### Added
- **Moved cells.** Compare shows a cell that moved as one entry, with its old and new position and any edits, instead of one removed and one added cell.
- **Links to a pull request’s changes.** `/compare/github/owner/repo/pull/12/path.ipynb` shows what a pull request changes in a notebook and follows new commits. It costs two GitHub API requests. With a read-only sign-in, which cannot read a private repository’s pull requests, the commits are used instead and the default branch is assumed.
- **Only what changed on a branch.** When two branches are compared, a button leaves out what changed on the older side in the meantime.
- **Browser extension for GitHub.** Added a zero-permission Manifest V3 extension in `extension/` (Chrome, Brave, Edge and Firefox 109+) that injects **Open in nbview** on `.ipynb` file pages and **Diff in nbview** on GitHub pull request and branch-compare diffs.
- **Reusable PR diff GitHub Action.** Added `.github/actions/pr-diff/action.yml` so any repository can automatically post and update a single PR comment with **Diff in nbview** and **View** links for changed `.ipynb` files.

### Performance
- **Faster notebook rendering.** Configured DOMPurify once with `RETURN_DOM_FRAGMENT` (eliminating repeated config parsing and double/triple HTML serialization), batched markdown sanitization per chunk, flushed cells in `DocumentFragment` batches with macrotask yields after the first painted frame, skipped `renderMathInElement` on math-free cells, loaded `highlight.min.js` and KaTeX only when a notebook needs them, optimized `pyHighlight` regex tokenization and `outputSize` byte counting, and short-circuited `collapseCR` and `ansiToHtml` when no control characters are present.
- **Faster Compare diffs and pixel diff.** Deferred cell output line/word diffs in `assets/js/diff.js` behind a memoized lazy getter until **Show output changes** is enabled, short-circuited `lcs()` on disjoint line ranges, skipped redundant regex passes when no `\r` or ANSI escapes are present, and added a `Uint32Array` fast-skip for identical RGBA pixels in `paintPixelDiff`.
- **Faster Find in notebook.** Pre-filtered cells by `textContent` and pruned `FIND_SKIP` element subtrees instead of calling `.closest()` on every text node.

## [0.15.0] - 2026-12-02

Export diffs as standalone HTML, inspect plot changes with a slider or pixel diff, browse saved offline notebooks, switch branches and tags lazily, collapse cells, read multi-notebook gists, and configure embeds.

### Added
- **Standalone HTML diff export.** Compare now has an **Export HTML** button that saves the rendered diff (including side-by-side plot diffs, active layout and outputs state) as a single self-contained, script-free HTML file with an inline Content Security Policy. (#118)
- **Visual plot diff modes.** Changed image outputs in Compare can now be inspected **Side by side**, with a draggable **Slider** curtain, or as a **Pixel diff** highlight canvas reporting how many pixels changed. (#118)
- **Visible offline reading shelf and complete offline precache.** The home page now lists saved notebooks under **Saved for offline reading** with direct links, saved dates, sizes and per-item **Remove** buttons, and marks saved items with an `offline` tag on **Recently opened**. The service worker now precaches the lazy-loaded highlight.js and KaTeX bundles alongside the shell so offline notebooks keep full syntax coloring and math. (#118)
- **Lazy branch and tag switcher.** Clicking the branch or tag pill in repository, folder, All notebooks or notebook breadcrumbs opens a switcher that fetches branches and tags only when clicked, filters lists longer than ten refs in place, and switches refs without leaving the current path. (#118)
- **Shareable `/compare/...` URLs and richer link-preview cards.** Added `/compare/*` Pages Function and `_redirects` backup support plus a **Copy link** button on GitHub comparisons, and extended crawler preview cards to cover comparisons, `?cell=N` cell links, repositories, folders, All notebooks and multi-file gists. (#118)
- **Per-cell collapse/expand and Jupyter cell metadata.** Clicking any `In [n]:` or output prompt collapses or expands that cell’s code or outputs in place, and author metadata (`metadata.collapsed`, `metadata.jupyter.source_hidden`, `metadata.jupyter.outputs_hidden`, and `hide-input`/`hide-output` tags) is honored on open while keeping Find, print and HTML exports clean. (#118)
- **Multi-notebook gist support.** Gists containing multiple `.ipynb` files now render in place with a file switcher tab bar (`#/gist/{id}/{file}`) and gist breadcrumbs instead of redirecting to raw URLs, and pinned gist revisions (`#/gist/{id}/{rev}` and `#/gist/{id}/{rev}/{file}`) work directly. (#118)
- **Smarter embeds.** `/embed/...` now accepts `?cells=2-5`, `?hide-code=1`, `?hide-outputs=1` and `?theme=light|dark`, posts `{ type: 'nbview:height', height }` to the parent page for auto-resizing, stamps `embed-boot.js?v=...`, and exposes interactive option controls in the **Embed** dialog. (#118)
- **Branch picker in Compare dialog.** Opening **Compare** on a GitHub notebook now lists the repository’s other branches as clickable pills below the version field, sharing the session cache with the breadcrumb switcher. (#120)

### Changed
- **Wider notebook layout.** Widened the rendered notebook container from `1000px` to `1200px` and trimmed the prompt gutter from `15ex` to `10.5ch`, giving code cells and outputs more horizontal room on desktop. (#119)

### Fixed
- **Slash-containing branch names in pasted GitHub URLs.** Opening or comparing pasted GitHub URLs whose branch names contain `/` (such as `feat/cross-gpu-infra`) now resolves the full branch name on 404 via cached repository branches, including on private repositories. (#121)

## [0.14.0] - 2026-11-27

Copy code, tables and plots straight from cells, filter and sort listings in place, navigate by keyboard, compare a link with a local file, and open notebooks from more hosts.

### Added
- **Copy code, copy or download tables as CSV, and save plots.** Code cells now have a **Copy** button next to `#` that copies raw source without line numbers or highlighting markup. HTML tables in cell outputs carry **Copy CSV** and **CSV** download buttons, and image outputs carry a **Save** link. All action buttons stay out of Find, HTML exports and print. (#115)
- **Filter and sort long listings in place.** **All notebooks** now has a client-side path filter and, when dates are loaded, a button to switch between newest first and path order. Folders and repository lists with eight or more entries get the same live filter with no extra GitHub requests. (#115)
- **Keyboard shortcuts and a `?` sheet.** Press `?` anywhere (or click `?` in the top bar on desktop) for the shortcut list, with shortcut hints in toolbar tooltips: `j` and `k` step cells in a notebook or changes in Compare, `c`, `o`, `l`, `w` and `t` toggle code, outputs, line numbers, line wrapping and the Contents menu, and `/` also jumps into a listing’s filter box. (#115, #116)
- **Notebook notes.** Notebooks with tracebacks, out-of-order execution counts, unexecuted code cells or heavy outputs now show a collapsible **Notebook notes** summary with links that jump straight to each flagged cell; clean notebooks stay uncluttered. (#115)
- **Hugging Face Hub, GitLab and Codeberg blob links.** Pasting a notebook’s browser link from `huggingface.co`, `gitlab.com` or `codeberg.org` rewrites it to its raw endpoint in both the viewer and Compare. (#115)
- **Audio and video outputs.** Embedded `audio/*` and `video/*` MIME outputs render native media controls with a **Save** link (invalid base64 falls back cleanly), HTML `<audio>` outputs are no longer treated as empty, and standalone HTML exports allow `data:` media sources. (#115)
- **One of each in Compare.** The Compare page has a third tab, **One of each**: paste a link to one notebook and choose the other from disk. The link is the original side and the file is the modified side, **Swap sides** flips them, pressing Enter in the link field compares as it does in **Two links**, and a file already picked in **Two files** stays picked when the tabs change. The file never leaves the browser, so this comparison has no address of its own: **New comparison** is the only link on the result. (#107)
- **Two files can swap sides too.** Two local notebooks picked in the wrong order used to mean choosing them again; the diff now carries the same **Swap sides** button **One of each** has, re-rendering the two files in the other direction. Neither order fits in the address, because the files never leave the browser. (#109)
- **A Colab or Google Drive link explains itself in Compare.** Pasting one into either tab used to end in a CORS message; Compare now says the link needs a Google sign-in and points at downloading the notebook and comparing the file, as the viewer already did. (#107)

### Internal
- **Compare keeps its repeated parts in one place.** The three tabs come from one list of modes, the Colab and Drive refusal is one function the viewer and Compare share, and the file diff’s toolbar is one string, so each is written once. (#108, #110)
- **A changelog reference check.** `scripts/check-changelog-refs.mjs` resolves the pull request or commit each entry cites and fails when that commit is not an ancestor of the tag for its section, so an entry filed under an earlier release is caught by `npm test` instead of an audit. The Unreleased section, a version heading that has no tag yet, and a shallow clone are named and skipped. The 0.11.0, 0.12.0 and 0.13.0 entries now cite the pull requests that shipped them. (#106)

## [0.13.0] - 2026-11-17

Read a repository as one notebook list, keep notebooks for offline reading, and see plot changes in Compare.

### Added
- **Every notebook in one list.** The folder toolbar now has **All notebooks**, which reads the repository tree once and lists each `.ipynb` by path at the same branch, tag or commit, so a repository that is a collection of notebooks no longer has to be walked folder by folder. A truncated answer from GitHub says so and points back at folder browsing. `tests/run.js` checks that the list comes from a single request. (#98)
- **Dates, and newest first, when a token is saved.** With a GitHub token the list also asks for each notebook’s last commit and orders the list newest first, showing the date beside the size. GitHub gives a file’s history one request at a time, so signed out the page keeps the single tree request and the path order: dating every notebook signed out would spend the whole hourly allowance on one visit. Past 100 notebooks no dates are fetched, and a refused history request leaves the path order with a note instead of an error. (#103)
- **Offline notebooks.** A notebook opened successfully is kept in this browser’s IndexedDB, so a later load with no network reads the saved copy and says which day it was saved. The home page counts the saved notebooks and clears them in one click. Copies never leave the browser, are capped at twelve notebooks, 8 MB in total and 2 MB each, oldest dropped first, and the privacy page lists them alongside the other browser storage. (#100)
- **Plot changes side by side.** A changed image output now counts as a changed output even when the text marker is identical, and the diff draws the old and new pictures with their pixel size instead of saying the outputs differ with nothing to look at. (#97)
- **See what one commit changed.** Every row in the Compare dialog’s history now has a **Changes** action that diffs that commit against the version before it, instead of leaving the parent calculation to the reader. A merge is compared with its first parent, a first commit has nothing before it and gets no action, and gist revisions are unchanged. It is the same shareable `#/compare/github/owner/repo/<parent>...<commit>/path` address the rest of Compare uses, so the result can be linked to. `tests/run.js` covers the action, its accessible name, and the first commit having none. (#88)
- **Compare follows a renamed notebook.** When one side of a version comparison is missing, the Compare API is asked what was renamed between the two versions and the missing side is read under its previous path; the page says which old path it followed. The lookup happens only after a side comes back missing, so the normal case still costs the same two requests. (#99)

### Changed
- **The Compare dialog offers the default branch and searches further.** A one-click **Compare with main** (the branch the repository actually reports) appears unless the notebook is already on that branch or the metadata cannot be read. The history filter now pulls in up to three more pages while it is active and says how many pages it looked through, instead of reporting nothing found on a long history. (#96)
- **A short history says why it is short.** When the file’s commit list ends inside the first page, the dialog says that GitHub’s list follows the current path and stops at a rename. (#87)
- **Cell links pin the commit.** The `#` button on a cell now copies a link naming the commit the notebook was read at, like **Copy link**, rather than a branch that may move. The lookup also keeps the file name in the address and reads GitHub’s list answer correctly, which had left both links falling back to the branch. (#95)

- **Revisits stop asking GitHub for an answer the tab already holds.** Each folder, repository and commit-history answer is kept in this tab’s session storage and goes when the tab closes. Signed out, a copy is reused for 30 minutes without any request, because a 304 still spends one of the 60 requests an hour: a scripted session of 20 folder, repository and notebook visits over an hour took 6 requests instead of 16 at five minutes. With a token the copy is fresh for 5 minutes and then revalidated with GitHub’s `ETag`, which answers 304 with no body when nothing changed; GitHub documents those as not counting, which needs a token to confirm. That is a bandwidth saving only: `If-None-Match` is not CORS-safelisted, so a revalidation costs a preflight plus the request, two on the wire against one for a plain GET. (#89, #90)

### Internal
- The suite now compares screenshots of the home page, a notebook and a folder with committed baselines, using the average colour of 16 by 12 blocks so a different rasteriser does not fail the build. A mismatch writes the actual image to `tests/out/visual-<name>.png`. (#101)
- Comparing outputs no longer joins every image into one key string: eight 2 MB plots went from 21 MB allocated to none, and twelve 4 MB plots from 64 MB retained to 5.3 MB. (#102)
- A comment in `_headers` records why the Content-Security-Policy deliberately blocks Cloudflare’s injected inline script. (#94)

## [0.12.0] - 2026-11-12

Compare a notebook against any earlier version in its own history, count the events a page view cannot see, and keep the whole site readable offline.

### Added
- **Counts for the events a page view cannot see.** The viewer is one hash-routed page, so analytics counted the document that arrived and nothing else: opening ten notebooks in one tab looked like one visit. The page now posts one word (`open`, `compare` or `embed`) to `/count`, and the Function adds one to a counter in a KV namespace. No address, user agent, notebook, repo, cookie or timestamp is stored with it, Do Not Track and Global Privacy Control are honoured, and a deployment with no namespace bound answers 204 and records nothing. Totals print at `/count`, an ordinary public page in the app’s shell with no account or sign-in, and the same figures are JSON at `/count?format=json`; `tests/count.js` covers the allowlist, the writes, the page, the JSON and the opt-out. (#69, #70)
- **A privacy note at `/privacy`.** One page saying what stays in the browser (a GitHub token, the recently opened list, the theme, a five-minute folder cache in the tab), what goes to GitHub and where, that notebook images from other hosts wait for a click, that there is no nbview server and no account, what the analytics count, and the one sign-in cookie the site can set. Linked from the home column, from both guides and from the dialog that asks for a token, and listed in `sitemap.xml`. (#67)
- **Two rendered pages for the two questions people search for.** `/view-ipynb-from-github` and `/compare-jupyter-notebooks` are ordinary server-rendered documents with their own title, description, canonical URL and prose, styled by the site’s stylesheet, listed in `sitemap.xml`, and linked from the home page footer, which disappears once a notebook is open. The viewer is a single hash-routed page, so until now a search engine had only `/` to index while the answers to “open an .ipynb from GitHub” and “compare two notebooks” lived in addresses nothing would find. (#62)
- **Remote images wait for a click.** Images in a notebook live anywhere the author pointed them, and loading one hands that server the reader’s IP address (and, in the `Referer`, which notebook they are reading) the moment the page opens. Images from GitHub’s own file hosts load as before; every other image is now a button naming its host, and the picture is fetched only when it is clicked. This closes the last way reading a notebook could reach out on its own. (#59)
- **Works offline.** An installed nbview keeps the page shell and its own CSS, JS and icons in a service worker cache, so a repeat visit paints from disk and the app still opens with no network. Notebook content still comes from GitHub, so a notebook it has not cached shows a short explanation instead. (#55)
- **Download a clean copy.** The Export menu now saves the notebook itself with outputs and execution counts removed, or with only its markdown cells. Like the other exports it is built in the browser, so cleaning a notebook never uploads it. (#50)
- **Embed a notebook.** The Embed button copies an `<iframe>` snippet pointing at `/embed/...`, which shows the notebook without the toolbar and may be framed by any site. Only that path allows framing; the rest of the site still can’t be. (#50)
- **Sign in with GitHub.** Where the deployment has a GitHub OAuth app (`GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`), the token dialog offers one-click sign-in for private repos. Only the code-for-token exchange is server-side; notebook content is still fetched and rendered by the reader’s browser. The fine-grained token path stays for anyone who wants least privilege. (#50)
- **Private repos.** Save a fine-grained GitHub token with **Contents: Read-only** access and open or compare notebooks from private repos, including notebooks in two different private repos. The token is sent only to `api.github.com`; public notebooks keep loading from `raw.githubusercontent.com` without using the API limit. (#49)
- Press `/` on the home page to jump into the search box. Inside a notebook the same key still opens Find. (#47)
- **Compare against any earlier version.** Opening Compare on a GitHub notebook now lists the file’s own commit history without a click, fifty at a time, with **Load more** for the older ones; the commit you pick stays marked. It used to show thirty and only after pressing a button, so a notebook with a long history had versions nobody could reach. Gists page their revisions the same way. The list can be filtered by message, author or date as you type, and when GitHub’s signed-out limit runs out the dialog says so, with a link to the file’s history on GitHub. `tests/run.js` covers the automatic list, the paging, the filter and the limit message. (#78)

### Changed
- **A revoked token stops claiming it is saved.** The top bar kept saying **Token saved**, or **@name**, after GitHub had stopped accepting the token, so a private notebook failed with no hint that the credential was dead. One request on load now asks GitHub who the token belongs to: a 401 relabels the button **Sign in again** and the dialog says GitHub no longer accepts it, while an outage or the rate limit leaves the label alone and the token in place. (#82)
- **Signing in with GitHub no longer needs several clicks.** Every click on **Sign in with GitHub** asked GitHub for a new sign-in and reused the same popup, so a second click replaced the attempt the open tab was about to finish, and a failed exchange left a page offering nothing but “Back to nbview”. The open tab is now brought forward instead of restarted, the button reads **Waiting for GitHub** until that tab closes, the recent sign-in states are all accepted so overlapping attempts finish, and a failure says what GitHub answered, both in the popup with a **Try again with GitHub** link and in the dialog that started sign-in. (#80, #81)
- **The guides are above the fold on the home page.** They lived in a footer under the recently opened list, so any browsing history pushed them out of view. They now sit in the home column, between the drop zone and that list, and the footer is gone. (#66)
- **The two rendered pages use the viewer’s own top bar.** They were built with a second, smaller header (brand and one button), so `/view-ipynb-from-github` and `/compare-jupyter-notebooks` looked like a different site from the page they link to. They are now the app shell with the document spliced into `<main>`: same search box, theme toggle, Private repos dialog and GitHub link, and the same scripts, with app.js leaving the server-rendered text alone. The document itself is unchanged, and is still server-rendered for crawlers. (#65)
- **A real answer at `/.well-known/ard.json`, and fonts that start sooner.** Agentic Resource Discovery looks for a manifest at that path; the app shell answered with HTML, which reads as a malformed manifest. The path now returns a valid one with an empty entry list, because nbview publishes no MCP server, agent or API; what it does offer automated readers is documented in `llms.txt`. The page also preloads its two fonts and loads its stylesheet before the theme script, so a first visit on a phone no longer waits for the stylesheet before it discovers the fonts. (#64)
- **“Copy link” copies the commit, not the branch.** On a GitHub notebook the copied address now names the exact commit the notebook was read at, resolved in one API request (and skipped when the address already names a commit), so a link pasted into a paper, a chat or a class still shows the same notebook after the branch moves on. If the request fails, the branch link is copied as before. (#59)
- **One control for GitHub access.** The top bar’s “GitHub token” button is now **Private repos**, and the dialog leads with **Sign in with GitHub** where the deployment has an OAuth app, with the fine-grained token path below it. The button itself reads **@your-name** once signed in, **Token saved** for a pasted token, or **Private repos**, so the state of private-repo access is visible without opening anything, and the dialog’s clear action says **Sign out** when the token came from a sign-in. (#57)
- **New mark.** The tab icon is now nbview’s own `[ ]` cell mark instead of the notebook emoji (SVG first, with 16/32/48/180/512 PNG and `.ico` fallbacks), and the wordmark in the top bar draws the same mark rather than the typed `[ ]` characters. (#51)
- **Installable, with a new preview card.** `manifest.webmanifest` gives nbview a home-screen name and icon, a maskable PNG for Android and a themed status bar. The two `og-*.png` social images are regenerated with the drawn cell mark where the brackets used to be typed. (#52)

- **Focus no longer gets lost** when a view changes (opening a notebook, going back, switching to Compare): it moves to the main region instead of dropping to the top of the page. (#40)

### Fixed
- **Your own private repositories appear in your repository list.** The list came from GitHub’s public-only endpoint, so signing in changed nothing on that page. When the saved token belongs to the account being viewed it is now built from the authenticated endpoint instead, private repos are tagged, and the count no longer claims every row is public. (#58)
- The home page’s search box no longer takes focus when the page loads, so Tab starts at the top of the page instead of in the box (and phones no longer raise the keyboard on arrival). (#45)

### Internal
- `/embed/` and `/auth/` are Pages Functions, which set their own security headers because `_headers` rules do not apply to Function responses. That is what lets the embed path allow framing while the rest of the site keeps `frame-ancestors 'self'`. (#50)
- Link previews now fall back to the plain redirect to the viewer if anything in the preview code fails, and `_redirects` keeps `/github/...` and `/gist/...` links working if the Functions are ever not invoked (for example a failed Functions deploy). Opening a shared link no longer depends on a single mechanism. (#42)

## [0.11.0] - 2026-11-02

Adds notebook search and saved widget rendering, introduces privacy-preserving link previews, and speeds up initial page loading.

### Added
- **Find in notebook.** A **Find** button (or press `/`) opens a search bar that highlights every match in code, text and outputs, shows “3 of 12”, and steps through matches with Enter, Shift+Enter or the arrow buttons. Unlike the browser’s find, it works on cells scrolled far off screen in large notebooks, and it skips code or outputs you have hidden. Matching ignores case and treats what you type literally. Escape closes it. Browsers without the highlight feature outline the cell instead. (commit `4fa1c02`)
- **`llms.txt`** describing the site, how to build links to notebooks, and where an automated reader should get notebook contents (raw files on GitHub), for AI agents and tools that look for it. (#39)
- **Saved widgets are shown.** ipywidgets outputs (tqdm progress bars, sliders, dropdowns, labels, HTML, and the boxes holding them) now appear read-only from the widget state saved in the notebook, instead of a bare text description. Passwords are never shown, and widgets with no saved state keep their text fallback or a short note. (#38)
- **Link previews.** Links like `nbview.org/github/owner/repo/blob/main/notebook.ipynb` now show a card with the notebook’s file name and repo when pasted into Slack, Reddit, X, Discord and similar. The card is built from the address only: the server never fetches or reads the notebook. “Copy link” and the cell `#` button copy this form for GitHub notebooks. People opening the link are redirected to the viewer as before. (#36)

### Changed
- **Faster first load.** The page’s scripts no longer block it from showing, and syntax highlighting and math (about 120 KB) load when a notebook opens instead of with the home page. On a throttled phone profile the home page shows its content in about 0.6 s instead of 1.2 s; opening a notebook takes the same time as before. (#37)

## [0.10.0] - 2026-10-29

Share a link to one cell, and run Plotly charts safely.

### Added
- **Link to a single cell.** Every cell has a `#` button that copies a link ending in `?cell=N`. Opening it scrolls to that cell and highlights it. The button doesn’t appear in exports or print.
- **Interactive Plotly charts.** A Plotly figure saved in the notebook as data now shows a **Run interactive chart** button. Nothing runs until you click. The chart then runs in a sandboxed frame that can’t touch this page, your storage or cookies, or the network, and it only ever receives the figure’s data. Notebook scripts are still never executed. Stop it with the same button. HTML exports leave a note instead of the chart.

### Changed
- `http://` notebook links (including nbviewer `/url/` links) are now loaded over `https://`, since the site’s security policy blocks plain http requests. Before, they failed to load.
- Pages may now be framed by this site itself (needed for the chart frame); other sites still can’t frame them.

### Internal
- Tests now run under the site’s real `_headers` policy, so a change the browser would block in production fails a test.

## [0.9.0] - 2026-10-29

More ways into Compare, and word-level highlights.

### Added
- **Changed words are highlighted** inside changed lines in Compare, so a one-word edit stands out in a long line.
- **Compare works with gists.** Paste a gist link (or `gist.github.com/user/id/revision`) as either notebook, and the Compare button on a gist notebook can pick an earlier revision of that gist.
- **Compare from the notebook you have open.** A local file or a notebook opened by URL now has a Compare button that carries it over to the Compare page as the first notebook, so you only add the second.

## [0.8.0] - 2026-10-29

Compare any two notebooks, and diffs that read like GitHub’s.

### Added
- **Compare two different notebooks.** The Compare page has a new **Two links** tab: paste a GitHub notebook link, a raw link, `owner/repo/path/to/notebook.ipynb` (uses the default branch) or any direct `.ipynb` URL for each side, in the same repo or different repos. On a GitHub notebook, the Compare dialog also accepts “a different notebook”. Shareable as `nbview.org/#/compare/links/<first>/<second>`. Gist links are not supported in Compare yet.
- **Swap sides** (for two notebooks) and **Swap versions** (for two versions of one notebook) buttons.

### Changed
- Compare diffs now look like GitHub’s: long lines wrap instead of scrolling one by one, each line has its old and new line number, and the side-by-side view uses the full width of the page.
- Compare always opens in the unified (one column) view, on any screen size. The toolbar now reads Unified, then Side by side, and a side-by-side choice is still remembered.

## [0.7.0] - 2026-10-28

See exactly what changed between two versions of a notebook.

### Added
- **Compare**: see what changed between two versions of a notebook. On any GitHub notebook, Compare lets you pick a branch, tag or commit (or one of the file’s recent commits) to compare with; on the home page, “Compare two notebooks” takes two local `.ipynb` files. Changed cells show as a line-by-line diff, side by side or in one column (your choice is remembered, and phones get the one-column view). Unchanged cells collapse, long unchanged runs of lines fold, and Previous and Next change buttons jump between changes. Output changes are optional (Show output changes). Compare links are shareable: `nbview.org/#/compare/github/owner/repo/old...new/path/to/notebook.ipynb`.

## [0.6.0] - 2026-10-28

Find your way around long notebooks, and hide outputs when you only want the code.

### Added
- **Contents** menu on notebooks that have markdown headings (levels 1 to 4): click an entry to jump to that heading. It fills in as the notebook renders.
- **Hide outputs** toggle next to Hide code. The HTML export keeps the choice.

### Changed
- Escape or a click elsewhere closes any open toolbar menu.

## [0.5.1] - 2026-10-22

Hardening pass from the adversarial QA report, self-hosted fonts, and cross-browser tests.

### Fixed
- Very large notebooks render much faster: 5,000 cells went from about 19 s to about 3 s, and the first cell appears in half a second.
- A corrupted “recently opened” list in the browser no longer breaks the home page, and a huge link is no longer saved there (it could fill the browser’s storage and put a megabyte-long name in the tab title). File names are capped at 120 characters.
- A GitHub token with an invisible or other disallowed character is now refused when saved, with an explanation, and an already saved one gets a clear message instead of “couldn’t reach GitHub”.
- nbformat 3 notebooks with odd heading levels or empty entries open instead of failing, and a JSON file that is not a notebook says so.
- Odd answers from the GitHub API (no default branch, a repo list that is not a list, folder entries without names) give a clear message instead of a stuck spinner or the word “undefined”. GitHub and notebook requests now time out after 20 and 60 seconds.
- Links of the form `data:`, `javascript:` and `file:` are refused clearly instead of being treated as a host name.
- Colab GitHub links open the notebook, `git@github.com:owner/repo.git` is understood, and Google Drive and Colab Drive links explain why they can’t be opened.
- Long file names no longer push the page sideways on phones.
- Accessibility: code blocks that scroll sideways can be reached with the keyboard and show a focus ring, and two colors (the `Out[n]` prompt and code comments) are slightly darker to reach the 4.5:1 contrast ratio.

### Changed
- A link to a non-notebook file in a repo (for example a README or script) now opens its folder instead of showing a JSON error.
- Page fonts (JetBrains Mono and Source Serif 4) are now served from nbview.org instead of Google Fonts, so visiting no longer sends anything to Google. The Content-Security-Policy no longer lists Google.

### Added
- Regression tests (`npm test`, also in Firefox and Safari’s engine via `BROWSER=firefox` or `BROWSER=webkit`), plus an optional smoke test against the real GitHub (`node tests/live.js`) and a Privacy section in the README.
- `MAINTENANCE.md` (yearly and per-release chores) and `tests/README.md`; the README now puts users first and keeps developer notes in one Development section.

## [0.5.0] - 2026-10-17

Export a notebook as a script, Markdown, HTML or PDF, and nbviewer’s gist and URL links now work too.

### Added
- **Export** menu on every notebook: Python script (`.py`, Python notebooks only; IPython magics and shell commands become comments), Markdown (`.md`, with code fences, text outputs and images), a self-contained HTML page (`.html`, with a strict Content-Security-Policy so it carries no scripts), and Print / Save as PDF. Everything is built in the browser, nothing is uploaded.
- **Line numbers** and **Wrap lines** toggles for code cells. Both are remembered in this browser.
- Print styles: header and buttons are hidden, code wraps, colors print as light mode.
- nbviewer `/gist/...`, `/url/...` and `/urls/...` links now work by swapping the domain, not just `/github/...`. The same forms can be pasted into the box.
- `sitemap.xml`, referenced from `robots.txt`.
- A note on the home page and in the README that nbview is independent and not affiliated with Project Jupyter or nbviewer.

### Changed
- The notebook title now has its own row above the toolbar, so the longer button row can’t squeeze it.
- `_headers` lets the math fonts be loaded from other origins, so saved HTML exports keep their equations when opened from disk.
- README: the folder tree is annotated in place and upkeep notes moved to a Maintenance section.

## [0.4.0] - 2026-10-08

Open notebooks in a real Jupyter, and a few site housekeeping files.

### Added
- **Open in Binder** button on notebooks opened from GitHub. It launches the notebook in standard JupyterLab on mybinder.org, so ipywidgets, Plotly and Bokeh outputs can run. Binder builds the environment from the repo’s own files (`requirements.txt`, `environment.yml` and so on), so a repo without them opens with only the default libraries.
- The note shown under JavaScript-only outputs now says “Open in Binder or Colab to run it”.
- `robots.txt` that allows all crawlers. Before this, `/robots.txt` returned the home page.
- `.well-known/security.txt` that points to GitHub’s private vulnerability reporting. It expires on 2027-10-07 and needs renewing once a year.

### Changed
- README updated for the new button and files.

## [0.3.0] - 2026-10-04

Safer, harder to freeze, and no more third-party scripts.

### Security
- Notebook HTML can no longer contain forms, text boxes, buttons or other form controls, so a notebook cannot show a fake sign-in box.
- Author CSS in notebooks keeps colors, borders, fonts and layout, but loses positioning, `z-index` and anything that loads a URL. A notebook can no longer cover the page or restyle the header. Each cell’s styles apply to that cell only.
- Only `http` and `https` links are accepted for notebooks opened by URL. `data:`, `javascript:`, `file:` and similar links show an “Unsupported link” message.
- New `_headers` file for Cloudflare Pages: a strict Content-Security-Policy (no form submissions, no framing, scripts only from this site and the Cloudflare analytics script), plus `X-Frame-Options`, `Permissions-Policy` and a referrer policy.
- The libraries are now served from this site (`assets/vendor/`) instead of cdnjs, at current versions with no known advisories: marked 18.0.14, DOMPurify 3.4.16, highlight.js 11.12.0, KaTeX 0.19.0. The theme script moved to its own file so the policy needs no inline scripts.

### Added
- Size limits so one cell cannot freeze the tab:
  - Output over 1 MB sits behind a “Show output” button.
  - Code cells over 200 KB are shown without syntax colors.
  - An equation over 4,000 characters, or nested more than 40 levels deep, is shown as plain TeX. After the first 2,000 equations in a notebook, the rest are shown as TeX too.
  - Local files (drag and drop or “choose one”) get the same 10 MB warning as links.
- A cell that fails to render now shows “This cell couldn’t be displayed” with its raw source in a collapsible, instead of silently disappearing. A broken output shows its own notice and the rest of the cell still renders.
- New link-preview image (light and dark versions).

### Fixed
- Output images get their pixel size up front (read from the PNG, GIF or JPEG data), so the page no longer jumps as images load.
- Long notebook titles wrap at underscores and dots instead of in the middle of a word, and the title uses the same font as the notebook.
- A leading `<style>` block in HTML output (pandas Styler tables start with one) is kept instead of dropped, so Styler colors show up.
- The error and size-warning pages have a proper top-level heading.

### Changed
- Headings no longer get ids from the markdown library. In-page links such as a table of contents still scroll to the right heading.

## [0.2.0] - 2026-10-03

Looks and links like nbviewer.

### Added
- **Domain swap:** change `nbviewer.org` to `nbview.org` in the address bar and the same notebook opens (`nbview.org/github/owner/repo/blob/main/nb.ipynb`). This works for `/github/` links; nbviewer’s `/url/` and `/gist/` link forms are not supported yet.
- **Gist support:** `gist.github.com` links open the first notebook in the gist.
- **Copy link** button on notebooks, and a GitHub icon in the header that links to this repo.
- Folder listings are cached for 5 minutes per tab, so going back to a folder does not use up GitHub’s 60-requests-per-hour limit.
- Warning before opening a notebook over 10 MB, with “Open anyway” and “Download” choices.
- A clearer title and description for search engines, a canonical link, and a short text block on the home page for crawlers.
- Link previews: Open Graph and Twitter card tags and a placeholder preview image.

### Changed
- Notebook rendering follows the Jupyter classic / nbviewer look:
  - Helvetica Neue text at 14 px with nbviewer’s heading sizes.
  - Light-gray input boxes, `In [n]:` prompts in blue and `Out[n]:` in orange-red.
  - Gray text-output blocks, inline-code chips, and the gray bar on block quotes.
  - Python highlighting with the same Pygments colors: green keywords and built-ins, red strings, purple operators, blue module and function names.
  - Equations use upright letters like nbviewer’s MathJax, and long display equations wrap onto several lines instead of running off the page.

## [0.1.0] - 2026-10-02

First release.

### Added
- **Browse GitHub:** a user or org’s repos, a repo’s folders, with an “only notebooks” filter and the folder’s README shown below the listing.
- **Render notebooks** (nbformat 3 and 4): markdown, KaTeX math, syntax-highlighted code, text, HTML tables, PNG/JPEG/GIF/SVG images, ANSI-colored tracebacks, progress-bar output and markdown attachments.
- **Open from many places:** a GitHub URL, `owner/repo`, a `raw.githubusercontent.com` link, a pasted `nbviewer.org/github/...` link, any direct `.ipynb` URL that allows cross-origin reads, or a local file (drag and drop or choose one; it is read in your browser and never uploaded).
- Shareable links of the form `nbview.org/#/github/owner/repo/blob/main/path/nb.ipynb`, and a list of recently opened items on the home page.
- Hide code, Download, Open in Colab and View on GitHub buttons on each notebook.
- Light and dark mode that follows your system until you pick one.
- Optional GitHub token (stored only in your browser) that raises the folder-browsing limit from 60 to 5,000 requests per hour. Opening notebooks does not count toward that limit.
- Hosted on Cloudflare Pages at nbview.org. There is no server and no build step.

### Known limits
- JavaScript outputs (ipywidgets, Plotly, Bokeh) are not run; a note points to Colab.
- Public GitHub repositories only.

[0.14.0]: https://github.com/chizkidd/nbview/releases/tag/v0.14.0
[0.13.0]: https://github.com/chizkidd/nbview/releases/tag/v0.13.0
[0.12.0]: https://github.com/chizkidd/nbview/releases/tag/v0.12.0
[0.11.0]: https://github.com/chizkidd/nbview/releases/tag/v0.11.0
[0.10.0]: https://github.com/chizkidd/nbview/releases/tag/v0.10.0
[0.9.0]: https://github.com/chizkidd/nbview/releases/tag/v0.9.0
[0.8.0]: https://github.com/chizkidd/nbview/releases/tag/v0.8.0
[0.7.0]: https://github.com/chizkidd/nbview/releases/tag/v0.7.0
[0.6.0]: https://github.com/chizkidd/nbview/releases/tag/v0.6.0
[0.5.1]: https://github.com/chizkidd/nbview/releases/tag/v0.5.1
[0.5.0]: https://github.com/chizkidd/nbview/releases/tag/v0.5.0
[0.4.0]: https://github.com/chizkidd/nbview/releases/tag/v0.4.0
[0.3.0]: https://github.com/chizkidd/nbview/releases/tag/v0.3.0
[0.2.0]: https://github.com/chizkidd/nbview/releases/tag/v0.2.0
[0.1.0]: https://github.com/chizkidd/nbview/releases/tag/v0.1.0
