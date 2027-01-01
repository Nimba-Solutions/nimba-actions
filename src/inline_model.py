"""Run Nimba with a private loopback endpoint. Start Qwen only for a valid request."""

import base64
import hashlib
import http.client
import json
import os
import secrets
import signal
import subprocess
import sys
from contextlib import ExitStack, redirect_stdout
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit

from local_model import MODEL, local_model
from proposal import constrain

PATH = "/v1/chat/completions"
LIMIT = 1024 * 1024


class Endpoint(HTTPServer):
    timeout = 0.2

    def __init__(self, stack, settings=None):
        super().__init__(("127.0.0.1", 0), Completion)
        self.stack = stack
        self.settings = settings or {"provider": "local", "model": MODEL}
        self.key = secrets.token_hex(32)
        self.model = None
        self.remaining = 6

    def handle_error(self, request, client_address):
        # Neither request details nor exception strings belong in CI logs.
        print("Local inference request failed.", file=sys.stderr)

    def complete(self, body):
        self.remaining -= 1
        if not getattr(self, "turns", None):
            return self.infer(body)
        saved = self.exchange({"request": hashlib.sha256(body).hexdigest()})
        if saved is not None:
            return base64.b64decode(saved, validate=True)
        result = self.infer(body)
        choice = json.loads(result)["choices"][0]
        content = choice["message"]["content"]
        if not isinstance(content, str) or not content or len(result) > LIMIT:
            raise ValueError()
        # Store only the assistant response, never provider metadata or the original request.
        response = json.dumps({"choices": [{"message": {"role": "assistant", "content": content},
                                            "finish_reason": choice.get("finish_reason", "stop")}]},
                              ensure_ascii=False).encode()
        if self.exchange({"response": base64.b64encode(response).decode()}) is not True:
            raise ValueError()
        return response

    def exchange(self, message):
        self.turns.write(json.dumps(message).encode() + b"\n")
        self.turns.flush()
        return json.loads(self.turns.readline(LIMIT * 2))

    def infer(self, body):
        if self.settings["provider"] != "local":
            from bridge import invoke
            return invoke(self.settings, "complete", json.loads(body)).encode()
        if self.model is None:
            self.model = self.stack.enter_context(local_model(os.environ["RUNNER_TEMP"]))
        port = urlsplit(self.model["NIMBA_AI_ENDPOINT"]).port
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=480)
        try:
            connection.request("POST", PATH, body, {
                "Authorization": "Bearer " + self.model["NIMBA_AI_KEY"],
                "Content-Type": "application/json",
            })
            response = connection.getresponse()
            if response.status != 200:
                raise RuntimeError()
            data = response.read(LIMIT + 1)
            if len(data) > LIMIT:
                raise ValueError()
            return data
        finally:
            connection.close()


class Completion(BaseHTTPRequestHandler):
    timeout = 10

    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != PATH or self.requestline.split()[1] != PATH:
            return self.send_error(404)
        if not secrets.compare_digest(self.headers.get("Authorization", "").encode(),
                                      b"Bearer " + self.server.key.encode()):
            return self.send_error(401)
        if not self.server.remaining:
            return self.send_error(429)
        lengths = self.headers.get_all("Content-Length", [])
        if "Transfer-Encoding" in self.headers or len(lengths) != 1 or not lengths[0].isdecimal():
            return self.send_error(400)
        if len(lengths[0]) > 7 or not 0 < int(lengths[0]) <= LIMIT:
            return self.send_error(413)
        body = self.rfile.read(int(lengths[0]))
        try:
            request = json.loads(body)
        except (ValueError, RecursionError):
            return self.send_error(400)
        if (len(body) != int(lengths[0]) or not isinstance(request, dict)
                or request.get("model") != self.server.settings["model"] or request.get("stream")
                or not isinstance(request.get("messages"), list) or not request["messages"]):
            return self.send_error(400)
        try:
            local = self.server.settings["provider"] == "local"
            data = self.server.complete(constrain(request, body) if local else body)
        except Exception:
            self.server.remaining = 0
            return self.send_error(502)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def run(command):
    checkpoint = os.environ.pop("NIMBA_TURN_SOCKET", "") == "3"
    settings = json.loads(os.environ.pop("NIMBA_INLINE_SETTINGS", "null"))
    env = os.environ.copy()
    for key in ("INPUT_FIX-TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"):
        env.pop(key, None)
    # Only Python diagnostics are redirected. The CLI inherits the original stdout descriptor.
    with redirect_stdout(sys.stderr), ExitStack() as stack, Endpoint(stack, settings) as server:
        if checkpoint:
            import socket
            pipe = stack.enter_context(socket.socket(fileno=3))
            pipe.settimeout(180)
            server.turns = stack.enter_context(pipe.makefile("rwb"))
        env.update(NIMBA_AI_PROVIDER="openai-compatible", NIMBA_AI_MODEL=server.settings["model"],
                   NIMBA_AI_ENDPOINT=f"http://127.0.0.1:{server.server_port}/v1", NIMBA_AI_KEY=server.key)
        child = subprocess.Popen(command, env=env)
        try:
            while child.poll() is None:
                server.handle_request()
            return child.returncode if child.returncode >= 0 else 128 - child.returncode
        finally:
            if child.poll() is None:
                # Let the CLI cancel its daemon invocation before the step exits.
                if os.name == "posix":
                    child.send_signal(signal.SIGINT)
                else:
                    child.terminate()
                try:
                    child.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()


def stop(signum, frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        sys.exit(run(sys.argv[1:]))
    except Exception:
        sys.exit("Could not run Nimba with local inference.")
