# Legacy recovery workflows

The following examples use separate workflows on older releases. For new projects, use [inline fixes](../docs/validation.md) and leave `capture-failure` off.

### Diagnose failed source checks

Recovery is optional. The recovery job runs Qwen3 4B on the GitHub runner by default. You need no model API key. Set `NIMBA_VERSION` and `NIMBA_SHA256` to Nimba CLI `0.1.0-beta.6` or later and its matching digest.

On the default branch, save the feature caller as `.github/workflows/nimba-feature.yml`. Give it the workflow name `Check Salesforce source`, trigger it on `pull_request`, and set `capture-failure: true` on the job that calls `feature.yml`. Use `feature.yml@v0.11.0`. Keep the [validation approval policy](../docs/validation.md#install-the-feature-workflow).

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
    uses: Nimba-Solutions/nimba-actions/.github/workflows/recover.yml@v0.11.0
    secrets:
      NIMBA_RUNTIME_TOKEN: ${{ secrets.NIMBA_RUNTIME_TOKEN }}
```

The defaults are `provider: local`, `model: qwen3-4b` and `mode: analyze`. Each local recovery job downloads about 2.5 GB of model weights. Nimba verifies their checksum and the llama.cpp server checksum before each launch. Inference uses runner CPU time. The server stops after diagnosis. A local failure never triggers an external model call.

To send evidence to an external provider, pass `NIMBA_AI_KEY: ${{ secrets.NIMBA_AI_KEY }}` alongside the runtime secret and select a provider under `with`. When upgrading an existing OpenAI caller, specify `provider: openai` to keep using OpenAI. The default OpenAI model is `gpt-4.1-mini`. For Anthropic, set `provider: anthropic` and choose a model. For a compatible server, set `provider: openai-compatible`, `model` and an HTTPS base URL such as `https://models.example.org/v1` for `endpoint`. Flowkit appends `/chat/completions`.

Open the recovery job summary for the diagnosis and evidence IDs. Recovery requires an open pull request from the same repository against the default branch. The PR author and the users who trigger the initial run must have write access. A changed feature caller, stale revision or incomplete report stops recovery. Run source validation again after the branch changes.

Set `mode: repair` only if you also authorize sending the full contents of up to five eligible Apex classes to the provider. When a proposal passes the CLI checks and the pull request still matches, download the unverified patch from the recovery run within seven days. Review it and run normal validation on a new commit. The `recover.yml` workflow never signs in to Salesforce, pushes changes or clears the original failure.

### Commit a repair to the open pull request

Use `heal.yml@v0.11.0` instead of `recover.yml` to commit corrections through a private GitHub App. The diagnosis job has read access. A separate job checks the proposed patch and uses the app to commit against the verified PR head. The PR head branch must be unprotected and cannot start with `release/`, `beta/`, `refs/`, `nimba-repair/` or `nimba/repair/`. The pull request may change only existing Apex classes under `force-app/main/default/classes`. Nimba can edit only implementation classes cited in the deployment failure.

Use Nimba CLI `0.1.0-beta.12` or later with Flowkit `0.29.0` or later. To let the app commit a correction, replace the old `heal` or `recovery` section in the default branch’s `nimba.yml` with these settings.

```yaml
fix: true
fix_options:
  apply: commit
  max_attempts: 3
```

#### Configure the GitHub App

1. Register a private GitHub App under your organization. Disable webhooks, grant **Contents: Read and write** and leave other permissions at their defaults. Install the app only on the repository that needs repairs.
2. Under **Credentials → Workload federation**, [create a GitHub Actions policy](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/creating-a-workload-federation-policy-for-a-github-app). Select the calling repository, `.github/workflows/nimba-recover.yml`, its default branch and only the `workflow_run` event. The commit job uses OIDC. No app private key or client secret is needed.
3. Set two Actions repository variables. Copy the app’s **Client ID** into `NIMBA_APP_CLIENT_ID`. Set `NIMBA_REPAIR_BOT` to the app slug followed by `[bot]`, for example `nimba-ci[bot]`.

Protect changes to the recovery workflow. Any matching run can request all permissions granted to the app installation.

#### Configure the callers

Save both workflows on the default branch and update open PR branches to include them. These examples assume `main` and repository secrets. If you use validation environment secrets, omit the feature job’s `secrets` block. Recovery still needs the repository or organization secret `NIMBA_RUNTIME_TOKEN`.

In `.github/workflows/nimba-feature.yml`, allow the configured app to trigger validation on `synchronize`. This example skips package builds for drafts and branches under `ci/`.

```yaml
name: Check Salesforce source
on:
  pull_request:
    branches: [main]
    types: [opened, synchronize, reopened, ready_for_review]
  workflow_dispatch:
    inputs:
      test-package:
        description: Also build and test an unlocked feature package
        type: boolean
        default: true

permissions:
  contents: read
  pull-requests: read

jobs:
  feature:
    if: >-
      github.event_name == 'workflow_dispatch' ||
      (github.event.pull_request.head.repo.full_name == github.repository &&
       (github.event.sender.type == 'User' ||
        (github.event.action == 'synchronize' && github.event.sender.type == 'Bot' &&
         github.event.sender.login == vars.NIMBA_REPAIR_BOT)))
    name: Feature validation
    uses: Nimba-Solutions/nimba-actions/.github/workflows/feature.yml@v0.11.0
    secrets:
      NIMBA_RUNTIME_TOKEN: ${{ secrets.NIMBA_RUNTIME_TOKEN }}
      VALIDATION_AUTH_URL: ${{ secrets.DEV_HUB_AUTH_URL }}
    with:
      writer-prs: true
      capture-failure: ${{ github.event_name == 'pull_request' }}
      test-package: ${{ (github.event_name == 'pull_request' && !github.event.pull_request.draft && !startsWith(github.head_ref, 'ci/')) || (github.event_name == 'workflow_dispatch' && inputs.test-package) }}
```

In `.github/workflows/nimba-recover.yml`, match `workflows` to the feature caller’s name.

```yaml
name: Repair failed Apex validation
on:
  workflow_run:
    workflows: [Check Salesforce source]
    types: [completed]
permissions:
  actions: read
  contents: read
  id-token: write
  pull-requests: read
jobs:
  repair:
    if: >-
      github.event.workflow_run.event == 'pull_request' &&
      github.event.workflow_run.conclusion == 'failure' &&
      github.event.workflow_run.head_repository.id == github.event.repository.id
    uses: Nimba-Solutions/nimba-actions/.github/workflows/heal.yml@v0.11.0
    secrets:
      NIMBA_RUNTIME_TOKEN: ${{ secrets.NIMBA_RUNTIME_TOKEN }}
```

If you used the previous repair workflows, remove the `feature-result.yml` job and the `repair-head` and `failed-run` dispatch inputs. Switch any required commit status named **Nimba / Feature validation** to the native PR checks. After verifying a repair, remove any environment rule that allowed feature branches solely for dispatches. Keep `refs/pull/*/merge`.

When Salesforce identifies a missing variable and its line, Nimba commits only a single unambiguous identifier correction on that line. The suggested name must already appear in the file.

A successful repair means the app committed a correction. Check the **feature workflow** on the latest PR commit for the validation result. GitHub runs the same PR checks after each repair.

Set `max_attempts` to a positive integer on the default branch. The default is three. Each eligible deployment failure can start a separate GitHub run until the project reaches its budget. Each attempt consumes runner time and a fresh scratch org. GitHub and Salesforce quotas still apply. A stale revision or failed cleanup stops the run. If diagnosis produces no patch, the workflow skips the upload and commit. Review every commit, including failed attempts. Nimba never approves or merges the PR. Require an approving review on the default branch and dismiss stale approvals when new commits arrive.

The commit trailer `nimba-recovery: 52626901668 (attempt 1/3)` identifies the GitHub run and the first of up to three attempts.
