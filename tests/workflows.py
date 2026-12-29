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


refs = set()
for workflow in ("feature", "beta", "install", "promote", "run"):
    names = set()
    for key, job in jobs(workflow).items():
        name = job.get("name", "").strip()
        assert name and name.lower() != key and name not in names, (workflow, key)
        names.add(name)
        if "uses" in job:
            secrets = job["secrets"]
            assert secrets["NIMBA_RUNTIME_TOKEN"] == "${{ secrets.NIMBA_RUNTIME_TOKEN }}"
            if job["uses"].endswith("/run.yml"):
                expected = "BETA_AUTH_URL" if job["with"]["operation"] == "beta" else "VALIDATION_AUTH_URL"
                assert secrets["DEV_HUB_AUTH_URL"] == "${{ secrets." + expected + " }}"
            else:
                assert secrets["VALIDATION_AUTH_URL"] == "${{ secrets.VALIDATION_AUTH_URL }}"
        for step in job.get("steps", []):
            action = step.get("uses", "")
            if action.startswith("Nimba-Solutions/nimba-actions/"):
                refs.add(action.split("@")[1])
assert len(refs) == 1 and next(iter(refs)).startswith("v"), refs

for label in ("Build unlocked beta", "Build feature package", "Deploy source and run Apex tests",
              "Install package and run Apex tests"):
    assert label in jobs("run")["run"]["name"], label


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


assert steps("promote", "promote")[3]["with"]["auth-url"] == "${{ secrets.DEV_HUB_AUTH_URL }}"
source = steps("run", "run")[0]["run"]
deps = json.dumps([dict(version_id="04t" + "0" * 12)])
version = "04t" + "1" * 12
for trusted, operation, ok in [
    ("true", "source", True), ("false", "source", False), ("true", "feature-build", True),
    ("true", "test", True), ("true", "beta", True), ("true", "other", False),
]:
    check(source, ok, OP=operation, TRUSTED=trusted, REVIEWED_PR="false",
          HUB="00D" + "0" * 12, VERSION_ID=version, DEPS=deps)

for approval, commit, ok in [("APPROVED", "a", True), ("APPROVED", "b", False), ("CHANGES_REQUESTED", "a", False)]:
    review = dict(id=22, user=dict(login="B"), commit_id=commit, author_association="MEMBER", state=approval)
    check('gh() { echo "$REVIEWS"; }\n' + source, ok, OP="source", TRUSTED="false", REVIEWED_PR="true",
          AUTHOR="X", HEAD_SHA="a", PR="10", REVIEWS=json.dumps([[review]]))

gate = steps("install", "verify")[-1]["run"].replace("record/beta.json", '<<< "$RECORD"')
for value, sha, ok in [(version, "a", True), ("04t" + "2" * 12, "a", False), (version, "b", False)]:
    record = dict(repository="owner/app", sha=sha * 40, run="15", version=value, package="0Ho" + "0" * 12, dependencies=[])
    check(gate, ok, RUN_ID="15", VERSION=version, RECORD=json.dumps(record))

promote = steps("promote", "promote")[0]["run"]
for package, ok in [("0Ho" + "0" * 12, True), ("0Ho" + "1" * 12, False), ("", False)]:
    check(promote, ok, VERSION=version, APPROVED="0Ho" + "0" * 12, PACKAGE=package, HUB="00D" + "0" * 12)
