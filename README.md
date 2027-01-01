# Nimba Actions

Validate Salesforce changes on pull requests, publish tested unlocked betas and promote a specific version after approval. The [four example workflows](examples/) use Nimba Actions `v0.19.0`. Start with feature validation if you only need PR checks.

## Before the first run

Commit `nimba.yml` and scratch org definitions for `feature` and `release` in your Salesforce repository. The Dev Hub must support scratch orgs. Enable unlocked packaging if you build packages. Allow GitHub Actions to use the shared workflows in `Nimba-Solutions/nimba-actions`.

The CLI release is private. Confirm that your team has read access to `Nimba-Solutions/nimba` before installing these workflows. Under **Settings → Secrets and variables → Actions**, set two repository variables from the [Nimba CLI release](https://github.com/Nimba-Solutions/nimba/releases/tag/v0.1.0-beta.21).

| Variable | Value |
| --- | --- |
| `NIMBA_VERSION` | `0.1.0-beta.21` without a leading `v` |
| `NIMBA_SHA256` | `3e4e757f4e11babafa51979c81d97d7fd8ac2c8d28d973c407eb476398845b4c` |

Under **Settings → Environments**, create the environments for the stages you use. Set `NIMBA_HUB_ID` to the Salesforce Dev Hub ID (`00D`) and `NIMBA_PACKAGE_ID` to the 18-character unlocked package ID (`0Ho`) where listed.

| Environment | Allowed refs and approvals | Environment variables |
| --- | --- | --- |
| Feature Validation | Default branch and `refs/pull/*/merge` | `NIMBA_HUB_ID` for package builds |
| Beta Validation | Default branch only | `NIMBA_HUB_ID` |
| Promotion Validation | Default branch only, with required reviewers | `NIMBA_HUB_ID`, `NIMBA_PACKAGE_ID` |

Add both secrets to each environment.

- `NIMBA_RUNTIME_TOKEN` needs read access to contents in the private `Nimba-Solutions/nimba` repository.
- `DEV_HUB_AUTH_URL` holds an SFDX auth URL for a dedicated Dev Hub user. Reserve permission to promote packages for **Promotion Validation**.

If you are upgrading, move your branch rules, reviewers, secrets and variables to the matching environments before switching callers. Beta builds, standalone revalidation and the scratch test before promotion all use **Beta Validation**.

## Install the workflows

**Configure required reviewers on Promotion Validation before enabling the promotion workflow.** Without reviewers, Salesforce promotion starts automatically after stable validation passes.

Copy the files you need into `.github/workflows/` in your repository. Keep the filenames. Nimba verifies the feature caller before committing a fix and the beta caller before accepting a tested version. Replace `main` with your default branch.

| Workflow | File | When it runs |
| --- | --- | --- |
| Nimba · Feature validation | [nimba-feature.yml](examples/nimba-feature.yml) | On same-repository PRs or manually. Draft PRs run source checks only. Ready PRs also build and test a feature package. |
| Nimba · Beta validation | [nimba-beta.yml](examples/nimba-beta.yml) | On every push to the default branch or manually. Publishes a GitHub prerelease under `beta/<version>` after testing. |
| Nimba · Beta revalidation | [nimba-install.yml](examples/nimba-install.yml) | Manually. Reinstalls the tested beta and its recorded dependencies in a fresh scratch org and runs Apex tests. |
| Nimba · Stable validation and promotion | [nimba-promote.yml](examples/nimba-promote.yml) | Manually. Retests the beta, requests approval, promotes it in Salesforce and publishes a GitHub release under `release/<version>`. |

**Review access before enabling PRs.** The feature example trusts repository writers to run project code with validation credentials. It grants write access to repository contents, PR comments and commit statuses. See [PR approval options, automatic fixes and required checks](docs/validation.md#install-the-feature-workflow) before enabling it. The release examples grant content write access only to the publication jobs.

## Choose what runs

Use the feature caller’s `with` block to set PR policy. Set automatic fixes and [choose the model](docs/validation.md#choose-a-model) in `nimba.yml`. All four switches default to `false`. The [example caller](examples/nimba-feature.yml) opts into writer access and selects package testing by event.

| Setting | Location | Effect when enabled |
| --- | --- | --- |
| `writer-prs` | Feature caller | Allow trusted writers to run same-repository validation. Required for automatic commits. |
| `test-package` | Feature caller | Include package build, installation and tests in the final result. |
| `capture-failure` | Feature caller | Save diagnostics after source failure. Disables automatic fixes for that run. |
| `fix` | `nimba.yml` | Allow automatic fixes on eligible Apex changes. The bot’s follow-up run always has fixes disabled. |

## Validate and release

1. Run **Nimba · Feature validation** on the default branch. Clear **Also build and test an unlocked feature package** for a source-only trial. Then open a PR and check **Nimba / Validated revision** on its latest commit.
2. After merging, open the successful **Nimba · Beta validation** run. Save the **Beta run ID** and **Version ID** (`04t`) from the summary. Use both from the same run.
3. To repeat the scratch test without promoting, run **Nimba · Beta revalidation** with those IDs. You can skip this step because promotion repeats the test.
4. Run **Nimba · Stable validation and promotion** with both IDs on the default branch. Check the version and review the stable validation result before approving promotion.

Revalidation and promotion require the default branch to match the tested commit. Build another beta if that branch has advanced or the tested beta artifact has expired. If a runner stops before cleanup, check the Dev Hub for abandoned scratch orgs.

## Reference

Use `prepare` to check the event and target, install the tools, sign in to the Dev Hub and check out the selected commit. For custom setup, you can call `setup` and `auth` separately. Each action documents its inputs in `action.yml`.

The `run` action accepts either a flow or a task. Pass overrides as a JSON object in `options`. For package flows, `outputs` maps each requested output to a step field, for example `{"version-id":"1.subscriber_package_version_id"}`. The action validates requested outputs before publishing them. Task data and raw CLI logs stay out of GitHub summaries.

See [legacy recovery workflows](examples/legacy-recovery.md) for installations that still use separate diagnosis or repair jobs.

## Tests

Run `npm test` for the action tests. Run `python3 tests/workflows.py` with PyYAML, Bash and jq to exercise the workflow checks without Salesforce credentials.

After `setup` installs the private CLI, run `node tests/daemon.mjs 0.1.0-beta.21` from this checkout. The test runs a task, a failing flow and a successful flow in a temporary project. It checks that restarting the daemon preserves the previous results without repeating the runs. It needs no Salesforce login.
