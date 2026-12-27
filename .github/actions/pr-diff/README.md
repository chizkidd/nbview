# nbview PR diff Action

Posts (and updates) one comment on pull requests touching `.ipynb` files with direct `nbview.org` diff and view links.

## Add to any repository

Create `.github/workflows/nbview.yml` in the repository where you want PR comments:

```yaml
name: Notebook diffs
on:
  pull_request_target:
    paths: ["**/*.ipynb"]
permissions:
  contents: read
  pull-requests: write
jobs:
  nbview:
    runs-on: ubuntu-latest
    steps:
      - uses: chizkidd/nbview/.github/actions/pr-diff@main
```

Each **Diff** link shows only what the pull request changes: its latest commit against the commit where it split from the base branch. The links name exact commits, so opening them does not use up the reader’s GitHub request limit, and the comment is updated when new commits are pushed. New notebooks get a **View** link, and deleted ones a link to the old version.

## Why `pull_request_target`

GitHub gives a workflow that runs on `pull_request` a read-only token when the pull request comes from a fork, so it cannot comment. `pull_request_target` runs the workflow file from your default branch with a token that can. That is safe for this Action, because it only reads the list of changed files and never checks out or runs anything from the pull request. **Do not add a checkout or a build of the pull request’s code to this workflow**, since that code would then run with write access.

If you prefer `pull_request`, pull requests from your own branches still get a comment, and for forks the links go to the job summary.

If you added this Action before it supported forks, change `pull_request` to `pull_request_target` and add `contents: read` in your workflow file.

Works on both public and private repositories: `nbview.org` renders private notebooks directly in the reviewer’s browser using their own GitHub token or sign-in.
