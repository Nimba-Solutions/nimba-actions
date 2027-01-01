# Pull request validation

**Nimba / Validated revision** tracks the latest PR commit. The original commit stays red after an automatic fix. The correction stays pending until source validation and any enabled package jobs finish.

| Blocker | Action |
| --- | --- |
| **Approve workflows** | A repository writer must approve the bot run. |
| No run for the latest commit | Check the caller’s event filters, including `synchronize`. |
| Fix publication failed | Check the PR branch for the correction before retrying. |
| Cleanup failed | Check the Dev Hub for an abandoned scratch org. |

## Install the feature workflow

Complete [environment and secret setup](../README.md#before-the-first-run). Copy [nimba-feature.yml](../examples/nimba-feature.yml) to `.github/workflows/nimba-feature.yml`. Replace `main` with your default branch. Forks and merge queues need a separate validation policy.

The example uses `writer-prs: true`. Use it only if you trust writers to run project code with validation credentials. For human-triggered PRs, both the author and actor need write access. Leave bot synchronization events enabled so Nimba can validate signed fixes. Keep the example’s permissions for checking runs, committing fixes, updating PR comments and posting commit statuses.

For review-based validation, set `writer-prs: false`, configure required reviewers for **Feature Validation**, then set `NIMBA_REVIEWED_PRS` to `enabled`. Review workflows, project tasks and configuration before allowing a run. Rerun validation after another repository reviewer approves the current commit. Automatic PR fixes require writer mode.

## Enable automatic fixes

Use Nimba CLI `0.0.1` or later and add `fix: true` at the top level of `nimba.yml`. Leave `capture-failure` off and remove separate recovery callers.

The source job can fix a missing identifier when a writer opens a same-repository PR that changes only existing Apex implementation classes in `force-app/main/default/classes`. Nimba retries deployment in the same scratch org and continues the flow. After validation passes, the action checks the PR revision and file contents again, commits the fix and links to it in the summary. A failed write fails the job.

### Resume an interrupted fix

Add `/.sf/` and `/.sfdx/` to the project’s `.gitignore`. An unexpected file in the checkout blocks publication even when the fix passes validation.

Set the repository secret `NIMBA_FIX_CHECKPOINT_KEY` to 32 random bytes encoded as 64 hexadecimal characters. From the consumer repository, a maintainer can generate the key and send it directly to GitHub without printing it.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))" | gh secret set NIMBA_FIX_CHECKPOINT_KEY
```

Pass it to the reusable workflow under `jobs.feature.secrets` in `.github/workflows/nimba-feature.yml`.

```yaml
NIMBA_FIX_CHECKPOINT_KEY: ${{ secrets.NIMBA_FIX_CHECKPOINT_KEY }}
```

After a runner interruption, choose **Re-run failed jobs** on the original run. The replacement runner checks permissions and the PR revision again, creates a scratch org and runs validation. If it reaches the same model request, it can reuse the completed response. Requests interrupted before upload may run again. A new run or changed request starts fresh.

The runner encrypts each completed diagnosis or edit response before saving it as a one-day Actions artifact. Responses can contain source excerpts. Keep the key restricted to trusted workflows. Rotating it makes previous checkpoints unavailable. Without the key, automatic fixes still run and a retry repeats inference.

### Choose a model

Nimba Actions v0.20.1 uses the same model for diagnosis, code edits and commit subjects. The default, Qwen3 4B, runs on the GitHub runner without an API key.

For a hosted model, set the provider and model once on the base branch in `nimba.yml`. The provider can receive compiler diagnostics and the affected Apex classes. Keep credentials out of the manifest.

```yaml
fix: true
fix_options:
  provider: openai
  model: gpt-4.1-mini
```

Store the provider key as the `NIMBA_AI_KEY` secret in **Feature Validation**. If you use a repository secret instead, pass it under `jobs.feature.secrets` in `nimba-feature.yml`.

```yaml
NIMBA_AI_KEY: ${{ secrets.NIMBA_AI_KEY }}
```

| Provider | Model and endpoint |
| --- | --- |
| `local` | The runner bundles `qwen3-4b`. |
| `openai` or `anthropic` | Set `model` to a model ID available to your account. |
| `openai-compatible` | Set `model` and `endpoint`. Set the repository variable `NIMBA_AI_ENDPOINT` to the same HTTPS base URL, including any API version path. Flowkit appends `/chat/completions`. |

To override the project for one workflow, add these inputs under `jobs.feature.with`.

```yaml
fix-provider: openai
fix-model: gpt-4.1-mini
```

Workflow inputs take precedence over the Actions variables `NIMBA_AI_PROVIDER` and `NIMBA_AI_MODEL`, which take precedence over `nimba.yml`. To change just the model, set only `fix-model`. When switching to a hosted provider, supply its model and key.

### Customize commit subjects

The model uses Conventional Commits by default. To change the convention for the project, replace `fix: true` on the base branch with this block.

```yaml
fix:
  enabled: true
  commit:
    instructions: |
      Use Gitmoji. Start bug fixes with 🐛 and name the affected class.
      Keep the subject under 72 characters.
```

For an exception, set `jobs.feature.with.fix-commit-instructions` in the calling workflow. It replaces the project instructions. Nimba rejects multiline subjects and CI skip directives, and adds its own verification reference.

Bot runs validate the new revision with automatic fixes disabled. Package jobs, fork PRs, protected head branches and runs requesting outputs cannot publish fixes.

## Verify the setup on a draft PR

Start with a branch that passes validation. Change only an existing Apex implementation class. Misspell a reference to a local variable, leave its declaration intact and open a draft PR.

Check that the bot changed only the misspelled identifier. The PR comment should link to the compiler error, the diff and the independent run. Close the draft without merging.

## Save diagnostics instead of applying fixes

Set `capture-failure: true` under the feature job’s `with` section to save `failure.json` after a source failure. Download `nimba-failure-<run ID>-<attempt>-source` from the run summary within seven days. Treat the report as untrusted input. It can include component names, tracked paths and Apex test names. An `incomplete` outcome means some evidence was unavailable.

## Require validation before merge

A repository administrator sets this up once. The workflow has no repository administration permission.

1. Run a same-repository PR through clean validation so GitHub can find the checks.
2. Under **Settings → Rules → Rulesets**, create or edit an active branch ruleset for the default branch. Require a pull request, an independent approval and dismissal of stale approvals after new commits.
3. Enable **Require status checks to pass** and **Require branches to be up to date**. Require **Nimba / Validated revision**, **Feature validation / Report validation result** and **Feature validation / Validate Salesforce source** from GitHub Actions. If you renamed the caller job, select both the report and source checks under the new caller name.
4. If you always set `test-package: true`, also require **Build feature package** and **Install and test feature package** under that caller. The combined status also includes both package jobs when enabled.
5. Protect workflow files and `nimba.yml` through required code owner review. Limit bypass access. Selecting GitHub Actions as the source still allows other workflows with write permission to post statuses.

If the base changes during a run, update the PR branch and validate again. A failed status write fails the job. If only the comment fails, use the commit status and run summary.

[GitHub required checks](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks) · [Workflow approval for token events](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)
