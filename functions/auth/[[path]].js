/* Sign in with GitHub, so private repositories do not need a hand-made token.
 *
 * Only the OAuth code-for-token exchange happens on this server, and only with GitHub. The token is handed to the
 * browser and kept there; notebook content is still fetched and rendered by the page, never here. Nothing about a
 * notebook passes through this code.
 *
 * Two kinds of sign-in, chosen by what the deployment has configured:
 *   GitHub App   GITHUB_APP_CLIENT_ID, GITHUB_APP_CLIENT_SECRET, GITHUB_APP_SLUG. Read-only, limited to the repositories
 *                the reader picks, and over after eight hours. It wins whenever it is set.
 *   OAuth app    GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET. The older kind, whose token can also write. Kept as the fallback,
 *                and to revoke the tokens it handed out.
 *
 * Routes:
 *   /auth/status    { enabled, kind, install } - which sign-in is on, and where repositories are picked
 *   /auth/login     redirect to GitHub
 *   /auth/callback  exchange the code, then hand the token to the page
 *   /auth/logout    revoke the token with GitHub
 */

const AUTHORIZE = 'https://github.com/login/oauth/authorize';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const API = 'https://api.github.com';
const COOKIE = 'nbv_oauth';
// A classic OAuth app has no read-only repo scope. `repo` is the narrowest scope that covers private repositories, and it
// grants write access too. nbview only ever reads, but the token could do more, which is why the dialog says so and
// keeps the fine-grained token path for anyone who wants least privilege.
const SCOPE = 'repo';

// The sign-ins this deployment has. The slug is the last part of the App's public link; the whole link works too.
function signIns(env) {
  const make = (kind, id, secret, extra) => (id && secret ? { kind, id, secret, ...extra } : null);
  const slug = String(env.GITHUB_APP_SLUG || '').trim().replace(/^https:\/\/github\.com\/apps\//i, '').replace(/\/+$/, '');
  const app = make('app', env.GITHUB_APP_CLIENT_ID, env.GITHUB_APP_CLIENT_SECRET, {
    install: /^[a-z0-9-]+$/i.test(slug) ? `https://github.com/apps/${slug}/installations/new` : '',
  });
  const oauth = make('oauth', env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET, { install: '' });
  return { app, oauth, active: app || oauth };
}

// PKCE ties the code GitHub sends back to the sign-in that asked for it. The verifier is derived from the state with the
// client secret, so it never leaves the server and the state cookie does not have to carry it.
const base64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function pkceVerifier(secret, state) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('nbview-pkce:' + state)));
}

const pkceChallenge = async verifier => base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
});

function stateCookie(request) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(request.headers.get('cookie') || '');
  return m ? m[1] : '';
}

function newState() {
  return [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
}

const clearCookie = `${COOKIE}=; Path=/auth; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

// More than one attempt can be in flight: a second click on Sign in, or the same link opened twice. Each keeps
// its own state and the cookie carries the recent ones, so an older attempt still finishes instead of being
// cancelled by whichever attempt was started last.
const STATE_MAX = 5;
const STATE_OK = /^[0-9a-f]{32}$/;

function statesIn(request) {
  const raw = stateCookie(request);
  return raw ? raw.split('.').filter(s => STATE_OK.test(s)) : [];
}

function stateCookieFor(states) {
  return `${COOKIE}=${states.slice(-STATE_MAX).join('.')}; Path=/auth; Max-Age=600; HttpOnly; Secure; SameSite=Lax`;
}

// The page that closes the popup. The token travels in a meta tag rather than the URL, so it never lands in a
// history entry or a referrer.
function callbackPage({ result, site }) {
  const payload = esc(JSON.stringify(result));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${result.token ? 'Signed in' : 'Sign-in failed'} | nbview</title>
<meta name="robots" content="noindex">
<meta name="nbv-oauth-result" content="${payload}">
<style>body{font:14px/1.5 system-ui,sans-serif;margin:2rem;color:#1a1a1a}p{margin:0 0 .75rem}a{color:#0b5cad}</style>
</head><body>
<p id="oauth-status">${result.token ? 'Signed in. Finishing…' : esc(result.error || 'Sign-in failed.')}</p>
${result.token ? '' : `<p><a href="/auth/login">Try again with GitHub</a></p>
<p><a href="${esc(site)}/#/">Back to nbview</a></p>`}
<script src="/assets/js/auth-callback.js?v=a7f57f0d"></script>
</body></html>
`;
}

const safeNext = (s) => (/^\/(?:#\/)?[A-Za-z0-9#/?=&._~%:-]*$/.test(s || '') ? s : '/');

export async function onRequest({ request, env }) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/auth\/?/, '').split('/').filter(Boolean)[0] || '';
  const { app, oauth, active } = signIns(env);

  if (path === 'status') return json(active ? { enabled: true, kind: active.kind, install: active.install } : { enabled: false });

  if (!active) {
    return json({ error: 'not_configured', message: 'GitHub sign-in is not set up on this deployment. Add a GitHub App and set GITHUB_APP_CLIENT_ID, GITHUB_APP_CLIENT_SECRET and GITHUB_APP_SLUG.' }, 503);
  }

  if (path === 'login') {
    if (request.method !== 'GET') return json({ error: 'method' }, 405);
    const state = newState();
    const target = new URL(AUTHORIZE);
    target.searchParams.set('client_id', active.id);
    target.searchParams.set('redirect_uri', url.origin + '/auth/callback');
    // A GitHub App takes no scope: what its token can do is fixed where the App is registered.
    if (active.kind === 'oauth') target.searchParams.set('scope', SCOPE);
    else {
      target.searchParams.set('code_challenge', await pkceChallenge(await pkceVerifier(active.secret, state)));
      target.searchParams.set('code_challenge_method', 'S256');
    }
    target.searchParams.set('state', state);
    target.searchParams.set('allow_signup', 'false');
    return new Response(null, {
      status: 302,
      headers: {
        location: target.toString(),
        'set-cookie': stateCookieFor([...statesIn(request).filter(s => s !== state), state]),
        'cache-control': 'no-store',
      },
    });
  }

  if (path === 'callback') {
    const site = url.origin;
    const html = body => new Response(body, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'set-cookie': clearCookie,
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      },
    });

    const state = url.searchParams.get('state') || '';
    const code = url.searchParams.get('code') || '';
    const denied = url.searchParams.get('error');
    if (denied) return html(callbackPage({ result: { error: 'Sign-in was cancelled.' }, site }));
    if (!code || !state || !STATE_OK.test(state) || !statesIn(request).includes(state)) {
      return html(callbackPage({ result: { error: 'That sign-in link is incomplete or expired. Try again.' }, site }));
    }

    let data;
    try {
      const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: active.id,
          client_secret: active.secret,
          code,
          redirect_uri: site + '/auth/callback',
          ...(active.kind === 'app' ? { code_verifier: await pkceVerifier(active.secret, state) } : {}),
        }),
      });
      data = await res.json();
    } catch {
      return html(callbackPage({ result: { error: "Couldn't reach GitHub to finish signing in." }, site }));
    }
    if (!data || !data.access_token) {
      // Say what GitHub answered: usually a code already used, or one that expired while the sign-in tab sat open.
      const why = (data && (data.error_description || data.error)) || 'GitHub did not return a token.';
      console.warn('github sign-in exchange failed:', (data && data.error) || 'no access_token');
      return html(callbackPage({ result: { error: why }, site }));
    }
    // GitHub also sends a refresh token, good for six months. It is dropped here on purpose: the sign-in ends with the
    // access token, so nothing long-lived reaches the browser or a log.
    const result = { token: String(data.access_token), kind: active.kind, install: active.install };
    if (Number(data.expires_in) > 0) result.expiresIn = Number(data.expires_in);
    return html(callbackPage({ result, site }));
  }

  if (path === 'logout') {
    if (request.method !== 'POST') return json({ error: 'method' }, 405);
    let token = '';
    try { token = String((await request.json()).access_token || ''); } catch { /* nothing to revoke */ }
    // GitHub only lets the app that issued a token revoke it, and the prefix says which kind that was.
    const issuer = token.startsWith('gho_') ? oauth : token.startsWith('ghu_') ? app || oauth : active;
    let gone = !token;
    if (token && issuer) {
      try {
        const res = await fetch(`${API}/applications/${encodeURIComponent(issuer.id)}/token`, {
          method: 'DELETE',
          headers: {
            authorization: 'Basic ' + btoa(`${issuer.id}:${issuer.secret}`),
            accept: 'application/vnd.github+json',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ access_token: token }),
        });
        // 404 and 422 are GitHub's answers for a token that no longer exists.
        gone = res.ok || res.status === 404 || res.status === 422;
      } catch { /* GitHub is unreachable: reported below */ }
    }
    // Signing out forgets the token whatever this says. Retiring an old token waits until it is really gone.
    if (!gone) return json({ error: 'not_revoked' }, 502);
    return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  }

  return json({ error: 'not_found' }, 404);
}

export { callbackPage, safeNext };
