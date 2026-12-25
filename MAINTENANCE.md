# Maintenance

Chores that are easy to forget. There is no build step, so there is little else to do.

## Every year

- **Renew `.well-known/security.txt`.** It has an `Expires` date one year out. Edit that line to a date one year from now (next due: 2027-10-07). Browsers and scanners treat an expired `security.txt` as stale.

## When updating a library

- Libraries (marked, DOMPurify, highlight.js, KaTeX) are served from `assets/vendor/`, not a CDN. Versions and licenses are listed in `assets/vendor/README.md`.
- Update by replacing the files in that folder and the versions in its README, then run the tests. Do not add a CDN: the Content-Security-Policy only allows scripts from this site.
- Fonts live in `assets/fonts/` (see its README). The `@font-face` rules are at the top of `assets/css/style.css`.

## Files to keep

- `robots.txt`: without it, Cloudflare Pages answers `/robots.txt` with the home page.
- `_headers`: the Content-Security-Policy and other security headers. If you add a new script, font or image host, the policy has to allow it or the browser will block it. `https://nbview.org` appears in `script-src` on purpose: Safari does not match `'self'` inside the sandboxed chart frame. If the domain ever changes, change it there. The policy also turns on Trusted Types: code that writes HTML has to use `setHtml` in `app.js`, and a library that writes HTML from plain strings will fail until it is given a policy of its own. If a page works in Firefox but not in Chrome after an update, look for “TrustedHTML” in the console. The `/sandbox/*` rule repeats the policy without that part for the chart frame, so change both.
- `sw.js`: the offline shell. What it caches, what it bypasses (`/auth/*`, `/embed/*`) and when it refreshes a cached copy are all checked by `tests/sw.js`, so change the worker and its test together.
- `sandbox/plotly/index.html` and `assets/sandbox/plotly-frame.js`: the isolated chart frame. Keep `sandbox="allow-scripts"` (never add `allow-same-origin`) on the iframe in `plotlyBox` in `assets/js/app.js`.
- `_redirects` and `functions/`: make the nbviewer domain swap and shareable paths work. `/github/*`, `/gist/*` and `/compare/*` are answered by `functions/` (redirect for people, link preview for crawlers); Cloudflare Pages deploys `functions/` automatically with the site and Functions win over `_redirects`. The `/github/*`, `/gist/*` and `/compare/*` rules in `_redirects` are the backup for when no Function is invoked (a failed Functions deploy, or the project failing open), so keep them in step with `hashPathFor()` in `functions/_lib/preview.mjs`. Never let a Function failure bubble up: `handle()` falls back to the same plain redirect.

## When a page changes on purpose

- The home page, a notebook and a folder are compared against screenshots in `tests/visual/`. After a deliberate visual change, regenerate them with `UPDATE_VISUAL=1 npm test -- "visual"`, look at the images, and commit them with the change. A mismatch writes the actual screenshot to `tests/out/visual-<name>.png`.

## Cloudflare and GitHub settings (not in the repo)

- Cloudflare: MFA on the account and HSTS on the zone.
- GitHub: private vulnerability reporting (the link in `security.txt`), secret scanning with push protection, and a ruleset on `main` that blocks force pushes and deletions.

- GitHub App for sign-in (GitHub settings, Developer settings, GitHub Apps): one repository permission, **Contents: Read-only**, with expiring user tokens on. Adding a permission later asks every user to approve it again, so don’t.
- To change its client secret: generate a new one on the App’s page, update `GITHUB_APP_CLIENT_SECRET` in Cloudflare Pages, redeploy, sign in once to check, then delete the old one. Do it at once if the secret may have leaked. A sign-in under way during the switch fails and has to be started again; people already signed in are not affected.

## Releasing

1. Move the “Unreleased” entries in `CHANGELOG.md` under a new version heading with the date, and merge. Cite the pull request each entry came from, as `(#104)`, so `npm test` can confirm the commit is an ancestor of the tag and catch an entry filed under the wrong release.
2. Tag the merge commit (`git tag -a vX.Y.Z -m "vX.Y.Z"`, `git push origin vX.Y.Z`).
3. Publish a GitHub release with the same notes (`gh release create vX.Y.Z --notes-file notes.md --latest`). Use the new `CHANGELOG.md` section as the body and keep the tag on the merge commit.
