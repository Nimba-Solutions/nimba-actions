# Nimba Actions

Use these workflows to validate Salesforce source and build, test and promote unlocked packages. Start with `feature.yml` and leave `test-package` off for a source-only check. The workflows use Ubuntu and Node.js 24.

## Before the first run

The caller needs a committed `nimba.yml` and scratch definitions for `feature` and `release`. Setup downloads Nimba from its private GitHub release and verifies its SHA-256 digest. A developer’s local preview tarball is never needed on the runner.

Set the repository variables `NIMBA_VERSION` (without the leading `v`) and `NIMBA_SHA256` to a release that includes the five CI flows and the `--output` and `--package-hub-id` options. Version 0.1.0-beta.1 predates those features.

Create these GitHub environments in the **calling repository**. Restrict beta and promotion deployments to the default branch. Choose who can approve each environment under **Settings → Environments**.

| Environment | Purpose | Variables |
|---|---|---|
| `nimba-validation` | Test source and install packages in temporary scratch orgs. Optionally build a separate feature package. | `NIMBA_HUB_ID` for package builds |
| `nimba-beta` | Build a validated unlocked beta. | `NIMBA_HUB_ID` |
| `nimba-promotion` | Promote one tested version. | `NIMBA_HUB_ID` and the expected `NIMBA_PACKAGE_ID` |

Set these **environment secrets** in each environment.

- `NIMBA_RUNTIME_TOKEN` needs read access to contents in the private Nimba repository.
- `DEV_HUB_AUTH_URL` is an SFDX auth URL. Use a dedicated identity with only the permissions needed for that environment. Reserve promotion privileges for the promotion environment.

You can also pass organization or repository secrets directly to the workflows. Pass the runtime token as `NIMBA_RUNTIME_TOKEN`. Use `VALIDATION_AUTH_URL` for scratch tests and feature builds, `BETA_AUTH_URL` for beta builds and `DEV_HUB_AUTH_URL` for promotion. Environment secrets take precedence.

Use the Salesforce IDs for the hub (`00D`) and package (`0Ho`). Use the full 18-character package ID returned by the build.

## Run the workflows

Use the same release tag for all four workflows. For example, save this caller as `.github/workflows/nimba-beta.yml` when using environment secrets.

```yaml
name: Build and test a Salesforce beta
on:
  workflow_dispatch:
permissions:
  contents: read
  pull-requests: read
jobs:
  beta:
    name: Release beta
    uses: Nimba-Solutions/nimba-actions/.github/workflows/beta.yml@v0.3.0
```

Run each workflow manually on the default branch. Give each caller `contents: read` and `pull-requests: read`, plus `actions: read` for install and promotion.

1. Call `feature.yml`. Source validation deploys to a fresh scratch org and runs Apex tests. With `test-package: true`, a parallel job builds a separate feature package. The install job uses the exact version and dependencies from the build.
2. Call `beta.yml` from `.github/workflows/nimba-beta.yml`. It creates a Salesforce beta, installs it in a scratch org and records the tested version in a GitHub artifact. The job summary shows the run ID and the `04t` version ID. Each build increments the minor version from the highest version in the Dev Hub.
3. Pass both IDs to `install.yml` to repeat the scratch installation, or to `promote.yml` to repeat the test and request promotion. Both check the successful beta run against the repository and the default-branch commit selected for this run. A new commit or an expired artifact requires a new beta.
4. Review the version in the promotion job before approving it. Promotion makes the version installable in production. It does not install it in a customer org, create a GitHub release or merge branches.

Scratch cleanup runs even if validation fails. If a runner disappears, check the Dev Hub for abandoned scratch orgs.

The beta run shows three jobs. **Build unlocked beta** creates the version in the Dev Hub. **Install and test beta** shows the version number and runs the installation and Apex tests together in a fresh scratch org. **Save tested beta for promotion** publishes the tested package record, an installation link and both IDs for reuse.

If you previously called the internal `run.yml` workflow directly, switch to the workflow for your operation before upgrading. The four public workflows keep their existing inputs and outputs.

### Save source validation failures

Use Nimba Actions `v0.2.0` with Nimba CLI `0.1.0-beta.5` or later. Set `capture-failure: true` under `with` in the job that calls `feature.yml`. After a failure, download `nimba-failure-<run ID>-<attempt>-source` from the run summary within seven days. The artifact contains `failure.json`. Successful runs and callers that leave the option off produce no failure artifact.

The report records setup, validation and cleanup failures separately. It can include component names, tracked file paths and Apex test names. It omits raw logs and assertion messages. An `incomplete` outcome means the action could not collect a complete set of diagnostics, for example when the CLI predates structured failure reporting. Treat the report as untrusted input. Capturing it makes no model requests and leaves the job failed.

## Pull requests

For automatic feature checks, trigger the caller on `pull_request` against the default branch. Set `test-package: true` to include the feature build and scratch installation. Set `writer-prs: true` only if you trust repository writers to run project code with the validation credentials. This option checks that the PR comes from the same repository and that both the author and event actor have write access. Allow `refs/pull/*/merge` in the validation environment if you restrict deployment branches.

Only enable `NIMBA_REVIEWED_PRS=enabled` after configuring required reviewers for `nimba-validation`. A project can execute its own code with the credentials of the job. Review all changes to workflows, project tasks and configuration. Forks are excluded. For same-repository pull requests, rerun the check after a different repository reviewer approves the current head commit.

## Diagnose failed source checks

Recovery is optional. With Nimba Actions `v0.4.2`, the recovery job runs Qwen3 4B on the GitHub runner by default. You need no model API key. Set `NIMBA_VERSION` and `NIMBA_SHA256` to Nimba CLI `0.1.0-beta.6` or later and its matching digest.

On the default branch, save the feature caller as `.github/workflows/nimba-feature.yml`. Give it the workflow name `Check Salesforce source`, trigger it on `pull_request`, and set `capture-failure: true` on the job that calls `feature.yml`. Choose one version of the feature workflow from `v0.2.0`, `v0.3.0`, `v0.4.0`, `v0.4.1`, `v0.4.2`, `v0.5.0`, `v0.6.0`, `v0.7.0`, `v0.7.1`, `v0.8.0` or `v0.8.1`. Keep the validation approval policy described above.

Set `NIMBA_RUNTIME_TOKEN` as a repository or organization secret for private CLI downloads. The recovery job has no access to the validation environment’s secrets. Review the default branch’s `nimba.yml` for custom recovery instructions. Save this second caller as `.github/workflows/nimba-recover.yml` on the default branch.

```yaml
name: Diagnose Salesforce failures
on:
  workflow_run:
    workflows: [Check Salesforce source]
    types: [completed]
permissions:
  actions: read
  contents: read
  pull-requests: read
jobs:
  diagnose:
    if: github.event.workflow_run.conclusion == 'failure'
    uses: Nimba-Solutions/nimba-actions/.github/workflows/recover.yml@v0.8.1
    secrets:
      NIMBA_RUNTIME_TOKEN: ${{ secrets.NIMBA_RUNTIME_TOKEN }}
```

The defaults are `provider: local`, `model: qwen3-4b` and `mode: analyze`. Each local recovery job downloads about 2.5 GB of model weights. Nimba verifies their checksum and the llama.cpp server checksum before each launch. Inference uses runner CPU time. The server stops after diagnosis. A local failure never triggers an external model call.

To send evidence to an external provider, pass `NIMBA_AI_KEY: ${{ secrets.NIMBA_AI_KEY }}` alongside the runtime secret and select a provider under `with`. When upgrading an existing OpenAI caller, specify `provider: openai` to keep using OpenAI. The default OpenAI model is `gpt-4.1-mini`. For Anthropic, set `provider: anthropic` and choose a model. For a compatible server, set `provider: openai-compatible`, `model` and an HTTPS base URL such as `https://models.example.org/v1` for `endpoint`. Flowkit appends `/chat/completions`.

Open the recovery job summary for the diagnosis and evidence IDs. Recovery requires an open pull request from the same repository against the default branch. The author and run actors must be human writers. A changed feature caller, stale revision or incomplete report stops recovery. Run source validation again after the branch changes.

Set `mode: repair` only if you also authorize sending the full contents of up to five eligible Apex classes to the provider. When a proposal passes the CLI checks and the pull request still matches, download the unverified patch from the recovery run within seven days. Review it and run normal validation on a new commit. The `recover.yml` workflow never signs in to Salesforce, pushes changes or clears the original failure.

### Commit a repair to the open pull request

Use `heal.yml@v0.8.1` in place of the read-only recovery caller above when you want Nimba to push a correction. The PR head branch must be unprotected and cannot start with `release/`, `beta/` or `refs/`. The pull request may change only existing Apex classes under `force-app/main/default/classes`. Nimba can edit only implementation classes cited in the deployment failure.

On the default branch, add this to `nimba.yml`. Use Nimba CLI `0.1.0-beta.7` with Flowkit `0.26.4` or later.

```yaml
recovery:
  mode: repair
  apply: commit
  max_attempts: 3
```

In `.github/workflows/nimba-feature.yml`, use `feature.yml@v0.8.1` and keep the `pull_request` trigger. Add the following under `on`. Recovery uses the repository’s GitHub token to start this workflow on the repaired branch. If `nimba-validation` restricts deployment branches, allow the PR head branches you trust for repair dispatches. The `refs/pull/*/merge` rule covers only pull request events.

```yaml
  workflow_dispatch:
    inputs:
      repair-head:
        type: string
        default: ''
      test-package:
        type: boolean
        default: true
```

Allow dispatches in the feature job condition. Set `writer-prs: true` and `capture-failure: true`. For dispatches, pass `inputs.test-package` to `test-package`. Keep your existing package choice for pull requests. The runner checks the signed bot commit, open PR and merge parents before using Salesforce credentials. Update the PR branch from the default branch before relying on automatic repairs.

Add this job alongside the `feature` job in `nimba-feature.yml`. It posts **Nimba / Feature validation** on the PR commit with a link to the feature run. GitHub can omit dispatched runs from the PR checks list. If the repaired source fails, this job requests another attempt within the project budget.

```yaml
  result:
    needs: feature
    if: >-
      always() && !cancelled() && needs.feature.result != 'skipped' &&
      (github.event_name == 'pull_request' || inputs.repair-head != '')
    permissions:
      actions: write
      statuses: write
      contents: read
    uses: Nimba-Solutions/nimba-actions/.github/workflows/feature-result.yml@v0.8.1
    with:
      result: ${{ needs.feature.result }}
```

In `.github/workflows/nimba-recover.yml`, keep the `workflow_run` trigger for the initial failure and add the following under `on` for retries.

```yaml
  workflow_dispatch:
    inputs:
      failed-run:
        description: Failed feature run on a bot repair
        type: string
        required: true
```

Replace the permissions and jobs with the following.

```yaml
permissions:
  actions: write
  contents: write
  pull-requests: read
jobs:
  repair:
    if: >-
      (github.event_name == 'workflow_dispatch' && github.actor == 'github-actions[bot]') ||
      (github.event.workflow_run.event == 'pull_request' &&
       github.event.workflow_run.conclusion == 'failure' &&
       github.event.workflow_run.head_repository.id == github.event.repository.id)
    uses: Nimba-Solutions/nimba-actions/.github/workflows/heal.yml@v0.8.1
    secrets:
      NIMBA_RUNTIME_TOKEN: ${{ secrets.NIMBA_RUNTIME_TOKEN }}
```

When Salesforce identifies a missing variable and its line, Nimba commits only a single unambiguous identifier correction on that line. The suggested name must already appear in the file.

A successful recovery run means the bot committed a correction and requested feature validation. Check the **feature workflow** on the latest PR commit for the result. GitHub may pause the separate pull request event from the bot. The dispatched feature run checks the merge revision and repeats the original package choice. Jobs restricted to `pull_request` events need to allow this dispatch to run on repairs. Another failed feature run can trigger recovery again.

Set `max_attempts` to a positive integer on the default branch. The default is three. Each eligible deployment failure can start a separate GitHub run until the project reaches its budget. Each attempt consumes runner time and a fresh scratch org. GitHub and Salesforce quotas still apply. A stale revision, missing patch or failed cleanup stops the run. Review every commit, including failed attempts. Nimba never approves or merges the PR. Require an approving review on the default branch and dismiss stale approvals when new commits arrive.

The commit trailer `nimba-recovery: 52626901668 (attempt 1/3)` identifies the GitHub run and the first of up to three attempts.

## Automatic releases

Trigger the beta caller on pushes to the default branch. To publish installation links, add a job that needs the successful beta or promotion job. Give only that publishing job `contents: write`. It needs no checkout. For a promoted version use `channel: release` and the promotion job outputs instead.

```yaml
  publish:
    needs: beta
    runs-on: ubuntu-24.04
    permissions:
      contents: write
    steps:
      - uses: Nimba-Solutions/nimba-actions/publish@v0.3.0
        with:
          channel: beta
          version-id: ${{ needs.beta.outputs.version-id }}
          version-number: ${{ needs.beta.outputs.version-number }}
```

## Custom workflows

Use `prepare` to check the event and target, install the tools, sign in to the Dev Hub and check out the selected commit. For custom setup, you can call `setup` and `auth` separately. Each action documents its inputs in `action.yml`.

The `run` action accepts either a flow or a task. Pass overrides as a JSON object in `options`. For package flows, `outputs` maps each requested output to a step field, for example `{"version-id":"1.subscriber_package_version_id"}`. The action validates requested outputs before publishing them. Task data and raw CLI logs stay out of GitHub summaries.

Run `npm test` for the action tests. Run `python3 tests/workflows.py` with PyYAML, Bash and jq to exercise the workflow checks without Salesforce credentials.
