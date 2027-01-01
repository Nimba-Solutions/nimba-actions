"""Run with python3 -B tests/inline_model.py. No downloaded model or external services."""

import http.client
import io
import json
import os
import subprocess
import sys
import unittest
from contextlib import contextmanager, redirect_stderr
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "src"))
import inline_model
import bridge

body = b'{"model":"qwen3-4b","messages":[{"role":"user","content":"private prompt"}]}'
answer = b'{"choices":[{"message":{"content":"private answer"}}]}'


def client(action):
    endpoint = urlsplit(os.environ["NIMBA_AI_ENDPOINT"])
    key = os.environ["NIMBA_AI_KEY"]
    assert endpoint.hostname == "127.0.0.1" and endpoint.path == "/v1"
    assert key not in ("private upstream", "private hosted")
    assert not any(name in os.environ for name in ("GITHUB_TOKEN", "GH_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"))

    def post(status, data=body, path="/chat/completions", token=key, length=None):
        connection = http.client.HTTPConnection(endpoint.hostname, endpoint.port, timeout=5)
        try:
            connection.request("POST", endpoint.path + path, data, {
                "Authorization": "Bearer " + token, "Content-Length": str(length or len(data)),
            })
            response = connection.getresponse()
            assert response.status == status, response.status
            if status == 200:
                assert response.read() == answer
        finally:
            connection.close()

    if action == "invalid":
        post(401, token="private invalid")
        post(404, path="/chat/completions?private")
        post(404, path="/models")
        post(400, data=b"{}")
        post(400, data=body.replace(b"qwen3-4b", b"other"))
        post(413, length=inline_model.LIMIT + 1)
    elif action == "failed":
        post(502)
        post(429)
    else:
        for _ in range(6):
            post(200)
        post(429)
    return 17


class ModelBridge(unittest.TestCase):
    def test_hosted_requests_use_the_same_model_for_every_stage(self):
        settings = dict(provider="anthropic", model="team", node="node", bridge="/cli/ci.js", key="private")
        with patch.object(bridge.subprocess, "check_output", side_effect=["diagnosis", "edit", "🐛 Correct count"]) as send, \
                patch.object(inline_model, "local_model") as local, inline_model.ExitStack() as stack, \
                inline_model.Endpoint(stack, settings) as server:
            for stage in ("diagnosis", "edit"):
                self.assertEqual(server.complete(json.dumps({"model": "team", "messages": [stage]}).encode()), stage.encode())
            self.assertEqual(bridge.generate([], "fix: true", "", settings), "🐛 Correct count")
            self.assertEqual([call.args[0][-1] for call in send.call_args_list], ["complete", "complete", "subject"])
            for call in send.call_args_list:
                self.assertEqual(call.kwargs["env"]["NIMBA_AI_MODEL"], "team")
                self.assertNotIn("private", call.kwargs["input"])
            local.assert_not_called()


class InlineModel(unittest.TestCase):
    def test_interrupts_foreground_cli_on_runner_cancellation(self):
        with patch.object(inline_model, "Endpoint") as endpoint, \
                patch.object(inline_model.os, "name", "posix"), \
                patch.object(inline_model.subprocess, "Popen") as spawn:
            server = endpoint.return_value.__enter__.return_value
            server.settings = dict(model="test")
            server.handle_request.side_effect = SystemExit(130)
            child = spawn.return_value
            child.poll.return_value = None
            with self.assertRaises(SystemExit):
                inline_model.run(["node", "example.mjs"])
            child.send_signal.assert_called_once_with(inline_model.signal.SIGINT)
            child.wait.assert_called_once_with(timeout=10)

    def test_constrain_single_identifier_proposal_without_changing_the_prompt(self):
        path = "force-app/main/default/classes/Example.cls"
        excerpt = dict(path=path, originalBlob="b" * 40, firstLine=1, lastLine=2,
                       text="Integer number = 1;\r\n  return numbre;\r\n")
        fact = dict(code="DEPLOY_FAILED", id="E1", missingSymbol="numbre", location=dict(path=path, line=2))
        prompt = dict(context=dict(head="a" * 40, excerpts=[excerpt]), evidence=[fact], diagnosis=dict(evidence=["E1"]))

        def encoded():
            request = dict(messages=[dict(role="user", content=json.dumps(prompt))])
            return inline_model.constrain(request, body)

        result = json.loads(encoded())
        self.assertEqual(json.loads(result["messages"][0]["content"]), prompt)
        schema = result["response_format"]["schema"]["properties"]
        self.assertEqual(schema["head"], {"const": "a" * 40})
        self.assertNotIn("minItems", schema["edits"])
        props = schema["edits"]["items"]["properties"]
        self.assertEqual(props["replacement"], {"enum": ["  return number;"]})
        self.assertEqual(props["firstLine"], {"const": 2})
        self.assertEqual(props["originalBlob"], {"const": "b" * 40})
        fact["location"]["line"] = 1
        self.assertEqual(encoded(), body)
        fact["location"]["line"] = 2
        prompt["context"]["excerpts"].append(excerpt)
        self.assertEqual(encoded(), body)

    def test_no_requests_preserve_node_output_and_exit_status(self):
        command = ["node", str(root / "tests/sample.mjs"), "flow", "run", "smoke"]
        direct = subprocess.run(command, capture_output=True, timeout=15)
        result = subprocess.run([sys.executable, "-B", root / "src/inline_model.py", *command],
                                capture_output=True, timeout=15)
        self.assertTrue(direct.stdout)
        self.assertEqual(result.stdout, direct.stdout)
        self.assertEqual(result.returncode, direct.returncode)
        self.assertEqual(result.stderr, direct.stderr)

    def exercise(self, action):
        events = []
        diagnostics = io.StringIO()

        @contextmanager
        def provider(temp):
            events.append("start")
            print("model started")
            try:
                yield dict(NIMBA_AI_ENDPOINT="http://127.0.0.1:3123/v1", NIMBA_AI_KEY="private upstream")
            finally:
                events.append("stop")

        with patch.dict(os.environ, RUNNER_TEMP="unused", NIMBA_AI_KEY="private hosted",
                        GITHUB_TOKEN="private token", OPENAI_API_KEY="private hosted"), \
                patch.object(inline_model, "local_model", provider), \
                patch.object(http.client, "HTTPConnection") as connect, redirect_stderr(diagnostics):
            connection = connect.return_value
            response = connection.getresponse.return_value
            response.status = 200
            response.read.return_value = answer
            if action == "failed":
                connection.request.side_effect = RuntimeError("private error")
            self.assertEqual(inline_model.run([sys.executable, "-B", __file__, action]), 17)
        self.assertNotIn("private", diagnostics.getvalue())
        if action == "invalid":
            self.assertEqual(events, [])
            connect.assert_not_called()
            return
        self.assertIn("model started", diagnostics.getvalue())
        self.assertEqual(events, ["start", "stop"])
        self.assertEqual(connection.close.call_count, 1 if action == "failed" else 6)
        self.assertEqual(connect.call_args.args, ("127.0.0.1", 3123))
        self.assertEqual(connection.request.call_args.args, ("POST", "/v1/chat/completions", body, {
            "Authorization": "Bearer private upstream", "Content-Type": "application/json",
        }))

    def test_reuses_provider_and_limits_requests(self):
        self.exercise("valid")

    def test_invalid_requests_do_not_start_the_model(self):
        self.exercise("invalid")

    def test_upstream_errors_are_private_and_stop_the_model(self):
        self.exercise("failed")


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] in ("valid", "failed", "invalid"):
        sys.exit(client(sys.argv[1]))
    unittest.main()
