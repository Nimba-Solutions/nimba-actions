# Pull request validation

**Look for Nimba / Validated revision on the latest commit.** If the run summary says **Fixed automatically**, the retry passed and Nimba committed the fix. The new commit still needs a clean run. Nimba updates one comment on the PR with the result, commit and run links.

On the Commits tab, the original commit shows a failed status with a link to the correction. The corrected commit stays pending until a fresh run reports its result. Both Actions runs and both Feature Validation deployments can show success because the first run completed its retry.

Nimba posts the fix notice as soon as the source job publishes a correction and finishes cleanup. On the new commit, **Report validation result** waits for source validation and every enabled package job. It updates the same comment and the commit status. A failed, cancelled or skipped required job prevents success. Other workflows and human reviews report separately.

| What you see | What to do |
| --- | --- |
| ⚠️ Automatic fix committed | Review the linked Apex diff. If GitHub shows **Approve workflows**, a writer must approve the run. This allows CI to start. Code review is separate. |
| ✅ Nimba automatically fixed a validation failure | The corrected commit passed a fresh validation run. Review the fix before merging. |
| ✅ Nimba · Feature validation passed | Check any remaining reviews and other workflows. |
| ❌ Nimba · Feature validation failed | Open the run summary. The author should correct source or test failures. If the fix could not be published, check the branch before retrying. |
| Package build, installation or tests failed or did not finish | Open the package job in the linked run, resolve the issue and rerun validation. |
| ❌ Setup or cleanup failed | A maintainer should check access, the Dev Hub and any leftover scratch orgs, then rerun. |
| Expected, pending, cancelled or incomplete | Check the latest commit for a queued run or approval prompt. If no run started, check the caller and its event filters. Rerun cancelled or incomplete validation on the current commit. |

## Install the feature workflow

Complete [environment and secret setup](../README.md#before-the-first-run) first. Use this example only for repositories where you trust writers to run project code with validation credentials. It covers same-repository PRs to `main`. Replace `main` with your default branch. Forks and merge queues need a separate validation policy.

Save this exact path as `.github/workflows/nimba-feature.yml`. Nimba checks the filename before it publishes a fix. When upgrading, add both write permissions for status reporting and PR comments. Leave bot synchronization events enabled.

```yaml
name: Check Salesforce source
on:
  pull_request:
    branches: [main]
    types: [opened, reopened, synchronize, ready_for_review]
permissions:
  actions: read
  contents: write
  pull-requests: write
  statuses: write
concurrency:
  group: nimba-feature-${{ github.event.number }}
  cancel-in-progress: false
jobs:
  feature:
    name: Feature validation
    if: github.event.pull_request.head.repo.full_name == github.repository
    uses: Nimba-Solutions/nimba-actions/.github/workflows/feature.yml@v0.16.1
    with:
      writer-prs: true
```

To enable automatic fixes, use Nimba CLI `0.1.0-beta.12` and add `fix: true` at the top level of `nimba.yml`. Leave `capture-failure` off. Remove separate recovery callers when switching to inline fixes. Only eligible changes to existing Apex implementation classes can receive an automatic commit. Other changes still run validation.

## Require validation before merge

A repository administrator sets this up once. The workflow has no repository administration permission.

1. Run a same-repository PR through clean validation so GitHub can find the checks.
2. Under **Settings → Rules → Rulesets**, create or edit an active branch ruleset for the default branch. Require a pull request, an independent approval and dismissal of stale approvals after new commits.
3. Enable **Require status checks to pass** and **Require branches to be up to date**. Require **Nimba / Validated revision**, **Feature validation / Report validation result** and **Feature validation / Validate Salesforce source** from GitHub Actions. If you renamed the caller job, select both the report and source checks under the new caller name.
4. If you always set `test-package: true`, also require **Build feature package** and **Install and test feature package** under that caller. The combined status also includes both package jobs when enabled.
5. Protect workflow files and `nimba.yml` through required code owner review. Limit bypass access. Selecting GitHub Actions as the source still allows other workflows with write permission to post statuses.

Verify enforcement on a draft PR. A fix should leave the new commit pending until fresh validation finishes. A skipped job cannot publish a successful Nimba status. If the base changes during a run, update the PR branch and validate again. A failed status write fails the job. If only the comment fails, use the commit status and run summary.

[GitHub required checks](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks) · [Workflow approval for token events](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)
