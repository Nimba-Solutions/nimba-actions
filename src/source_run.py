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


def check_run(get=request, env=os.environ):
    event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_bytes())
    repo = event["repository"]
    name, default = repo["full_name"], repo["default_branch"]
    require(env["GITHUB_EVENT_NAME"] == "workflow_run" and event["action"] == "completed")
    require(name == env["GITHUB_REPOSITORY"] and env["GITHUB_REF"] == "refs/heads/" + default)
    require(env["GITHUB_WORKFLOW_REF"] == f"{name}/.github/workflows/nimba-recover.yml@refs/heads/{default}")
    require(env["GITHUB_RUN_ATTEMPT"] == "1" and env["MODE"] in ("analyze", "repair"))
    source = event["workflow_run"]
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
    require(feature["path"] in [FEATURE + tag for tag in ("v0.2.0", "v0.3.0", "v0.4.0", "v0.4.1", "v0.4.2", "v0.5.0", "v0.6.0")])
    original, = source["pull_requests"]
    # GitHub can stop listing the old head on the source run after our commit.
    if env.get("NIMBA_REPAIR_FEEDBACK"):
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
    previous = env.get("NIMBA_REPAIR_FEEDBACK")
    if previous:
        prior = json.loads(previous)
        require(prior["revision"] == dict(head=head, base=base, tested=tested))
        require(prior["run"]["id"] == env["GITHUB_RUN_ID"] and prior["run"]["attempt"] == 1)
        require(env["NIMBA_REPAIR_ROUND"] in ("2", "3"))
        ancestor = head
        current = int(env["NIMBA_REPAIR_ROUND"])
        limits = set(range(current, 4))
        for index in reversed(range(1, current)):
            commit = get("git/commits/" + ancestor)
            trailer = commit["message"].rstrip("\n").split("\n")[-1]
            if trailer != f"Nimba-Recovery: {number(int(env['GITHUB_RUN_ID']))}/{index}":
                limits = {limit for limit in limits if trailer == repair_marker(env, index, limit)}
                require(limits)
            parent, = commit["parents"]
            ancestor = sha(parent["sha"])
        require(ancestor == run["head_sha"])
    else:
        require(head == run["head_sha"] and env.get("NIMBA_REPAIR_ROUND", "1") == "1")
    require([p["sha"] for p in get(f"git/commits/{tested}")["parents"]] == [base, head])
    check_writers(get, [run["actor"]["login"], run["triggering_actor"]["login"], pr["user"]["login"],
                        env["GITHUB_ACTOR"], env["GITHUB_TRIGGERING_ACTOR"]])
    jobs = get(f"actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100")
    require(jobs["total_count"] == len(jobs["jobs"]))
    job, = [job for job in jobs["jobs"] if job["name"].endswith(" / Validate Salesforce source")]
    require(job["conclusion"] == "failure" and job["run_id"] == run_id and job["head_sha"] == run["head_sha"])
    require(any(s["name"] == "Save source validation failure" and s["conclusion"] == "success" for s in job["steps"]))
    if previous:
        run_id, attempt = env["GITHUB_RUN_ID"], 1
    return {"run": dict(repository=name, id=str(run_id), attempt=attempt, job="source"),
            "revision": dict(base=base, head=head, tested=tested)}


def repair_marker(env, index, limit):
    require(1 <= index <= limit <= 3)
    return f"nimba-recovery: {number(int(env['GITHUB_RUN_ID']))} (attempt {index}/{limit})"


def unpack(data):
    def unique(pairs):
        parsed = dict(pairs)
        require(len(parsed) == len(pairs))
        return parsed

    require(len(data) <= MAX_ZIP)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entry, = archive.infolist()
        require(entry.orig_filename == "failure.json" and entry.file_size <= MAX_JSON)
        require(entry.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED))
        require(stat.S_IFMT(entry.external_attr >> 16) in (0, stat.S_IFREG))
        with archive.open(entry) as stream:
            body = stream.read(MAX_JSON + 1)
        require(len(body) == entry.file_size)
        return json.loads(body.decode("utf8"), object_pairs_hook=unique)


def download(identity, get=request):
    run = identity["run"]
    name = f"nimba-failure-{run['id']}-{run['attempt']}-source"
    listing = get(f"actions/runs/{run['id']}/artifacts?name={name}")
    artifact, = listing["artifacts"]
    require(listing["total_count"] == 1 and artifact["name"] == name and artifact["expired"] is False)
    require(artifact["workflow_run"]["id"] == int(run["id"]) and artifact["size_in_bytes"] <= MAX_ZIP)
    require(artifact["workflow_run"]["head_sha"] == identity["revision"]["head"])
    data = get(f"actions/artifacts/{number(artifact['id'])}/zip", artifact=True)
    require(artifact["digest"] == "sha256:" + hashlib.sha256(data).hexdigest())
    report = unpack(data)
    require(all(report[key] == value for key, value in identity.items()))
    require(report["version"] == 1 and report["flow"] == "ci_validate_source")
    if report["outcome"] == "incomplete" or not report["evidence"]:
        raise IncompleteReport()
    require(report["outcome"] == "failed")
    require(0 < len(report["evidence"]) <= 32)
    return report
