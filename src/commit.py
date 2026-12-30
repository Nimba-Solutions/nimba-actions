"""Write a validated patch atomically to its original PR branch."""
import base64
import json
import os
import re
import subprocess
import time
import urllib.parse
import urllib.request
from pathlib import Path

from source_run import CALLER, NoRedirect, check_writers, number, dispatch_pr, signed_attempt, repair_marker, request, require, sha

CLASS = re.compile(r"force-app/main/default/classes/[a-zA-Z][a-zA-Z0-9_]{0,79}\.cls")
MUTATION = """mutation($input:CreateCommitOnBranchInput!) {
 createCommitOnBranch(input:$input) { commit { oid } }
}"""


def check_tree(base, tested, get=request):
    # Only allow existing Apex files to differ from the trusted validation project.
    def files(rev):
        data = get(f"git/trees/{sha(rev)}?recursive=1")
        require(data["truncated"] is False)
        return {row["path"]: (row["mode"], row["sha"]) for row in data["tree"] if row["type"] != "tree"}
    before, after = files(base), files(tested)
    require(before.keys() == after.keys())
    for path in before:
        if before[path] != after[path]:
            require(CLASS.fullmatch(path) and before[path][0] == after[path][0] == "100644")


def changes(directory, report):
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=directory / "source", timeout=30,
                                       env={"PATH": os.environ["PATH"], "GIT_CONFIG_NOSYSTEM": "1",
                                            "GIT_CONFIG_GLOBAL": os.devnull}, stderr=subprocess.DEVNULL)
    head = sha(report["revision"]["head"])
    git("read-tree", head)
    git("apply", "--cached", "--whitespace=nowarn", str(directory / "output.patch"))
    paths = git("diff", "--cached", "--no-renames", "--name-only", "-z", head).decode().split("\0")[:-1]
    require(0 < len(paths) <= 5)
    allowed = {fact.get("location", {}).get("path") for fact in report["evidence"] if fact["code"] == "DEPLOY_FAILED"}
    additions = []
    for path in paths:
        require(CLASS.fullmatch(path) and path in allowed)
        for spec in (head + ":" + path, ":" + path):
            content = git("cat-file", "blob", spec)
            require(0 < len(content) <= 32768 and not re.search(rb"\b(isTest|testMethod)\b", content, re.I))
        additions.append({"path": path, "contents": base64.b64encode(content).decode()})
    return additions


def commit(pr, head, additions, index, limit):
    repo = os.environ["GITHUB_REPOSITORY"]
    branch = pr["head"]["ref"]
    require(pr["state"] == "open" and pr["head"]["sha"] == sha(head))
    require(pr["head"]["repo"]["full_name"] == repo and branch != pr["base"]["ref"])
    require(not branch.startswith(("refs/", "release/", "beta/")))
    require(not request("branches/" + urllib.parse.quote(branch, safe=""))["protected"])
    payload = dict(branch=dict(repositoryNameWithOwner=repo, branchName=branch), expectedHeadOid=head,
                   fileChanges=dict(additions=additions), message=dict(headline="Repair Apex source after failed validation",
                   body=repair_marker(os.environ, index, limit)))
    req = urllib.request.Request("https://api.github.com/graphql",
                                 data=json.dumps(dict(query=MUTATION, variables=dict(input=payload))).encode(),
                                 headers={"Authorization": "Bearer " + os.environ["GH_TOKEN"], "Content-Type": "application/json"})
    with urllib.request.build_opener(NoRedirect).open(req, timeout=30) as resp:
        result = json.load(resp)
    require(not result.get("errors"))
    return sha(result["data"]["createCommitOnBranch"]["commit"]["oid"])


def package_requested(run, get=request):
    path = f"actions/runs/{number(run['id'])}/attempts/{number(run['run_attempt'])}/jobs?per_page=100"
    jobs = get(path)
    require(jobs["total_count"] == len(jobs["jobs"]))
    source, = [job for job in jobs["jobs"] if job["name"].endswith(" / Validate Salesforce source")]
    expected = source["name"].removesuffix("Validate Salesforce source") + "Build feature package"
    build, = [job for job in jobs["jobs"] if job["name"] == expected]
    require(build["head_sha"] == run["head_sha"] and build["conclusion"] in ("success", "failure", "skipped"))
    return build["conclusion"] != "skipped"


def verify_package(env, get=request):
    event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text())
    repo = event["repository"]
    require(env["GITHUB_RUN_ATTEMPT"] == "1")
    require(env["GITHUB_REF"] == "refs/heads/" + repo["default_branch"])
    require(env["GITHUB_WORKFLOW_REF"] == repo["full_name"] + "/.github/workflows/nimba-recover.yml@" + env["GITHUB_REF"])
    if env["GITHUB_EVENT_NAME"] == "workflow_run":
        run = event["workflow_run"]
        require(run["path"] == CALLER and run["event"] == "pull_request" and run["conclusion"] == "failure")
        require(run["head_repository"]["id"] == repo["id"])
        linked, = run["pull_requests"]
        check_writers(get, (run["actor"]["login"], env["GITHUB_ACTOR"]))
    else:
        linked = dict(number=dispatch_pr(event, env))
    pr = get("pulls/" + str(number(linked["number"])))
    require(pr["state"] == "open" and pr["head"]["repo"]["id"] == repo["id"])
    require(pr["base"]["ref"] == repo["default_branch"] and pr["base"]["sha"] == env["GITHUB_SHA"])
    if env["GITHUB_EVENT_NAME"] == "workflow_run":
        require(pr["head"]["ref"] == run["head_branch"])
    require(pr["merge_commit_sha"] == sha(env["REPAIR_SHA"]))
    check_writers(get, [pr["user"]["login"]])
    merged = get("git/commits/" + env["REPAIR_SHA"])
    require([p["sha"] for p in merged["parents"]] == [env["GITHUB_SHA"], pr["head"]["sha"]])
    signed_attempt(get, pr["head"]["sha"], env["GITHUB_RUN_ID"])
    check_tree(env["GITHUB_SHA"], env["REPAIR_SHA"], get)


def apply(directory, report, run, index):
    rev = report["revision"]
    limit = int((directory / "limit").read_text())
    require(1 <= index <= limit)
    check_tree(rev["base"], rev["tested"])
    additions = changes(directory, report)
    package = package_requested(run)
    path = "pulls/" + str(number(run["pull_requests"][0]["number"]))
    pr = request(path)
    require(pr["base"]["sha"] == rev["base"] and pr["merge_commit_sha"] == rev["tested"])
    new = commit(pr, rev["head"], additions, index, limit)
    print(f"Committed {new} to PR #{pr['number']}. Waiting for GitHub to update the merge commit.", flush=True)
    for _ in range(30):
        time.sleep(2)
        current = request(path)
        require(current["state"] == "open" and current["base"]["sha"] == rev["base"])
        require(current["head"]["sha"] in (rev["head"], new))
        tested = current.get("merge_commit_sha")
        if current["head"]["sha"] == new and tested and tested != rev["tested"]:
            parents = request("git/commits/" + sha(tested))["parents"]
            require([p["sha"] for p in parents] == [rev["base"], new])
            check_tree(rev["base"], tested)
            return new, tested, package
    raise TimeoutError()


if __name__ == "__main__":
    verify_package(os.environ)
