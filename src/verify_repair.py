"""Verify the app's repair commit before signing in to Salesforce."""

import re
from os import environ

from source_run import request, require, sha, signed_attempt

if __name__ == "__main__":
    head = sha(environ["HEAD_SHA"])
    actor = environ["ACTOR"]
    record = request("commits/" + head)
    message = record["commit"]["message"].strip()
    marker = re.fullmatch(r"Fix Apex after source validation\n\nnimba-fix: ([1-9]\d*) \(PR #([1-9]\d*)\)", message)
    if marker:
        require(marker[2] == environ["PR"] and record["author"]["login"] == actor)
        require(record["commit"]["verification"]["verified"])
        parent, = record["parents"]
        run = request("actions/runs/" + marker[1])
        require(run["path"] == ".github/workflows/nimba-feature.yml" and run["event"] == "pull_request")
        require(run["head_sha"] == parent["sha"] and run["head_repository"]["full_name"] == environ["GITHUB_REPOSITORY"])
    else:
        require(actor == environ["NIMBA_REPAIR_BOT"])
        signed_attempt(request, head, actor)
