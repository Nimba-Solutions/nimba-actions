"""Constrain local model output for a single compiler-reported Apex identifier."""

import json
import re
from difflib import get_close_matches


def shape(properties):
    return {"type": "object", "properties": properties, "required": list(properties), "additionalProperties": False}


def proposal_schema(prompt):
    context = prompt["context"]
    source, = context["excerpts"]
    head, blob, path = context["head"], source["originalBlob"], source["path"]
    if not all(re.fullmatch("[a-f0-9]{40}", value) for value in (head, blob)):
        return
    if not re.fullmatch(r"force-app/main/default/classes/[A-Za-z]\w{0,79}\.cls", path, re.ASCII):
        return
    fact, = [item for item in prompt["evidence"] if item["code"] == "DEPLOY_FAILED"
             and item["location"]["path"] == path and item["id"] in prompt["diagnosis"]["evidence"]]
    number, symbol = fact["location"]["line"], fact["missingSymbol"]
    if not re.fullmatch(r"[A-Za-z]\w{0,79}", symbol, re.ASCII) or source["firstLine"] != 1:
        return
    text = source["text"]
    if not 1 <= number <= source["lastLine"] or len(text) > 32768:
        return
    line = text.split("\n")[number - 1].removesuffix("\r")
    token = re.compile(r"\b" + symbol + r"\b", re.ASCII)
    if len(line) > 512 or len(token.findall(line)) != 1:
        return
    names = set(re.findall(r"\b[A-Za-z]\w{0,79}\b", text, re.ASCII)) - {symbol}
    choices = [token.sub(name, line) for name in get_close_matches(symbol, sorted(names), n=8, cutoff=0.75)]
    if not choices:
        return
    # The model chooses a correction or declines. Never ask it to transcribe hashes or whitespace.
    edit = shape({"path": {"const": path}, "originalBlob": {"const": blob},
                  "firstLine": {"const": number}, "lastLine": {"const": number},
                  "replacement": {"enum": choices}})
    return shape({"head": {"const": head}, "edits": {"type": "array", "maxItems": 1, "items": edit}})


def constrain(request, original):
    """Leave diagnosis, multi-file proposals and custom prompt formats alone."""
    try:
        message = request["messages"][-1]
        if message["role"] != "user":
            return original
        schema = proposal_schema(json.loads(message["content"]))
    except (KeyError, TypeError, ValueError, IndexError, RecursionError):
        return original
    if not schema:
        return original
    return json.dumps({**request, "response_format": {"type": "json_object", "schema": schema}}).encode()
