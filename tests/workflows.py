"""Run the workflow guards with synthetic GitHub contexts and no credentials."""

import json
import os
import shutil
import subprocess
from pathlib import Path

import yaml


def jobs(workflow):
    path = Path(__file__).resolve().parents[1] / ".github/workflows" / (workflow + ".yml")
    return yaml.safe_load(path.read_text())["jobs"]


def steps(workflow, job):
    return jobs(workflow)[job]["steps"]


root = Path(__file__).resolve().parents[1]
prefix = "Nimba-Solutions/nimba-actions/"
run_action = yaml.safe_load((root / "run/action.yml").read_text())
assert run_action["runs"] == {"using": "node24", "main": "index.mjs"}
assert not run_action["inputs"]["fix"].get("default")
assert {"heal", "heal-mode"}.isdisjoint(run_action["inputs"])
assert all("value" not in item for item in run_action["outputs"].values())
prepare = yaml.safe_load((root / "prepare/action.yml").read_text())["runs"]["steps"]
refs = set()


def check_action(step):
    action = step.get("uses", "")
    if not action.startswith(prefix):
        return
    path, ref = action[len(prefix):].split("@")
    refs.add(ref)
    spec = yaml.safe_load((root / path / "action.yml").read_text())["inputs"]
    supplied = step.get("with", {})
    assert set(supplied) <= set(spec), action
    assert all(key in supplied for key, value in spec.items() if value.get("required")), action


for step in prepare:
    check_action(step)
    assert step["name"]
assert prepare[-1]["with"]["persist-credentials"] is False
assert prepare[-1]["with"]["ref"] == "${{ github.sha }}"

for workflow in ("feature", "beta", "install", "promote"):
    names = set()
    for key, job in jobs(workflow).items():
        name = job.get("name", "").strip()
        assert name and name.lower() != key and name not in names, (workflow, key)
        names.add(name)
        if "uses" in job:
            assert (workflow, key) == ("promote", "test")
            assert job["uses"] == "./.github/workflows/install.yml"
            assert job["secrets"] == {k: "${{ secrets." + k + " }}" for k in
                                      ("NIMBA_RUNTIME_TOKEN", "VALIDATION_AUTH_URL")}
        for step in job.get("steps", []):
            assert step["name"], (workflow, key)
            check_action(step)
for workflow in ("feature", "beta", "install", "promote"):
    caller = yaml.safe_load((root / "examples" / f"nimba-{workflow}.yml").read_text(encoding="utf8"))
    target = yaml.safe_load((root / ".github/workflows" / f"{workflow}.yml").read_text(encoding="utf8"))
    assert caller["name"] == target["name"]
    invocation = caller["jobs"][workflow]
    version = "v0.20.1"
    assert invocation["uses"] == prefix + f".github/workflows/{workflow}.yml@{version}"
    inputs = target[True]["workflow_call"].get("inputs", {})
    supplied = invocation.get("with", {})
    assert set(supplied) <= set(inputs)
    assert all(key in supplied for key, spec in inputs.items() if spec.get("required"))
    for key, job in target["jobs"].items():
        for permission, level in job.get("permissions", target["permissions"]).items():
            assert caller["permissions"].get(permission) in (level, "write"), (workflow, key, permission)
    for step in caller["jobs"].get("publish", {}).get("steps", []):
        check_action(step)
assert refs == {"v0.20.1"}, refs
for key in ("source", "build", "install"):
    setup = steps("feature", key)[0]
    assert setup["uses"] == prefix + "prepare@v0.20.1"
    assert "repair-sha" not in setup["with"]


def check_job(workflow, key, operation, flow, org, environment):
    job = jobs(workflow)[key]
    assert job["environment"] == {"name": environment}
    items = job["steps"]
    if workflow in ("beta", "install", "promote"):
        result_step = items.pop()
        assert result_step["uses"] == prefix + "release-result@v0.20.1"
        assert result_step["if"] == ("failure() || cancelled()" if workflow == "beta" else "always()")
        assert result_step["with"]["result"] == "${{ job.status }}"
        assert result_step["with"]["stage"] == {
            "beta": "beta", "promote": "promotion",
            "install": "${{ inputs.before-promotion && 'stable' || 'beta' }}"
        }[workflow]
    setup, = [s for s in items if s.get("uses", "").startswith(prefix + "prepare@")]
    action, = [s for s in items if s.get("uses", "").startswith(prefix + "run@")]
    assert setup["with"]["operation"] == operation
    assert setup["with"]["runtime-token"] == "${{ secrets.NIMBA_RUNTIME_TOKEN }}"
    assert (action["with"]["flow"], action["with"]["org"]) == (flow, org)
    if operation == "source":
        assert action["uses"] == prefix + "run@v0.20.1"
        assert "inputs.fix-model" in action["env"]["NIMBA_AI_MODEL"]
        assert "inputs.fix-provider" in action["env"]["NIMBA_AI_PROVIDER"]
        assert "secrets.NIMBA_AI_KEY" in action["env"]["NIMBA_AI_KEY"]
        assert action["env"]["NIMBA_FIX_CHECKPOINT_KEY"] == action["env"]["NIMBA_AI_KEY"].replace("NIMBA_AI_KEY", "NIMBA_FIX_CHECKPOINT_KEY")
        assert action["env"]["NIMBA_FIX_RUNTIME"] == "${{ vars.NIMBA_SHA256 }}"
        assert action["with"]["fix-commit-instructions"] == "${{ inputs.fix-commit-instructions }}"
        assert "github.token" in action["with"]["fix-token"]
        assert "github.event.sender.type == 'User'" in action["with"]["inline-pr"]
        status = items.pop()
        assert status["uses"] == prefix + "validation@v0.20.1"
        assert status["if"].startswith("always() && github.event_name == 'pull_request'")
        assert "github.event.pull_request.head.repo.full_name == github.repository" in status["if"]
        assert job["permissions"]["statuses"] == job["permissions"]["pull-requests"] == "write"
        assert "steps.execute.outputs.fixed-sha != ''" in status["if"]
        assert status["env"]["FIXED_SHA"] == job["outputs"]["fixed-sha"]
        for key in ("fixed-sha", "publication-failed", "apex-passed"):
            assert key in run_action["outputs"]
            assert job["outputs"][key] == "${{ steps.execute.outputs." + key + " }}"
        report = jobs("feature")["report"]
        assert report["needs"] == ["source", "build", "install"]
        assert "always()" in report["if"] and "needs.source.outputs.fixed-sha == ''" in report["if"]
        assert "github.event.pull_request.head.repo.full_name == github.repository" in report["if"]
        assert report["permissions"] == {"contents": "read", "statuses": "write", "pull-requests": "write"}
        publish, = report["steps"]
        assert publish["uses"] == status["uses"]
        env = publish["env"]
        for key, dep in (("RESULT", "source"), ("BUILD", "build"), ("INSTALL", "install")):
            assert env[key] == "${{ needs." + dep + ".result }}"
        assert env["APEX_PASSED"] == "${{ needs.source.outputs.apex-passed }}"
        assert env["TEST_PACKAGE"] == "${{ inputs.test-package }}"
        for step in items[:-1]:
            key = step["id"]
            assert job["outputs"][key] == "${{ steps." + key + ".outcome }}"
            assert env[key.upper()] == "${{ needs.source.outputs." + key + " }}"
        final = items.pop()
        assert final["if"] == "failure() && inputs.capture-failure"
        assert final["uses"].startswith(prefix + "failure@")
        assert final["with"] == {step["id"]: "${{ steps." + step["id"] + ".outcome }}" for step in items}
        assert action["with"]["capture-failure"] == "${{ inputs.capture-failure }}"
        config = yaml.safe_load((root / ".github/workflows/feature.yml").read_text())
        assert config[True]["workflow_call"]["inputs"]["capture-failure"]["default"] is False
        report, upload = yaml.safe_load((root / "failure/action.yml").read_text())["runs"]["steps"]
        assert report["if"] == "always()" and "secrets" not in str(report)
        assert upload["with"]["path"] == "${{ steps.report.outputs.path }}"
        assert upload["with"]["retention-days"] == 7
        assert upload["with"]["name"] == "nimba-failure-${{ github.run_id }}-${{ github.run_attempt }}-source"
    else:
        assert "capture-failure" not in action["with"]
    assert all("if" not in s for s in items[:-1])
    if org == "devhub":
        assert items[-1] == action and "if" not in action
        assert len(items) == (3 if operation == "promote" else 2)
        assert action["with"]["package-hub-id"] == setup["with"]["hub-id"] == "${{ vars.NIMBA_HUB_ID }}"
        assert all("org delete" not in s.get("run", "") for s in items)
    else:
        assert len(items) == 4 and items[0] == setup and items[2] == action
        assert items[1]["id"] == "scratch" and items[1]["run"].endswith("org create " + org)
        assert items[-1]["if"] == "always() && steps.scratch.outcome != 'skipped'"
        assert items[-1]["run"].endswith("org delete " + org)
        if operation == "test":
            assert setup["with"]["version-id"] in action["with"]["options"].replace("toJSON(", "").replace(")", "")
            assert setup["with"]["dependencies"] in action["with"]["options"]
    auth = setup["with"]["auth-url"]
    assert "DEV_HUB_AUTH_URL" in auth
    assert ("BETA_AUTH_URL" in auth) == (operation == "beta")
    assert ("VALIDATION_AUTH_URL" in auth) == (operation in ("test", "source", "feature-build"))


check_job("beta", "build", "beta", "ci_build_unlocked", "devhub", "Beta Validation")
check_job("feature", "build", "feature-build", "ci_build_unlocked_feature", "devhub", "Feature Validation")
check_job("feature", "source", "source", "ci_validate_source", "feature", "Feature Validation")
for workflow in ("feature", "beta", "install"):
    check_job(workflow, "install", "test", "ci_test_package", "release",
              "Feature Validation" if workflow == "feature" else "Beta Validation")
    assert jobs(workflow)["install"]["needs"] == ("verify" if workflow == "install" else "build")
check_job("promote", "promote", "promote", "ci_promote_unlocked", "devhub", "Promotion Validation")
assert jobs("beta")["record"]["needs"] == ["build", "install"]
assert jobs("promote")["promote"]["needs"] == "test"
assert jobs("feature")["build"]["if"] == "inputs.test-package"


def check(code, ok=True, **env):
    result = subprocess.run(
        [shutil.which("bash"), "-e", "-o", "pipefail", "-c", code],
        env={
            "PATH": os.environ["PATH"],
            "SystemRoot": os.environ.get("SystemRoot", ""),
            "GITHUB_REPOSITORY": "owner/app",
            "GITHUB_SHA": "a" * 40,
            "GITHUB_RUN_ID": "15",
            "GITHUB_STEP_SUMMARY": "/dev/null",
            "GITHUB_OUTPUT": "/dev/null",
            **env,
        },
        capture_output=True, text=True,
    )
    assert (result.returncode == 0) == ok, (code, result.stdout, result.stderr)
    return result.stdout


assert not (root / ".github/workflows/feature-result.yml").exists()
source = prepare[0]["run"]
deps = json.dumps([dict(version_id="04t" + "0" * 12)])
version = "04t" + "1" * 12
for trusted, operation, ok in [
    ("true", "source", True), ("false", "source", False), ("true", "feature-build", True),
    ("true", "test", True), ("true", "beta", True), ("true", "promote", True), ("true", "other", False),
]:
    check(source, ok, OP=operation, TRUSTED=trusted, REVIEWED_PR="false",
          HUB="00D" + "0" * 12, VERSION_ID=version, DEPS=deps)

for operation in ("beta", "promote"):
    check(source, False, OP=operation, TRUSTED="false", REVIEWED_PR="true", HUB="00D" + "0" * 12)
    check(source, False, OP=operation, TRUSTED="true", HUB="invalid")
check(source, False, OP="test", TRUSTED="true", VERSION_ID=version, DEPS='[{"version_id":"invalid"}]')

writer = 'gh() { echo "$ACCESS"; }\n' + source
for op, access, ok in [("source", "admin", True), ("feature-build", "write", True),
                       ("test", "write", True), ("source", "read", False),
                       ("beta", "admin", False), ("promote", "admin", False)]:
    check(writer, ok, OP=op, ACCESS=json.dumps(dict(permission=access)), AUTHOR="A", ACTOR="B",
          TRUSTED="false", REVIEWED_PR="false", WRITER_PR="true", HUB="00D" + "0" * 12,
          VERSION_ID=version, DEPS=deps)
check(writer, False, OP="source", TRUSTED="false", REVIEWED_PR="false", WRITER_PR="false")

app_guard = writer.replace('/usr/bin/python3 -B "$GITHUB_ACTION_PATH/../src/verify_repair.py"', 'test "$SIGNED" = true')
for actor, sync, signed, access, ok in [
    ("example[bot]", "true", "true", "write", True),
    ("example[bot]", "true", "true", "read", False),
    ("other[bot]", "true", "true", "write", False),
    ("example[bot]", "false", "true", "write", False),
    ("example[bot]", "true", "false", "write", False),
]:
    check(app_guard, ok, OP="source", TRUSTED="false", WRITER_PR="true", AUTHOR="A", ACTOR=actor,
          APP_SYNC=sync, SIGNED=signed, NIMBA_REPAIR_BOT="example[bot]", ACCESS=json.dumps(dict(permission=access)))

publish = yaml.safe_load((root / "publish/action.yml").read_text())["runs"]["steps"][0]["run"]
publish_env = dict(DEFAULT_BRANCH="main", GITHUB_SERVER_URL="https://github.com", VERSION=version,
                   NUMBER="7.13.3.42", GITHUB_ACTION_PATH=(root / "publish").as_posix())
fake_gh = """
gh() {
  case "$1 $2" in
    "release view") return 1 ;;
    "release create")
      body=$(cat)
      [[ "$3" == "$CHANNEL/$NUMBER" && "$*" == *"--target $GITHUB_SHA"* ]] || return 1
      if [[ "$CHANNEL" == beta ]]; then
        [[ "$*" == *--prerelease* && "$body" != *login.salesforce.com* && "$body" == *generated* ]] || return 1
      else
        [[ "$*" != *--prerelease* && "$body" == *login.salesforce.com* && "$body" == *first*second* ]] || return 1
      fi
      echo "https://github.com/owner/app/releases/tag/$3" ;;
    "api --paginate") echo '[[{"tag_name":"beta/7.13.3.42","body":"second"}],[{"tag_name":"beta/7.12.3.42","body":"first"}]]' ;;
    "api -X") [[ "$*" == *previous_tag_name=beta/7.12.3.42* ]] || return 1; echo generated ;;
    "api "*) echo "$GITHUB_SHA" ;;
    *) return 1 ;;
  esac
}
"""
for channel, event, branch, ok in [("beta", "push", "main", True), ("release", "workflow_dispatch", "main", True),
                                   ("release", "push", "main", False), ("beta", "pull_request", "main", False),
                                   ("beta", "push", "feature", False)]:
    check(fake_gh + publish, ok, **publish_env, CHANNEL=channel, GITHUB_EVENT_NAME=event,
          GITHUB_REF="refs/heads/" + branch)

for approval, commit, ok in [("APPROVED", "a", True), ("APPROVED", "b", False), ("CHANGES_REQUESTED", "a", False)]:
    review = dict(id=22, user=dict(login="B"), commit_id=commit, author_association="MEMBER", state=approval)
    check('gh() { echo "$REVIEWS"; }\n' + source, ok, OP="source", TRUSTED="false", REVIEWED_PR="true",
          AUTHOR="X", HEAD_SHA="a", PR="10", REVIEWS=json.dumps([[review]]))

record_steps = steps("beta", "record")
package_id = "0Ho" + "0" * 12
record_env = dict(VERSION=version, PACKAGE=package_id, DEPS=deps, NUMBER="7.13.3.42")
save = record_steps[0]["run"].replace(" > beta.json", "")
tested = check(save, **record_env)
assert json.loads(tested)["dependencies"] == json.loads(deps)
check(save, False, **{**record_env, "NUMBER": "invalid"})
assert record_steps[-1]["if"] == "failure() || cancelled()"
assert jobs("promote")["test"]["with"]["before-promotion"] is True
assert jobs("promote")["test"]["name"] == "Stable validation"
assert steps("install", "verify")[-1]["if"] == "failure() || cancelled()"
release = yaml.safe_load((root / "release-result/action.yml").read_text())["runs"]["steps"][0]["run"]
for stage, label in (("beta", "Beta validation"), ("stable", "Stable validation"), ("promotion", "Stable promotion")):
    for status, outcome in (("success", "completed" if stage == "promotion" else "passed"),
                            ("failure", "failed"), ("cancelled", "cancelled"), ("skipped", "incomplete")):
        summary = check(release.replace(' >> "$GITHUB_STEP_SUMMARY"', ''), STAGE=stage, RESULT=status)
        assert "Nimba · " + label + " " + outcome in summary
check(release, False, STAGE="unknown", RESULT="success")
report = check(record_steps[-2]["run"].replace(' >> "$GITHUB_STEP_SUMMARY"', ""), **record_env)
assert "Nimba · Beta validation passed" in report and "p0=" + version in report and "<code>15</code>" in report and "7.13.3.42" in report

gate = steps("install", "verify")[-2]["run"].replace("record/beta.json", '<<< "$RECORD"')
check(gate, RUN_ID="15", VERSION=version, RECORD=tested)
check(gate, False, RUN_ID="16", VERSION=version, RECORD=tested)
for value, sha, ok in [(version, "a", True), ("04t" + "2" * 12, "a", False), (version, "b", False)]:
    record = dict(repository="owner/app", sha=sha * 40, run="15", version=value, package="0Ho" + "0" * 12, dependencies=[])
    check(gate, ok, RUN_ID="15", VERSION=version, RECORD=json.dumps(record))

promote = steps("promote", "promote")[0]["run"]
for package, ok in [("0Ho" + "0" * 12, True), ("0Ho" + "1" * 12, False), ("", False)]:
    check(promote, ok, VERSION=version, APPROVED="0Ho" + "0" * 12, PACKAGE=package, HUB="00D" + "0" * 12)
