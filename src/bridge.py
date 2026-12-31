"""Run the installed Nimba recovery entry point with only the selected model credentials."""
import json
import os
import subprocess
from contextlib import redirect_stdout
from pathlib import Path
import sys

from local_model import MODEL, provider


def bridge_path(cli):
    return Path(cli).parent.parent / "recovery" / "ci.js"


def legacy_model(env, manifest):
    bridge = bridge_path(env["NIMBA_CLI"])
    request = dict(manifest=manifest, bundledModel=MODEL, provider=env.get("NIMBA_AI_PROVIDER", ""), model=env.get("NIMBA_AI_MODEL", ""))
    endpoint = env.get("NIMBA_AI_ENDPOINT", "")
    if endpoint:
        request["endpoint"] = endpoint
    selected = json.loads(subprocess.check_output(["node", bridge, "settings"], input=json.dumps(request).encode(),
                                                env={"PATH": env["PATH"]}, timeout=30))
    if selected.get("endpoint") and (not endpoint.startswith("https://") or selected["endpoint"] != endpoint):
        raise ValueError("Check the authorized endpoint.")
    return dict(env, NIMBA_AI_PROVIDER=selected["provider"], NIMBA_AI_MODEL=selected["model"],
                NIMBA_AI_ENDPOINT=selected.get("endpoint", ""))


def invoke(settings, operation, data):
    env = {"PATH": os.environ["PATH"], "RUNNER_TEMP": os.environ.get("RUNNER_TEMP", ""),
           "NIMBA_AI_PROVIDER": settings["provider"], "NIMBA_AI_MODEL": settings["model"],
           "NIMBA_AI_KEY": settings["key"], "NIMBA_AI_ENDPOINT": settings.get("endpoint", "")}
    with redirect_stdout(sys.stderr), provider(env) as model:
        return subprocess.check_output([settings["node"], settings["bridge"], operation],
                                       input=json.dumps(data), encoding="utf-8", timeout=480,
                                       env=dict(model, PATH=env["PATH"]), stderr=subprocess.DEVNULL)


def generate(edits, manifest, override, settings=None):
    if settings is None:
        env = legacy_model(os.environ, manifest)
        settings = dict(node="node", bridge=str(bridge_path(os.environ["NIMBA_CLI"])),
                        provider=env["NIMBA_AI_PROVIDER"], model=env["NIMBA_AI_MODEL"],
                        key=env.get("NIMBA_AI_KEY", ""), endpoint=env["NIMBA_AI_ENDPOINT"])
    subject = invoke(settings, "subject", dict(edits=edits, manifest=manifest, override=override))
    if not subject or len(subject.splitlines()) != 1 or "nimba-recovery:" in subject.lower():
        raise ValueError("Invalid commit subject.")
    return subject


if __name__ == "__main__":
    sys.stdout.write(generate(**json.load(sys.stdin)))
