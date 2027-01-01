import json
import os
from pathlib import Path
import socket
import sys
from contextlib import ExitStack

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'src'))
from inline_model import Endpoint

with ExitStack() as stack:
    server = stack.enter_context(Endpoint(stack))
    server.turns = stack.enter_context(stack.enter_context(socket.socket(fileno=3)).makefile('rwb'))
    calls = []

    def infer(body):
        calls.append(body)
        return json.dumps({"choices": [{"message": {"content": body.decode()}}], "private": "omit"}).encode()

    server.infer = infer
    reply = json.loads(server.complete(b"diagnose"))
    assert "private" not in reply and reply["choices"][0]["message"]["content"] == "diagnose"
    if sys.argv[1] == 'interrupt':
        assert calls == [b"diagnose"]
        os._exit(27)
    assert not calls
    assert json.loads(server.complete(b"propose"))["choices"][0]["message"]["content"] == "propose"
    assert calls == [b"propose"]
