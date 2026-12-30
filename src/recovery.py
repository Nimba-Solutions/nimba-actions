"""Run the trusted CLI outside the PR tree. Never check out the PR."""

import base64
import html
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from local_model import provider
import commit
from source_run import CALLER, MAX_JSON, IncompleteReport, check_run, recovery_source, download, request, require, sha


def tree(commit, get):
    response = get(f"git/trees/{commit}?recursive=1")
    require(response["truncated"] is False)
    return {item["path"]: sha(item["sha"]) for item in response["tree"]
            if item["type"] == "blob" and item["mode"] in ("100644", "100755")}


def inputs(report, repair, get=request):
    revision = report["revision"]
    base = tree(revision["base"], get)
    tested = tree(revision["tested"], get)
    require(base[CALLER] == tested[CALLER])
    head = tree(revision["head"], get) if repair else None
    for item in report["evidence"]:
        if "location" in item:
            path = item["location"]["path"]
            require(path in tested and (not repair or tested[path] == head[path]))
    config = get("git/blobs/" + base["nimba.yml"])
    require(config["encoding"] == "base64" and config["sha"] == base["nimba.yml"])
    data = base64.b64decode(config["content"])
    require(len(data) <= 256 * 1024)
    return data


def source(directory, head):
    # Fetch objects into a new repository without a remote, index, checkout or credential store.
    env = {"PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
           "GIT_TERMINAL_PROMPT": "0", "GIT_ALLOW_PROTOCOL": "https"}
    directory.mkdir()

    def git(*args, settings=None):
        subprocess.run(["/usr/bin/git", *args], env=settings or env, cwd=directory, timeout=90,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)

    git("init", "--template=")
    auth = base64.b64encode(("x-access-token:" + os.environ["GH_TOKEN"]).encode()).decode()
    url = "https://github.com/" + os.environ["GITHUB_REPOSITORY"] + ".git"
    git("-c", "http.followRedirects=false", "fetch", "--no-tags", "--no-recurse-submodules",
        "--depth=1", url, sha(head), settings={**env, "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_KEY_0": "http.https://github.com/.extraheader", "GIT_CONFIG_VALUE_0": "AUTHORIZATION: basic " + auth})
    git("update-ref", "HEAD", head)


def output(key, value):
    with open(os.environ["GITHUB_OUTPUT"], "a") as file:
        print(f"{key}={value}", file=file)


def verify():
    context = recovery_source()
    identity = check_run(context=context)
    report = context[1] or download(identity)
    require(all(report[key] == value for key, value in identity.items()))
    repair = os.environ["MODE"] == "repair"
    config = inputs(report, repair)
    root = Path(tempfile.mkdtemp(dir=os.environ["RUNNER_TEMP"]))
    (root / "nimba.yml").write_bytes(config)
    (root / "failure.json").write_text(json.dumps(report, separators=(",", ":")))
    if repair:
        source(root / "source", identity["revision"]["head"])
    (root / "round").write_text(str(context[2]))
    output("dir", root)


def summary(result, report):
    text, evidence = result["summary"], result["evidence"]
    require(isinstance(text, str) and 0 < len(text.strip()) <= 4096)
    require(result["next"] in ("propose", "escalate"))
    require(type(result["requests"]) is int and result["requests"] >= 0)
    ids = {item["id"] for item in report["evidence"]}
    require(isinstance(evidence, list) and 0 < len(evidence) <= 32)
    require(all(re.fullmatch(r"E[1-9][0-9]?", i) and i in ids for i in evidence))
    safe = html.escape(" ".join(text.split())).replace("@", "&#64;")
    return f"### Source validation diagnosis\n\n<pre>{safe}</pre>\n\nEvidence: {', '.join(evidence)}.\n"


class DiagnosisError(Exception):
    pass


def diagnose():
    env = os.environ
    directory = Path(env["RECOVERY_DIR"])
    cli = Path(env["NIMBA_CLI"])
    require(directory.is_absolute() and cli.is_absolute())
    failure = directory / "failure.json"
    if os.environ.get("NIMBA_COMMIT_REPAIR") == "true":
        policy = subprocess.check_output(["node", Path(__file__).with_name("policy.mjs"), cli, directory / "nimba.yml"],
                                         env={"PATH": env["PATH"]}, timeout=30).decode().strip()
        require(policy.isdecimal() and 1 <= int((directory / "round").read_text()) <= int(policy))
        (directory / "limit").write_text(policy)
    args = ["node", cli, "recover", failure, "--json", "--config", directory / "nimba.yml"]
    require(env["NIMBA_AI_MODE"] in ("analyze", "repair"))
    if env["NIMBA_AI_MODE"] == "repair":
        args.extend(["--patch", directory / "output.patch", "--source", directory / "source"])
    with provider(env) as model:
        key = model["NIMBA_AI_KEY"]
        settings = dict(model, PATH=env["PATH"], NIMBA_AI_MODE=env["NIMBA_AI_MODE"])
        try:
            execution = subprocess.run(args, cwd=directory, env=settings, stdout=subprocess.PIPE,
                                       stderr=subprocess.DEVNULL, timeout=480, check=True)
        except subprocess.TimeoutExpired:
            raise DiagnosisError("The recovery CLI exceeded its 480-second limit.") from None
        except subprocess.CalledProcessError as error:
            raise DiagnosisError(f"The recovery CLI exited with code {error.returncode} before returning a result.") from None
    print("The recovery CLI finished. Checking the diagnosis and any proposed patch.", flush=True)
    require(len(execution.stdout) <= MAX_JSON and key.encode() not in execution.stdout)
    result = json.loads(execution.stdout)
    rendered = summary(result, json.loads(failure.read_text()))
    require(key not in rendered)
    patch = directory / "output.patch"
    if patch.exists():
        require(env["NIMBA_AI_MODE"] == "repair" and result["next"] == "propose")
        require(patch.is_file() and not patch.is_symlink())
        require(0 < patch.stat().st_size <= 256 * 1024 and key.encode() not in patch.read_bytes())
    (directory / "summary").write_text(rendered)


def publish():
    directory = Path(os.environ["RECOVERY_DIR"])
    report = json.loads((directory / "failure.json").read_text())
    text = (directory / "summary").read_text()
    patch = directory / "output.patch"
    if patch.exists():
        require(os.environ["MODE"] == "repair" and not patch.is_symlink() and patch.is_file())
        require(0 < patch.stat().st_size <= 256 * 1024)
        text += "\nThe proposed patch is unverified. Review it and run the required checks before merging.\n"
    elif os.environ["MODE"] == "repair":
        text += "\nNo patch was proposed.\n"
    context = recovery_source()
    require(all(report[key] == value for key, value in check_run(context=context).items()))
    if os.environ.get("NIMBA_COMMIT_REPAIR") == "true" and patch.exists():
        head, tested, package = commit.apply(directory, report, context[0], context[2])
        output("round", context[2])
        output("pr", context[0]["pull_requests"][0]["number"])
        output("source", f"{context[0]['id']}/{context[0]['run_attempt']}/{context[0]['pull_requests'][0]['number']}")
        output("package", str(package).lower())
        output("head", head)
        output("tested", tested)
        output("limit", (directory / "limit").read_text())
        text += f"\nCommitted `{head}` to the pull request. Salesforce validation runs next.\n"
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as file:
        file.write(text)
    if patch.exists():
        output("patch", patch)


if __name__ == "__main__":
    try:
        {"verify": verify, "diagnose": diagnose, "publish": publish}[sys.argv[1]]()
    except DiagnosisError as error:
        print(f"::error::{error}")
        sys.exit(1)
    except IncompleteReport:
        print("::error::The source report lacks complete evidence. No model request was made.")
        sys.exit(1)
    except Exception:
        message = {"verify": "Could not verify the source run, revisions or failure artifact.",
                   "diagnose": "Could not diagnose the failure. Check the recovery settings and model access.",
                   "publish": "Check the pull request revision, Apex-only diff and branch permissions. Publication stopped."}
        print("::error::" + message.get(sys.argv[-1], "Recovery stopped."))
        sys.exit(1)
