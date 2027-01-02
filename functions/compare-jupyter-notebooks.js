/* Landing page for "compare two jupyter notebooks": real HTML, not the app shell. See functions/_lib/landing.mjs. */

import { render } from './_lib/landing.mjs';

const SPEC = {
  path: '/compare-jupyter-notebooks',
  title: 'Compare two Jupyter notebooks in the browser | nbview',
  description: 'Diff two Jupyter notebooks cell by cell in the browser: added code, changed outputs and edited markdown, from two GitHub links, branches or commits, or from a link against a file on your disk.',
  body: `<h1>Compare two Jupyter notebooks</h1>
<p class="lede">nbview shows what changed between two <code>.ipynb</code> files, cell by cell, in the browser. Neither notebook is uploaded: each one is read from GitHub, a gist or a link by the browser that is showing it.</p>

<h2>How to compare</h2>
<ol>
  <li>Open <a href="/#/compare">nbview’s compare page</a>, or choose <strong>Compare</strong> in the toolbar of any notebook you already have open.</li>
  <li>Paste a link to each notebook, pick two <code>.ipynb</code> files from your disk, or mix the two: a link on one side and a file on the other. The two can sit in different repositories, branches or folders.</li>
  <li>Read the diff. Each changed cell is shown with the version it came from, and a swap button above it flips the two sides.</li>
</ol>
<p>A link can carry the comparison itself, so a review comment or a class note can point at it. The <code>#</code> is part of the address: the viewer routes on it, so a link without one lands on the home page.</p>
<pre><code>/#/compare/github/{owner}/{repo}/{older}...{newer}/{path}.ipynb
/#/compare/github/{owner}/{repo}/pull/{number}/{path}.ipynb
/#/compare/links/{first-notebook-link}/{second-notebook-link}</code></pre>

<h2>Pull requests and branches</h2>
<p>The <code>pull</code> link shows what a pull request changes in a notebook: its latest commit against the commit where it started. Work merged into the base branch since then is left out, and pull requests from forks work too. For two branches, <strong>Only what changed on</strong> the newer branch, above the diff, does the same.</p>

<h2>Earlier versions, and renamed files</h2>
<p><strong>Compare</strong> on a GitHub notebook lists that file’s own commits, so the notebook can be diffed against the version from three runs ago without leaving the page. The list is built from the file’s current path, because that is what GitHub’s commits API reports for a path, and a path does not follow a rename: after a notebook is moved or renamed, the list starts at the rename. The versions before it are still in the repository, so open the notebook at its old path and commit, and use the two-notebook comparison with that link on one side and the current notebook on the other.</p>

<h2>What the diff shows</h2>
<ul>
  <li>Cells that were added, removed, modified or moved, in the order of the newer notebook, so its story still reads top to bottom. A cell that was rewritten is recognized by its Jupyter cell id where both versions have one, and otherwise by its text.</li>
  <li>Line-level changes inside a modified code cell, rather than the whole cell marked as replaced.</li>
  <li>Changed outputs, once <strong>Show output changes</strong> is pressed. A cell whose code is identical but whose printed result, table, chart or traceback differs then shows up as a change, which is often the only evidence that a run went differently.</li>
  <li>Markdown edits, next to the code edits, in the same view.</li>
</ul>

<h2>Private repos, and notebooks on your disk</h2>
<p>Files you choose from your disk are read in the page and never leave the browser. Private repositories work once a fine-grained GitHub token with <strong>Contents: Read-only</strong> is saved: the token stays in this browser and is sent only to <code>api.github.com</code>.</p>
<p>A link and a file can be compared with each other, which is how a notebook downloaded from Colab is checked against the version in its repository. That comparison has no address to share, because the file stays on your disk. A Colab or Google Drive link on its own needs a Google sign-in, so nbview asks for the downloaded file instead.</p>

<h2>How this compares with other notebook diffs</h2>
<table class="doc-table">
  <thead><tr><th>Tool</th><th>Where it runs</th><th>What it needs</th></tr></thead>
  <tbody>
    <tr><td>nbdime</td><td>On your machine, as a Python package, CLI or JupyterLab extension</td><td>The notebooks already downloaded, plus a Python install</td></tr>
    <tr><td>ReviewNB</td><td>As a GitHub App, on pull requests</td><td>Install access to the repositories you want to review</td></tr>
    <tr><td>nbview</td><td>In the browser, given two links or two files</td><td>No install or app; public notebooks need nothing, private ones a read-only token</td></tr>
  </tbody>
</table>

<div class="doc-cta">
  <a class="btn primary" href="/#/compare">Compare two notebooks</a>
  <a class="btn" href="/view-ipynb-from-github">View .ipynb files from GitHub</a>
</div>

<p class="doc-foot">nbview is a free, open-source notebook viewer. It is an independent project and is not affiliated with Project Jupyter or nbviewer. <a href="/">Open the viewer</a>, read the <a href="https://github.com/chizkidd/nbview#readme">README</a>, or see <a href="https://github.com/chizkidd/nbview/blob/main/CHANGELOG.md">what changed</a>, or read the <a href="/privacy">privacy note</a>.</p>`,
};

export const onRequest = ({ request, env }) => render(request, env, SPEC);
