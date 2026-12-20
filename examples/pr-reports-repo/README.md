# A reports repository for GraphLoom review pages

The files in this directory are the starting point of the repository that
`pr-intake-review` publishes its HTML report to, when its profile says
`comments.reportPages` ([design §6.11.1](../../docs/design-pr-review-graph.md#6111-publishing-the-report)).
GraphLoom writes `<project>/<pull request>/<head12>/review.html` there; GitHub Pages
serves it; the review it posts links the page. GitHub Pages has no time to live, so
this repository expires its own pages with a scheduled Action.

## Setting it up (once, by the operator)

1. Create the repository (for example `hanahmily/pr-reports`), **public** unless your plan
   serves private Pages: a Pages site of a public repository is public, whatever the
   reviewed repository is. Publish only reports of repositories whose review you are happy
   to make public.
2. Copy this directory's `.nojekyll`, `scripts/prune.mjs` and `.github/workflows/prune.yml`
   into it, commit to `main`.
3. Settings → Pages → Build and deployment: Deploy from a branch, `main`, `/ (root)`.
4. Create a fine-grained token on that repository alone with **Contents: read and write**
   (nothing else). Put it in the hub's token env file under the variable the runner config
   names as `github.reportTokenEnv`, and capture it with `graphloom hub service
   --token-env-file … --report-token --write`. No other GraphLoom executor sees it.
5. Add to the review profile:

   ```json
   "comments": { "reportPages": { "repo": "hanahmily/pr-reports", "keep": 2 } }
   ```

If the branch is protected, the Action's squash step needs force pushes allowed for
`github-actions[bot]`, and the publishing token must be allowed to push (the publisher
never forces).

## How pages expire

| What | Where | Default |
|---|---|---|
| Heads of one pull request beyond the newest `keep` | the publisher, in the publishing commit | `keep` 2 (at most 10) |
| A pull request whose newest page is older than the TTL | `prune.yml`, daily | 30 days (`TTL_DAYS`) |
| A pull request closed or merged longer ago than the grace | `prune.yml`, daily | 7 days (`CLOSED_DAYS`) |
| Git history of deleted pages | `prune.yml`, first of the month | squashed to one commit |

Edit the `env:` block of `prune.yml` to change the TTL and the grace. The closed rule reads
the public pull request state with the workflow's own `GITHUB_TOKEN`; it assumes the reviewed
repositories belong to `SOURCE_OWNER` (default: this repository's owner), and is off when that
is empty. The TTL rule needs nothing: it reads each pull request's `index.json`, which the
publisher keeps (`{ "heads": [{ "name", "publishedAt" }] }`).

`node scripts/prune.mjs --dry-run` shows what would go. The script also rewrites `index.html`,
the front page that lists what is left.

## Trade-offs

- **Deleted is deleted only after the squash.** A page removed by the daily run is gone from
  the site (after Pages redeploys, a minute or two) but stays in git history until the monthly
  squash; a leaked page needs the squash (run the workflow by hand with `squash`), and GitHub
  may keep unreachable objects and caches for a while longer.
- **The squash rewrites history.** That is the point; nobody should depend on this repository's
  commits. A publication racing the squash finds the branch moved and rebuilds on its next
  attempt (the publisher never forces).
- **Pages are public and unlisted, not private.** The addresses carry no secret.
- **The token is narrow.** Contents read and write on this one repository; the publisher
  accepts only report files, under paths it validates, and never writes outside
  `<project>/<number>/<head12>/`.
