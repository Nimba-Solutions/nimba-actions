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
assert prepare[-1]["with"]["ref"] == "${{ env.NIMBA_TESTED_SHA || github.sha }}"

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
assert refs == {"v0.3.0", "v0.8.0"}, refs
for key in ("source", "build", "install"):
    setup = steps("feature", key)[0]
    assert setup["uses"] == prefix + "prepare@v0.8.0"
    assert "repair-sha" not in setup["with"]


def check_job(workflow, key, operation, flow, org, environment):
    job = jobs(workflow)[key]
    assert job["environment"] == {"name": environment, "deployment": False}
    items = job["steps"]
    setup, = [s for s in items if s.get("uses", "").startswith(prefix + "prepare@")]
    action, = [s for s in items if s.get("uses", "").startswith(prefix + "run@")]
    assert setup["with"]["operation"] == operation
    assert setup["with"]["runtime-token"] == "${{ secrets.NIMBA_RUNTIME_TOKEN }}"
    assert (action["with"]["flow"], action["with"]["org"]) == (flow, org)
    if operation == "source":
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
    assert ("VALIDATION_AUTH_URL" in auth) == (environment == "nimba-validation")


check_job("beta", "build", "beta", "ci_build_unlocked", "devhub", "nimba-beta")
check_job("feature", "build", "feature-build", "ci_build_unlocked_feature", "devhub", "nimba-validation")
check_job("feature", "source", "source", "ci_validate_source", "feature", "nimba-validation")
for workflow in ("feature", "beta", "install"):
    check_job(workflow, "install", "test", "ci_test_package", "release", "nimba-validation")
    assert jobs(workflow)["install"]["needs"] == ("verify" if workflow == "install" else "build")
check_job("promote", "promote", "promote", "ci_promote_unlocked", "devhub", "nimba-promotion")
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


feature_result = steps("feature-result", "publish")[0]["run"]
mock_api = """
gh() {
    case "$1 $2" in
      "api -X") echo "status $RESULT" ;;
      "workflow run") echo retry ;;
      *) echo "$TRAILER" ;;
    esac
}
"""
dispatch = dict(GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_ACTOR="github-actions[bot]",
                GITHUB_TRIGGERING_ACTOR="github-actions[bot]", HEAD_SHA="a"*40, REPAIR="a"*40,
                DEFAULT_BRANCH="main", GITHUB_SERVER_URL="https://github.com")
for result, attempt, expected in [("failure", "3/9", "status failure\nretry"),
                                  ("failure", "9/9", "status failure"), ("success", "1/9", "status success")]:
    out = check(mock_api + feature_result, **dispatch, RESULT=result, TRAILER=f"nimba-recovery: 123 (attempt {attempt})")
    assert out.strip() == expected, out
check(mock_api + feature_result, False, **dict(dispatch, REPAIR="b"*40), RESULT="success")
check(mock_api + feature_result, False, **dict(dispatch, GITHUB_ACTOR="user"), RESULT="success")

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
report = check(record_steps[-1]["run"].replace(' >> "$GITHUB_STEP_SUMMARY"', ""), **record_env)
assert "p0=" + version in report and "<code>15</code>" in report and "7.13.3.42" in report

gate = steps("install", "verify")[-1]["run"].replace("record/beta.json", '<<< "$RECORD"')
check(gate, RUN_ID="15", VERSION=version, RECORD=tested)
check(gate, False, RUN_ID="16", VERSION=version, RECORD=tested)
for value, sha, ok in [(version, "a", True), ("04t" + "2" * 12, "a", False), (version, "b", False)]:
    record = dict(repository="owner/app", sha=sha * 40, run="15", version=value, package="0Ho" + "0" * 12, dependencies=[])
    check(gate, ok, RUN_ID="15", VERSION=version, RECORD=json.dumps(record))

promote = steps("promote", "promote")[0]["run"]
for package, ok in [("0Ho" + "0" * 12, True), ("0Ho" + "1" * 12, False), ("", False)]:
    check(promote, ok, VERSION=version, APPROVED="0Ho" + "0" * 12, PACKAGE=package, HUB="00D" + "0" * 12)
