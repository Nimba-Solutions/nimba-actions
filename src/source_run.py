"""Bind a source failure to the current PR and the exact GitHub Actions attempt."""

import hashlib
import io
import json
import os
import re
import stat
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

CALLER = ".github/workflows/nimba-feature.yml"
FEATURE = "Nimba-Solutions/nimba-actions/.github/workflows/feature.yml@"
MAX_JSON = 65536
MAX_ZIP = MAX_JSON * 2


class IncompleteReport(ValueError):
    pass


def require(condition):
    if not condition:
        raise ValueError("Source validation failed.")


def number(value):
    require(type(value) is int and value > 0)
    return value


def sha(value):
    require(re.fullmatch("[a-f0-9]{40}", value))
    return value


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def request(path, artifact=False):
    url = "https://api.github.com/repos/" + os.environ["GITHUB_REPOSITORY"] + "/" + path
    headers = {"Authorization": "Bearer " + os.environ["GH_TOKEN"], "Accept": "application/vnd.github+json"}
    client = urllib.request.build_opener(NoRedirect)
    try:
        response = client.open(urllib.request.Request(url, headers=headers), timeout=20)
    except urllib.error.HTTPError as error:
        if not artifact or error.code != 302:
            raise
        target = error.headers["Location"]
        require(urllib.parse.urlsplit(target).scheme == "https")
        response = client.open(target, timeout=20)
    limit = MAX_ZIP if artifact else 8 * 1024 * 1024
    with response:
        data = response.read(limit + 1)
        require(len(data) <= limit)
        return data if artifact else json.loads(data)


def check_writers(get, people):
    for login in set(people):
        require(re.fullmatch(r"[A-Za-z0-9_-]{1,100}", login))
        access = get(f"collaborators/{login}/permission")
        require(access["user"]["login"] == login and access["user"]["type"] == "User")
        require(access["permission"] in ("admin", "write"))


def signed_attempt(get, head, run_id):
    record = get("commits/" + sha(head))
    require(record["author"]["login"] == "github-actions[bot]" and record["commit"]["verification"]["verified"])
    trailer = record["commit"]["message"].splitlines()[-1]
    match = re.fullmatch(r"nimba-recovery: ([1-9]\d*) \(attempt ([1-9]\d*)/([1-9]\d*)\)", trailer)
    require(match and match[1] == str(run_id))
    index, limit = int(match[2]), int(match[3])
    require(index <= limit)
    return index, limit


def dispatch_pr(event, env):
    require(env["GITHUB_EVENT_NAME"] == "workflow_dispatch")
    require(env["GITHUB_ACTOR"] == env["GITHUB_TRIGGERING_ACTOR"] == "github-actions[bot]")
    return number(int(event["inputs"]["pr"]))


def recovery_source(get=request, env=os.environ):
    event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_bytes())
    if env["GITHUB_EVENT_NAME"] == "workflow_run":
        require(event["action"] == "completed")
        return event["workflow_run"], None, 1
    pr = dispatch_pr(event, env)
    require(env.get("NIMBA_COMMIT_REPAIR") == "true" and env["MODE"] == "repair")
    previous = number(int(event["inputs"]["previous"]))
    run = get(f"actions/runs/{previous}")
    require(run["id"] == previous and run["repository"]["id"] == event["repository"]["id"])
    require(run["path"] == ".github/workflows/nimba-recover.yml" and run["run_attempt"] == 1)
    require(run["event"] in ("workflow_run", "workflow_dispatch") and run["conclusion"] in (None, "success"))
    require(run["head_sha"] == env["GITHUB_SHA"] and run["head_branch"] == event["repository"]["default_branch"])
    require(any(w["path"] == "Nimba-Solutions/nimba-actions/.github/workflows/heal.yml@v0.7.1"
                for w in run["referenced_workflows"]))
    data = artifact_json(previous, "nimba-retry", env["GITHUB_SHA"], get, MAX_JSON + 1024)
    report = data["report"]
    require(report["run"] == dict(id=str(previous), repository=env["GITHUB_REPOSITORY"], attempt=1, job="source"))
    require(report["version"] == 1 and report["flow"] == "ci_validate_source" and report["outcome"] == "failed")
    index, limit = signed_attempt(get, report["revision"]["head"], previous)
    require(index < limit)
    source_id, attempt, original_pr = map(int, data["source"].split("/"))
    require(original_pr == pr)
    source = get(f"actions/runs/{number(source_id)}")
    require(source["id"] == source_id and source["run_attempt"] == number(attempt))
    linked = dict(number=pr, base=dict(sha=env["GITHUB_SHA"]), head=dict(sha=source["head_sha"]))
    return dict(source, pull_requests=[linked]), report, index + 1


def check_run(get=request, env=os.environ, context=None):
    event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_bytes())
    repo = event["repository"]
    name, default = repo["full_name"], repo["default_branch"]
    source, previous, _ = context or recovery_source(get, env)
    require(name == env["GITHUB_REPOSITORY"] and env["GITHUB_REF"] == "refs/heads/" + default)
    require(env["GITHUB_WORKFLOW_REF"] == f"{name}/.github/workflows/nimba-recover.yml@refs/heads/{default}")
    require(env["GITHUB_RUN_ATTEMPT"] == "1" and env["MODE"] in ("analyze", "repair"))
    run_id, attempt = number(source["id"]), number(source["run_attempt"])
    run = get(f"actions/runs/{run_id}")
    for key in ("id", "run_attempt", "workflow_id", "head_sha", "head_branch", "path", "event", "status", "conclusion"):
        require(source[key] == run[key])
    require(run["path"] == CALLER and run["event"] == "pull_request")
    require(run["status"] == "completed" and run["conclusion"] == "failure")
    require(run["repository"]["id"] == repo["id"] == run["head_repository"]["id"] == source["head_repository"]["id"])
    require(run["repository"]["full_name"] == run["head_repository"]["full_name"] == name)
    workflow = get("actions/workflows/nimba-feature.yml")
    require(workflow["id"] == run["workflow_id"] and workflow["path"] == CALLER and workflow["state"] == "active")
    feature, = [item for item in run["referenced_workflows"] if item["path"].startswith(FEATURE)]
    require(feature["path"] in [FEATURE + tag for tag in ("v0.2.0", "v0.3.0", "v0.4.0", "v0.4.1", "v0.4.2", "v0.5.0", "v0.6.0", "v0.7.0", "v0.7.1")])
    original, = source["pull_requests"]
    # GitHub can stop listing the old head on the source run after our commit.
    if previous:
        linked = original
    else:
        linked, = run["pull_requests"]
    require(original["number"] == linked["number"])
    pr = get(f"pulls/{number(linked['number'])}")
    require(pr["state"] == "open" and pr["base"]["ref"] == default)
    require(pr["head"]["repo"]["id"] == repo["id"] == pr["base"]["repo"]["id"])
    require(pr["head"]["ref"] == run["head_branch"] and not run["head_branch"].startswith(("nimba-repair/", "nimba/repair/")))
    base, head, tested = (sha(value) for value in (pr["base"]["sha"], pr["head"]["sha"], pr["merge_commit_sha"]))
    require(base == linked["base"]["sha"] == env["GITHUB_SHA"])
    require(original["base"]["sha"] == base and original["head"]["sha"] == linked["head"]["sha"] == run["head_sha"])
    if previous:
        require(previous["revision"] == dict(head=head, base=base, tested=tested))
    else:
        require(head == run["head_sha"])
    require([p["sha"] for p in get(f"git/commits/{tested}")["parents"]] == [base, head])
    writers = [run["actor"]["login"], run["triggering_actor"]["login"], pr["user"]["login"]]
    if not previous:
        writers.extend([env["GITHUB_ACTOR"], env["GITHUB_TRIGGERING_ACTOR"]])
    check_writers(get, writers)
    jobs = get(f"actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100")
    require(jobs["total_count"] == len(jobs["jobs"]))
    job, = [job for job in jobs["jobs"] if job["name"].endswith(" / Validate Salesforce source")]
    require(job["conclusion"] == "failure" and job["run_id"] == run_id and job["head_sha"] == run["head_sha"])
    require(any(s["name"] == "Save source validation failure" and s["conclusion"] == "success" for s in job["steps"]))
    if previous:
        run_id, attempt = previous["run"]["id"], 1
    return {"run": dict(repository=name, id=str(run_id), attempt=attempt, job="source"),
            "revision": dict(base=base, head=head, tested=tested)}


def repair_marker(env, index, limit):
    require(1 <= index <= limit)
    return f"nimba-recovery: {number(int(env['GITHUB_RUN_ID']))} (attempt {index}/{limit})"


def unpack(data, size=MAX_JSON):
    def unique(pairs):
        parsed = dict(pairs)
        require(len(parsed) == len(pairs))
        return parsed

    require(len(data) <= MAX_ZIP)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entry, = archive.infolist()
        require(entry.orig_filename == "failure.json" and entry.file_size <= size)
        require(entry.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED))
        require(stat.S_IFMT(entry.external_attr >> 16) in (0, stat.S_IFREG))
        with archive.open(entry) as stream:
            body = stream.read(size + 1)
        require(len(body) == entry.file_size)
        return json.loads(body.decode("utf8"), object_pairs_hook=unique)


def artifact_json(run_id, name, head, get, size=MAX_JSON):
    listing = get(f"actions/runs/{run_id}/artifacts?name={name}")
    artifact, = listing["artifacts"]
    require(listing["total_count"] == 1 and artifact["name"] == name and artifact["expired"] is False)
    require(artifact["workflow_run"]["id"] == run_id and artifact["size_in_bytes"] <= MAX_ZIP)
    require(artifact["workflow_run"]["head_sha"] == head)
    data = get(f"actions/artifacts/{number(artifact['id'])}/zip", artifact=True)
    require(artifact["digest"] == "sha256:" + hashlib.sha256(data).hexdigest())
    return unpack(data, size)


def download(identity, get=request):
    run = identity["run"]
    name = f"nimba-failure-{run['id']}-{run['attempt']}-source"
    report = artifact_json(int(run["id"]), name, identity["revision"]["head"], get)
    require(all(report[key] == value for key, value in identity.items()))
    require(report["version"] == 1 and report["flow"] == "ci_validate_source")
    if report["outcome"] == "incomplete" or not report["evidence"]:
        raise IncompleteReport()
    require(report["outcome"] == "failed")
    require(0 < len(report["evidence"]) <= 32)
    return report
