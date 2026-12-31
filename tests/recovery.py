"""Run with python3 -B tests/recovery.py. No credentials or network required."""

import base64
import subprocess
import hashlib
import io
import json
import os
import sys
import unittest
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import yaml

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "src"))
import recovery
import commit
import local_model
import source_run as source

base, head, tested = ("a" * 40, "b" * 40, "c" * 40)
repo = dict(id=1, full_name="owner/app", default_branch="main")
actor = dict(login="alice", type="User")
identity = dict(run=dict(repository="owner/app", id="42", attempt=2, job="source"),
                revision=dict(base=base, head=head, tested=tested))
report = dict(**identity, version=1, flow="ci_validate_source", outcome="failed", cleanup="passed",
              evidence=[dict(id="E1", phase="execution", step="2/2", code="DEPLOY_FAILED",
                             location=dict(path="force-app/Example.cls"))])


def archive(data, *names):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as zipped:
        for name in names or ["failure.json"]:
            zipped.writestr(name, data)
    return buffer.getvalue()


class Guards(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)
        self.run_data = dict(id=42, workflow_id=7, path=source.CALLER, run_attempt=2, head_sha=head, head_branch="dev",
                             event="pull_request", status="completed", conclusion="failure", actor=actor,
                             triggering_actor=actor, repository=repo, head_repository=repo,
                             referenced_workflows=[dict(path=source.FEATURE + "v0.7.1")],
                             pull_requests=[dict(number=10, base=dict(sha=base), head=dict(sha=head))])
        event = self.dir / "event"
        event.write_text(json.dumps(dict(action="completed", repository=repo, workflow_run=self.run_data)))
        self.env = dict(GITHUB_EVENT_PATH=str(event), GITHUB_EVENT_NAME="workflow_run", GITHUB_REPOSITORY="owner/app",
                        GITHUB_WORKFLOW_REF="owner/app/.github/workflows/nimba-recover.yml@refs/heads/main",
                        GITHUB_REF="refs/heads/main", GITHUB_RUN_ATTEMPT="1", GITHUB_ACTOR="alice",
                        GITHUB_TRIGGERING_ACTOR="alice", GITHUB_SHA=base, MODE="analyze")
        self.pr = dict(number=10, state="open", user=actor, base=dict(ref="main", sha=base, repo=repo),
                       head=dict(ref="dev", sha=head, repo=repo), merge_commit_sha=tested)
        self.job = dict(name="Check / Validate Salesforce source", run_id=42, head_sha=head, conclusion="failure",
                        steps=[dict(name="Save source validation failure", conclusion="success")])
        self.api = {"actions/runs/42": self.run_data, "pulls/10": self.pr,
                    "actions/workflows/nimba-feature.yml": dict(id=7, path=source.CALLER, state="active"),
                    "git/commits/" + tested: dict(parents=[dict(sha=base), dict(sha=head)]),
                    "collaborators/alice/permission": dict(user=actor, permission="write"),
                    "actions/runs/42/attempts/2/jobs?per_page=100": dict(total_count=1, jobs=[self.job])}

    def test_provenance(self):
        check = lambda: source.check_run(self.api.__getitem__, self.env)
        self.assertEqual(check(), identity)
        cases = [(self.env, "GITHUB_REF", "refs/heads/dev"), (self.env, "GITHUB_EVENT_NAME", "push"),
                 (self.env, "GITHUB_RUN_ATTEMPT", "2"), (self.run_data, "run_attempt", 1),
                 (self.env, "GITHUB_WORKFLOW_REF", "owner/app/.github/workflows/other.yml@refs/heads/main"),
                 (self.run_data, "event", "push"), (self.run_data, "referenced_workflows", []),
                 (self.api["actions/workflows/nimba-feature.yml"], "id", 6), (self.pr, "state", "closed"),
                 (self.pr["head"], "repo", dict(id=2)), (self.pr["head"], "sha", base),
                 (self.pr["base"], "sha", head), (self.api["git/commits/" + tested], "parents", []),
                 (self.api["collaborators/alice/permission"], "permission", "read"), (actor, "type", "Bot"),
                 (self.job, "name", "Other"), (self.job, "conclusion", "success"), (self.job, "steps", [])]
        for obj, key, value in cases:
            with self.subTest(key=key), patch.dict(obj, {key: value}), self.assertRaises(ValueError):
                check()

    def bot_revision(self):
        self.api["pulls?state=open&base=main&head=owner%3Adev"] = [self.pr]
        signed = dict(verification=dict(verified=True), message="Repair\n\nnimba-recovery: 123 (attempt 1/3)")
        self.api["commits/" + head] = dict(author=dict(login="nimba-ci[bot]"), commit=signed)
        return signed

    def test_retry_requires_a_failed_feature_run_on_a_signed_repair(self):
        signed = self.bot_revision()
        bot = dict(login="nimba-ci[bot]", type="Bot")
        self.run_data.update(actor=bot, triggering_actor=bot)
        Path(self.env["GITHUB_EVENT_PATH"]).write_text(json.dumps(dict(
            action="completed", repository=repo, workflow_run=self.run_data)))
        self.env.update(MODE="repair", NIMBA_REPAIR_BOT=bot["login"], GITHUB_ACTOR=bot["login"],
                        GITHUB_TRIGGERING_ACTOR=bot["login"])
        path = "Nimba-Solutions/nimba-actions/.github/workflows/heal.yml@v0.11.0"
        prior = self.api["actions/runs/123"] = dict(id=123, repository=repo, run_attempt=1, head_sha=base,
            head_branch="main", path=".github/workflows/nimba-recover.yml", event="workflow_run",
            conclusion="success", referenced_workflows=[dict(path=path)])
        check = lambda: source.check_run(self.api.__getitem__, self.env)
        for index, limit in [(1, 2), (3, 4), (999999, 1000000)]:
            signed["message"] = f"Repair\n\nnimba-recovery: 123 (attempt {index}/{limit})\n"
            self.assertEqual(check(), identity)
            self.assertEqual(source.recovery_source(self.api.__getitem__, self.env)[1], index + 1)
        for obj, key, value in [(prior, "run_attempt", 2), (prior, "head_sha", head),
                                (self.run_data, "actor", actor), (self.pr["head"], "sha", base),
                                (signed["verification"], "verified", False),
                                (signed, "message", "nimba-recovery: 123 (attempt 4/4)"),
                                (self.env, "GITHUB_ACTOR", "alice"), (self.run_data, "conclusion", "success"),
                                (prior, "conclusion", "failure"), (self.job, "conclusion", "success")]:
            with patch.dict(obj, {key: value}), self.assertRaises(ValueError):
                check()

    def test_dispatch_cannot_request_repairs(self):
        self.env["GITHUB_EVENT_NAME"] = "workflow_dispatch"
        with self.assertRaises(ValueError):
            source.recovery_source(self.api.__getitem__, self.env)

    def test_missing_variable_cannot_duplicate_a_method_or_change_another_line(self):
        facts = [dict(missingSymbol="profleName", location=dict(line=2))]
        start = b"Boolean check(String profileName) {\r\n"
        broken = b"  if (String.isBlank(profleName)) {\r\n"
        end = b"    return false;\r\n  }\r\n}\r\n"
        fixed = broken.replace(b"profleName", b"profileName")
        original, expected = start + broken + end, start + fixed + end
        for suggestion in (fixed, expected, fixed.strip() + b"\n"):
            self.assertEqual(commit.identifier_change(original, start + suggestion + end, facts), expected)
        for invalid in (start + b"  return true;\n" + end, expected + end + b"// extra", original,
                        expected.replace(b"isBlank", b"isNotBlank"), expected.replace(b"(profileName)", b"(other)")):
            with self.assertRaises(ValueError):
                commit.identifier_change(original, invalid, facts)
        self.assertEqual(commit.identifier_change(original, expected, []), expected)

    def test_only_apex_diffs_and_existing_regular_files(self):
        def check(path, mode="100644"):
            commit.check_tree(base, tested, lambda url: dict(truncated=False,
                              tree=[dict(path=path, type="blob", mode=mode, sha=url[-40:])]))
        check("force-app/main/default/classes/Example.cls")
        for path in ["nimba.yml", "scripts/run.sh", ".github/workflows/a.yml", "force-app/main/default/classes/../a.cls"]:
            with self.assertRaises(ValueError):
                check(path)
        with self.assertRaises(ValueError):
            check("force-app/main/default/classes/Example.cls", "120000")

    def test_commit_job_applies_downloaded_patch_only_to_reported_apex(self):
        directory = self.dir / "source"
        directory.mkdir()
        path = "force-app/main/default/classes/Example.cls"
        file = directory / path
        file.parent.mkdir(parents=True)
        before = "Integer count = 1;\nreturn cout;\n"
        after = before.replace("cout", "count")
        file.write_text(before)

        def git(*args):
            return subprocess.check_output(["git", "-c", "user.name=Test", "-c", "user.email=test@example.org",
                                            *args], cwd=directory)

        git("init", "-q", "--template=")
        git("add", path)
        git("commit", "-qm", "Example")
        revision = git("rev-parse", "HEAD").decode().strip()
        file.write_text(after)
        (self.dir / "output.patch").write_bytes(git("diff"))
        (self.dir / "limit").write_text("3")
        file.unlink()
        self.pr["head"]["sha"] = revision
        failure = dict(revision=dict(identity["revision"], head=revision), evidence=[
            dict(code="DEPLOY_FAILED", missingSymbol="cout", location=dict(path=path, line=2))])
        (self.dir / "nimba.yml").write_text("fix: true")
        with patch.object(commit, "generate", return_value="fix(apex): correct cout to count in Example") as model, \
                patch.object(commit, "check_tree"), patch.object(commit, "request", return_value=self.pr), \
                patch.object(commit, "commit", return_value=tested) as send:
            self.assertEqual(commit.apply(self.dir, failure, self.run_data, 2), tested)
            model.assert_called_once_with([dict(path=path, original=before, content=after)], "fix: true", "")
            send.assert_called_once_with(self.pr, revision, [
                dict(path=path, contents=base64.b64encode(after.encode()).decode())], "fix(apex): correct cout to count in Example", 2, 3)
            failure["evidence"][0]["location"]["path"] = "unrelated.cls"
            with self.assertRaises(ValueError):
                commit.apply(self.dir, failure, self.run_data, 2)
            send.assert_called_once()

    def test_write_is_bound_to_original_head_and_never_main(self):
        with patch.dict(os.environ, GITHUB_REPOSITORY="owner/app", GITHUB_RUN_ID="123", GH_TOKEN="read", NIMBA_APP_TOKEN="app"), \
                patch.object(commit, "request", return_value={"protected": False}), \
                patch.object(commit.urllib.request, "build_opener") as opener:
            opener.return_value.open.return_value.__enter__.return_value = io.StringIO(json.dumps(
                {"data": {"createCommitOnBranch": {"commit": {"oid": tested}}}}))
            self.assertEqual(commit.commit(self.pr, head, [], "fix(crm): correct cout to count", 1, 3), tested)
            self.assertEqual(opener.return_value.open.call_args.args[0].get_header("Authorization"), "Bearer app")
            payload = json.loads(opener.return_value.open.call_args.args[0].data)["variables"]["input"]
            self.assertEqual(payload["expectedHeadOid"], head)
            self.assertEqual(payload["message"]["headline"], "fix(crm): correct cout to count")
            self.assertEqual(payload["message"]["body"], "nimba-recovery: 123 (attempt 1/3)")
            self.assertEqual(source.repair_marker(os.environ, 2, 2), "nimba-recovery: 123 (attempt 2/2)")
            self.assertEqual(payload["branch"]["branchName"], "dev")
            for change in [dict(ref="main"), dict(sha=base), dict(repo=dict(full_name="fork/app"))]:
                with patch.dict(self.pr["head"], change), self.assertRaises(ValueError):
                    commit.commit(self.pr, head, [], "fix(crm): correct cout to count", 1, 3)
            opener.return_value.open.assert_called_once()

    def test_only_feature_validates_and_recovery_has_no_salesforce_access(self):
        heal = (root / ".github/workflows/heal.yml").read_text()
        jobs = yaml.safe_load(heal)["jobs"]
        self.assertEqual(list(jobs), ["propose", "commit"])
        upload = next(step for step in jobs["propose"]["steps"] if step.get("id") == "upload")
        self.assertEqual(upload["if"], "steps.repair.outputs.patch != ''")
        self.assertEqual(upload["with"]["if-no-files-found"], "error")
        self.assertEqual(jobs["propose"]["outputs"]["uploaded"], "${{ steps.upload.outcome == 'success' }}")
        self.assertEqual(jobs["commit"]["if"], "needs.propose.outputs.uploaded == 'true'")
        for banned in ("DEV_HUB", "checkout@", "statuses:", "workflow_dispatch", "environment:"):
            self.assertNotIn(banned, heal)
        permissions = {"actions": "read", "contents": "read", "pull-requests": "read"}
        self.assertEqual(jobs["propose"]["permissions"], permissions)
        self.assertEqual(jobs["commit"]["permissions"], {**permissions, "id-token": "write"})
        action = yaml.safe_load((root / "commit/action.yml").read_text())
        token, apply = action["runs"]["steps"][-2:]
        self.assertEqual(token["with"], {"client-id": "${{ inputs.client-id }}", "permission-contents": "write"})
        self.assertEqual(apply["env"]["NIMBA_APP_TOKEN"], "${{ steps.app.outputs.token }}")
        feature = yaml.safe_load((root / ".github/workflows/feature.yml").read_text())
        self.assertNotIn("if", feature["jobs"]["source"])

    def test_archive(self):
        for invalid in [archive(b"{}", "../failure.json"), archive(b"{}", "failure.json", "second"),
                        archive(b'{"run":1,"run":2}'), archive(b" " * source.MAX_JSON + b"{}"),
                        b"x" * (source.MAX_ZIP + 1)]:
            with self.assertRaises(ValueError):
                source.unpack(invalid)
        def fetch(record):
            data = archive(json.dumps(record))
            item = dict(id=9, name="nimba-failure-42-2-source", expired=False, size_in_bytes=len(data),
                        workflow_run=dict(id=42, head_sha=head), digest="sha256:" + hashlib.sha256(data).hexdigest())
            def get(path, artifact=False):
                if artifact:
                    self.assertEqual(path, "actions/artifacts/9/zip")
                    return data
                self.assertEqual(path, "actions/runs/42/artifacts?name=" + item["name"])
                return dict(total_count=1, artifacts=[item])
            return source.download(identity, get)
        self.assertEqual(fetch(report), report)
        with self.assertRaises(source.IncompleteReport):
            fetch({**report, "evidence": []})
        for invalid in [dict(run={}), dict(revision=dict(base=base, tested=head, head=head)), dict(outcome="incomplete")]:
            with self.assertRaises(ValueError):
                fetch({**report, **invalid})

    def test_only_tested_regular_files_and_base_config(self):
        def tree(*names):
            return dict(truncated=False, tree=[dict(path=p, type="blob", mode="100644", sha=base) for p in names])
        data = {"git/trees/" + base + "?recursive=1": tree(source.CALLER, "nimba.yml"),
                "git/trees/" + tested + "?recursive=1": tree(source.CALLER, "force-app/Example.cls"),
                "git/trees/" + head + "?recursive=1": tree("force-app/Example.cls"),
                "git/blobs/" + base: dict(sha=base, encoding="base64", content="e30=")}
        self.assertEqual(recovery.inputs(report, True, data.__getitem__), b"{}")
        data["git/trees/" + head + "?recursive=1"]["tree"][0]["sha"] = head
        with self.assertRaises(ValueError):
            recovery.inputs(report, True, data.__getitem__)
        data["git/trees/" + tested + "?recursive=1"]["tree"][1]["mode"] = "120000"
        with self.assertRaises(ValueError):
            recovery.inputs(report, False, data.__getitem__)

    def test_cli_and_stale_publication(self):
        (self.dir / "failure.json").write_text(json.dumps(report))
        env = dict(self.env, RECOVERY_DIR=str(self.dir), NIMBA_CLI=str(self.dir / "cli"), NIMBA_AI_MODE="repair",
                   NIMBA_AI_PROVIDER="openai", NIMBA_AI_KEY="private-key", NIMBA_AI_MODEL="example",
                   GH_TOKEN="token", PATH="path", MODE="repair", GITHUB_STEP_SUMMARY=str(self.dir / "rendered"),
                   GITHUB_OUTPUT=str(self.dir / "out"))
        result = dict(summary="</pre>\n![](https://example.com)", next="propose", requests=2, evidence=["E1"])
        with patch.dict(os.environ, env, clear=True), patch.object(recovery.subprocess, "run") as run:
            run.return_value.stdout = json.dumps(result).encode()
            recovery.diagnose()
            args = run.call_args.args[0]
            self.assertEqual(args[2:], ["recover", self.dir / "failure.json", "--json", "--config",
                                        self.dir / "nimba.yml", "--patch", self.dir / "output.patch",
                                        "--source", self.dir / "source"])
            self.assertNotIn("GH_TOKEN", run.call_args.kwargs["env"])
            with patch.object(recovery, "check_run", return_value=identity):
                recovery.publish()
            self.assertIn("No patch was proposed.", (self.dir / "rendered").read_text())
            self.assertFalse((self.dir / "out").exists())
            (self.dir / "output.patch").write_text("proposal")
            with patch.object(recovery, "check_run", return_value={"revision": {}}), self.assertRaises(ValueError):
                recovery.publish()
            self.assertFalse((self.dir / "out").exists())
            with patch.object(recovery, "check_run", return_value=identity):
                recovery.publish()
            rendered = (self.dir / "rendered").read_text()
            self.assertIn("&lt;/pre&gt;", rendered)
            self.assertIn("unverified", rendered)
            self.assertNotIn("private-key", rendered)
            self.assertIn("output.patch", (self.dir / "out").read_text())

    def test_commit_policy_requires_enabled_repair_and_commit(self):
        # Simulate the normalized settings returned by the CLI's Flowkit dependency.
        package = self.dir / "dist"
        package.mkdir(parents=True)
        (package / "fix-config.js").write_text("""
            exports.recoveryConfig = text => {
              const { fix, fix_options } = JSON.parse(text)
              return { ...fix_options, enabled: fix === true, mode: fix === true ? 'repair' : 'off' }
            }
        """)
        manifest = self.dir / "nimba.yml"
        for fix, apply, allowed in [(True, "commit", True), (False, "commit", False),
                                    (None, "commit", False), (True, "patch", False)]:
            with self.subTest(fix=fix, apply=apply):
                settings = {"fix_options": dict(apply=apply, max_attempts=4)}
                if fix is not None:
                    settings["fix"] = fix
                manifest.write_text(json.dumps(settings))
                result = subprocess.run(["node", root / "src/policy.mjs", package / "cli/index.js", manifest],
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, allowed, result.stderr)
                self.assertEqual(result.stdout.strip(), "4" if allowed else "")

    def test_analysis_no_source_or_secret_output(self):
        env = dict(self.env, RUNNER_TEMP=str(self.dir), MODE="analyze", NIMBA_CLI=str(self.dir / "cli"),
                   NIMBA_AI_MODE="analyze", NIMBA_AI_PROVIDER="anthropic", NIMBA_AI_MODEL="model",
                   NIMBA_AI_KEY="private-key", PATH="path")
        with patch.dict(os.environ, env, clear=True), patch.object(recovery, "check_run", return_value=identity), \
                patch.object(recovery, "download", return_value=report), patch.object(recovery, "inputs", return_value=b"{}"), \
                patch.object(recovery, "output") as output, patch.object(recovery, "source") as fetch:
            recovery.verify()
            fetch.assert_not_called()
            directory = output.call_args.args[1]
            os.environ["RECOVERY_DIR"] = str(directory)
            result = dict(summary="private-key", next="escalate", requests=1, evidence=["E1"])
            with patch.object(recovery.subprocess, "run") as run:
                run.return_value.stdout = json.dumps(result).encode()
                with self.assertRaises(ValueError):
                    recovery.diagnose()
                self.assertFalse((directory / "summary").exists())
                run.return_value.stdout = json.dumps({**result, "summary": "Review the source."}).encode()
                recovery.diagnose()
                self.assertNotIn("--source", run.call_args.args[0])
                self.assertNotIn("--patch", run.call_args.args[0])

    def test_diagnostics_keep_private_output_out_of_logs(self):
        stream = io.BytesIO(b"private prompt\nslot print_timing: id 0 | prompt eval time = 10 ms / 22 tokens\n"
                            b"slot print_timing: id 0 | eval time = 30.1 ms / 12 tokens (private response)\n")
        with patch("sys.stdout", new_callable=io.StringIO) as output:
            local_model.report_timings(stream)
        self.assertIn("generated 12 tokens", output.getvalue())
        self.assertNotIn("private", output.getvalue())
        self.assertNotIn("22 tokens", output.getvalue())
        env = dict(self.env, RECOVERY_DIR=str(self.dir), NIMBA_CLI=str(self.dir / "cli"), NIMBA_AI_MODE="repair",
                   NIMBA_AI_PROVIDER="openai", NIMBA_AI_KEY="private-key", PATH="path")
        with patch.dict(os.environ, env, clear=True), patch.object(recovery.subprocess, "run") as run:
            run.side_effect = recovery.subprocess.TimeoutExpired("private", 480)
            with self.assertRaisesRegex(recovery.DiagnosisError, "480-second"):
                recovery.diagnose()
            run.side_effect = recovery.subprocess.CalledProcessError(1, "private")
            with self.assertRaisesRegex(recovery.DiagnosisError, "code 1"):
                recovery.diagnose()

    def test_fetch_only_the_pr_head_without_checkout(self):
        with patch.dict(os.environ, {"GH_TOKEN": "private-token", "GITHUB_REPOSITORY": "owner/app"}), \
                patch.object(recovery.subprocess, "run") as git:
            recovery.source(self.dir / "source", head)
            init, fetch, update = git.call_args_list
            self.assertEqual(init.args[0][1:], ["init", "--template="])
            self.assertEqual(fetch.args[0][-2:], ["https://github.com/owner/app.git", head])
            self.assertNotIn("private-token", str(fetch.args))
            self.assertNotIn("GIT_CONFIG_VALUE_0", update.kwargs["env"])
            self.assertEqual(update.args[0][1:], ["update-ref", "HEAD", head])

    def test_local_provider_is_private_and_stops_after_failure(self):
        with patch.object(local_model, "fetch"), patch.object(local_model, "ready"), \
                patch.object(local_model.subprocess, "run"), patch.object(local_model.subprocess, "Popen") as start:
            process = start.return_value
            process.poll.return_value = None
            with self.assertRaisesRegex(RuntimeError, "client failed"):
                with local_model.provider(dict(RUNNER_TEMP=str(self.dir), NIMBA_AI_KEY="hosted")) as settings:
                    self.assertTrue(settings["NIMBA_AI_ENDPOINT"].startswith("http://127.0.0.1:"))
                    self.assertEqual(settings["NIMBA_AI_PROVIDER"], "openai-compatible")
                    self.assertNotEqual(settings["NIMBA_AI_KEY"], "hosted")
                    self.assertNotIn("hosted", str(start.call_args))
                    self.assertEqual(set(start.call_args.kwargs["env"]), {"PATH", "LD_LIBRARY_PATH"})
                    raise RuntimeError("client failed")
            process.terminate.assert_called_once()
            process.wait.assert_called_once()
            self.assertFalse(start.call_args.kwargs["cwd"].exists())

    def test_cache_verification_and_corruption(self):
        path = self.dir / "weights"
        path.write_bytes(b"expected")
        digest = hashlib.sha256(b"expected").hexdigest()
        with patch.object(local_model.subprocess, "run") as run:
            local_model.fetch("unused", digest, path)
            run.assert_not_called()
            path.write_bytes(b"corrupt")
            with self.assertRaises(ValueError):
                local_model.fetch("unused", digest, path)
            run.assert_called_once()

    def test_provider_selection(self):
        with patch.object(local_model, "local_model") as local:
            for invalid in [dict(NIMBA_AI_MODEL="other"), dict(NIMBA_AI_ENDPOINT="https://example.org"),
                            dict(NIMBA_AI_PROVIDER="openai"), dict(NIMBA_AI_PROVIDER="unknown")]:
                with self.assertRaises(ValueError), local_model.provider(invalid):
                    self.fail()
            with local_model.provider(dict(NIMBA_AI_PROVIDER="openai", NIMBA_AI_KEY="key")) as settings:
                self.assertEqual(settings["NIMBA_AI_MODEL"], "gpt-4.1-mini")
            remote = dict(NIMBA_AI_PROVIDER="openai-compatible", NIMBA_AI_KEY="key",
                          NIMBA_AI_MODEL="custom", NIMBA_AI_ENDPOINT="https://example.org")
            with local_model.provider(remote) as settings:
                self.assertEqual(settings, remote)
            local.assert_not_called()

    def test_workflow(self):
        workflow = yaml.safe_load((root / ".github/workflows/recover.yml").read_text())
        self.assertEqual(set(workflow[True]["workflow_call"]["secrets"]), {"NIMBA_RUNTIME_TOKEN", "NIMBA_AI_KEY"})
        self.assertEqual(workflow["permissions"], {"actions": "read", "contents": "read", "pull-requests": "read"})
        job = workflow["jobs"]["recover"]
        self.assertIn("github.event_name == 'workflow_run'", job["if"])
        self.assertIn(source.CALLER, job["if"])
        action = yaml.safe_load((root / "recover/action.yml").read_text())
        self.assertEqual(set(action["inputs"]), set(job["steps"][-1]["with"]))
        setup, verify, model, publish, upload = action["runs"]["steps"]
        call = workflow[True]["workflow_call"]
        self.assertFalse(call["secrets"]["NIMBA_AI_KEY"]["required"])
        for field, expected in (("provider", "local"), ("model", ""), ("mode", "analyze")):
            self.assertEqual(call["inputs"][field]["default"], expected)
            self.assertEqual(action["inputs"][field]["default"], expected)
        self.assertFalse(action["inputs"]["key"]["required"])
        self.assertNotIn("actions/cache", str(action["runs"]["steps"]))
        self.assertEqual(setup["uses"], "Nimba-Solutions/nimba-actions/setup@v0.3.0")
        self.assertFalse(any("checkout" in str(s) or "/auth@" in str(s) for s in job["steps"] + action["runs"]["steps"]))
        self.assertNotIn("GH_TOKEN", model["env"])
        self.assertNotIn("NIMBA_AI_KEY", verify["env"] | publish["env"])
        self.assertEqual(upload["with"]["retention-days"], 7)


if __name__ == "__main__":
    unittest.main()
