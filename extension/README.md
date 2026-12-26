# nbview for GitHub (Browser Extension)

Adds one-click **Open in nbview** buttons on GitHub `.ipynb` file pages and **Diff in nbview** buttons on GitHub pull request and branch-compare diffs.

- **Zero permissions, zero tracking:** runs only on `https://github.com/*` and opens links to `https://nbview.org` in a new tab.
- **Shows what the pull request changes:** the diff starts where the pull request split from its base branch, and pull requests from forks work too.
- **Works with private repos:** `nbview.org` fetches private notebooks directly in your browser using your saved fine-grained token or GitHub sign-in.

## Install locally (Chrome, Brave, Edge)

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this `extension/` folder.
3. Visit any `.ipynb` file or pull request on GitHub.

## Install locally (Firefox)

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...** and select `extension/manifest.json`.
