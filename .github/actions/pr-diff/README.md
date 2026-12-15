# nbview PR diff Action

Posts (and updates) one comment on pull requests touching `.ipynb` files with direct `nbview.org` diff and view links.

## Add to any repository

Create `.github/workflows/nbview.yml` in the repository where you want PR comments:

```yaml
name: Notebook diffs
on:
  pull_request:
    paths: ["**/*.ipynb"]
permissions:
  pull-requests: write
jobs:
  nbview:
    runs-on: ubuntu-latest
    steps:
      - uses: chizkidd/nbview/.github/actions/pr-diff@main
```

Works on both public and private repositories: `nbview.org` renders private notebooks directly in the reviewer’s browser using their own GitHub token or sign-in.
