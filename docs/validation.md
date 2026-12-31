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

Complete [environment and secret setup](../README.md#before-the-first-run). Copy [nimba-feature.yml](../examples/nimba-feature.yml) to `.github/workflows/nimba-feature.yml`. Replace `main` with your default branch. Forks and merge queues need a separate validation policy.

The example uses `writer-prs: true`. Use it only if you trust writers to run project code with validation credentials. For human-triggered PRs, both the author and actor need write access. Leave bot synchronization events enabled so Nimba can validate signed fixes. Keep the example’s permissions for checking runs, committing fixes, updating PR comments and posting commit statuses.

For review-based validation, set `writer-prs: false`, configure required reviewers for **Feature Validation**, then set `NIMBA_REVIEWED_PRS` to `enabled`. Review workflows, project tasks and configuration before allowing a run. Rerun validation after another repository reviewer approves the current commit. Automatic PR fixes require writer mode.

## Enable automatic fixes

Use Nimba CLI `0.1.0-beta.13` and add `fix: true` at the top level of `nimba.yml`. Leave `capture-failure` off and remove separate recovery callers.

The source job can fix a missing identifier when a writer opens a same-repository PR that changes only existing Apex implementation classes in `force-app/main/default/classes`. The runner downloads a local model on the first diagnosis request. Nimba retries deployment in the same scratch org and continues the flow. After validation passes, the action checks the PR revision and file contents again, commits the fix and links to it in the summary. A failed write fails the job.

GitHub can require approval to run validation on a commit from the repository token. Bot runs validate the new revision with automatic fixes disabled. Package jobs, fork PRs, protected head branches and runs requesting outputs cannot publish fixes.

## Verify the setup on a draft PR

Start with a branch that passes validation. Change only an existing Apex implementation class. Misspell a reference to a local variable, leave its declaration intact and open a draft PR. Keep the draft unmerged.

1. Check the original run for the compiler error. If Nimba cannot verify a correction, the run stays failed. Open the summary for the reason.
2. If the retry passes, inspect the bot commit. The original revision stays red and the correction waits for independent validation. Approve the workflow if GitHub asks.
3. Check the latest commit for **Nimba / Validated revision**. After every enabled job passes, the same comment links to the fix and the fresh run. Close the draft when you finish testing.

## Save diagnostics instead of applying fixes

Set `capture-failure: true` under the feature job’s `with` section to save `failure.json` after a source failure. Download `nimba-failure-<run ID>-<attempt>-source` from the run summary within seven days. Treat the report as untrusted input. It can include component names, tracked paths and Apex test names. An `incomplete` outcome means some evidence was unavailable.

## Require validation before merge

A repository administrator sets this up once. The workflow has no repository administration permission.

1. Run a same-repository PR through clean validation so GitHub can find the checks.
2. Under **Settings → Rules → Rulesets**, create or edit an active branch ruleset for the default branch. Require a pull request, an independent approval and dismissal of stale approvals after new commits.
3. Enable **Require status checks to pass** and **Require branches to be up to date**. Require **Nimba / Validated revision**, **Feature validation / Report validation result** and **Feature validation / Validate Salesforce source** from GitHub Actions. If you renamed the caller job, select both the report and source checks under the new caller name.
4. If you always set `test-package: true`, also require **Build feature package** and **Install and test feature package** under that caller. The combined status also includes both package jobs when enabled.
5. Protect workflow files and `nimba.yml` through required code owner review. Limit bypass access. Selecting GitHub Actions as the source still allows other workflows with write permission to post statuses.

Verify enforcement on a draft PR. A fix should leave the new commit pending until fresh validation finishes. A skipped job cannot publish a successful Nimba status. If the base changes during a run, update the PR branch and validate again. A failed status write fails the job. If only the comment fails, use the commit status and run summary.

[GitHub required checks](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks) · [Workflow approval for token events](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)
