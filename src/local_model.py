"""Run one verified model on the GitHub runner for the lifetime of diagnosis."""

import hashlib
import http.client
import re
import secrets
import socket
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

MODEL_URL = ("https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/"
             "a06e946bb6b655725eafa393f4a9745d460374c9/Qwen3-4B-Instruct-2507-Q4_K_M.gguf")
MODEL_SHA = "3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597"
SERVER_URL = "https://github.com/ggml-org/llama.cpp/releases/download/b13805/llama-b13805-bin-ubuntu-x64.tar.gz"
SERVER_SHA = "6c2631f792b1e86b9da1f8b9863b8013029a0a435f6091ce5f2c0c598261fad4"
SYSTEM = {"PATH": "/usr/bin:/bin"}


def verified(path, digest):
    if path.is_symlink() or not path.is_file():
        return False
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() == digest


def fetch(url, digest, path):
    if verified(path, digest):
        return
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        incoming = Path(tmp) / "download"
        subprocess.run(["curl", "-q", "--proto", "=https", "--proto-redir", "=https", "-fsSL",
                        "--retry", "2", "--max-filesize", "2600000000", "-o", incoming, url],
                       env=SYSTEM, timeout=300, check=True)
        if not verified(incoming, digest):
            raise ValueError("Download failed verification.")
        incoming.replace(path)


def ready(process, port):
    deadline = time.monotonic() + 90
    while process.poll() is None and time.monotonic() < deadline:
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
        try:
            connection.request("GET", "/health")
            if connection.getresponse().status == 200 and process.poll() is None:
                return
        except (OSError, http.client.HTTPException):
            pass
        finally:
            connection.close()
        time.sleep(1)
    raise RuntimeError("Local inference did not start.")


def report_timings(stream):
    stream.seek(0)
    count = 0
    for line in stream:
        match = re.search(rb"slot print_timing:.*\|\s+eval time\s*=\s*([0-9.]{1,16}) ms /\s*(\d{1,8}) tokens", line)
        if match:
            count += 1
            print(f"Qwen response {count} generated {int(match[2])} tokens in {match[1].decode()} ms.", flush=True)
    print(f"Qwen reported {count} completed responses.", flush=True)


@contextmanager
def local_model(temp):
    weights = Path(temp) / "nimba-qwen3-4b.gguf"
    print("Checking Qwen3 4B weights and llama.cpp on the runner.", flush=True)
    fetch(MODEL_URL, MODEL_SHA, weights)
    with tempfile.TemporaryDirectory(dir=temp) as tmp, tempfile.TemporaryFile(dir=tmp) as timings:
        root = Path(tmp)
        archive = Path(temp) / "nimba-llama-b13805.tar.gz"
        fetch(SERVER_URL, SERVER_SHA, archive)
        subprocess.run(["tar", "-xf", archive, "--strip-components=1"], cwd=root,
                       env=SYSTEM, timeout=30, check=True)
        key = secrets.token_hex(32)
        auth = root / "auth"
        auth.write_text(key + "\n")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        args = [root / "llama-server", "-m", weights, "--alias", "qwen3-4b", "--api-key-file", auth,
                "--host", "127.0.0.1", "--port", str(port), "--no-webui", "--no-cache-prompt",
                "--temp", "0", "--seed", "42", "-c", "8192", "-np", "1"]
        process = subprocess.Popen(args, cwd=root, env={**SYSTEM, "LD_LIBRARY_PATH": tmp},
                                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=timings)
        try:
            ready(process, port)
            print("Qwen3 4B is ready on this runner.", flush=True)
            yield dict(NIMBA_AI_PROVIDER="openai-compatible", NIMBA_AI_MODEL="qwen3-4b",
                       NIMBA_AI_ENDPOINT=f"http://127.0.0.1:{port}/v1", NIMBA_AI_KEY=key)
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            report_timings(timings)


@contextmanager
def provider(env):
    name = env.get("NIMBA_AI_PROVIDER", "local")
    model = env.get("NIMBA_AI_MODEL", "")
    endpoint = env.get("NIMBA_AI_ENDPOINT")
    if name == "local":
        if endpoint or model not in ("", "qwen3-4b"):
            raise ValueError("Local recovery requires qwen3-4b and no endpoint.")
        with local_model(env["RUNNER_TEMP"]) as settings:
            yield settings
        return
    if name not in ("openai", "anthropic", "openai-compatible") or not env.get("NIMBA_AI_KEY", "").strip():
        raise ValueError("External inference requires a provider and key.")
    if name == "openai" and not model:
        model = "gpt-4.1-mini"
    if not model or bool(endpoint) != (name == "openai-compatible"):
        raise ValueError("Check the model and endpoint.")
    settings = dict(NIMBA_AI_PROVIDER=name, NIMBA_AI_MODEL=model, NIMBA_AI_KEY=env["NIMBA_AI_KEY"])
    if endpoint:
        settings["NIMBA_AI_ENDPOINT"] = endpoint
    yield settings
