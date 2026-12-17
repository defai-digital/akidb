# Licensed under the Apache License, Version 2.0.
"""Optional local MLX worker for the synthetic comparison, one JSON request per line."""

import hashlib
import json
import os
import sys
import time
from contextlib import closing
from importlib import metadata
from pathlib import Path

os.environ["HF_HUB_OFFLINE"] = os.environ["TRANSFORMERS_OFFLINE"] = "1"


def emit(value):
    print(json.dumps(value, separators=(",", ":")), flush=True)


def manifest(directory):
    files = {}
    for path in sorted(directory.rglob("*")):
        if path.is_file():
            with path.open("rb") as source:
                files[path.relative_to(directory).as_posix()] = hashlib.file_digest(source, "sha256").hexdigest()
    revision = hashlib.sha256(json.dumps(files, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {"model_revision": revision, "files": files}


def completion(responses, deadline_ms, json_stop):
    """Stop on a complete outer object, even when a token spans its boundary."""
    text, count, reason = "", 0, "length"
    decoder = json.JSONDecoder()
    for response in responses:
        text += response.text
        count = response.generation_tokens
        reason = response.finish_reason or reason
        if time.time_ns() // 1_000_000 >= deadline_ms:
            return text, count, "timeout"
        if json_stop and "}" in response.text and text.lstrip().startswith("{"):
            candidate = text.lstrip()
            try:
                _, end = decoder.raw_decode(candidate)
            except (ValueError, RecursionError):
                continue
            # The model pays for the entire token. No prefix repair, field
            # substitution or search for a second object is permitted.
            return candidate[:end], count, "stop"
    return text, count, reason


def generate(request, tokens, stream):
    room = min(request["max_tokens"] - len(tokens), request["max_output"])
    if room <= 0:
        # Tokenization alone does not submit the prompt to the model.
        return {"text": "", "input_tokens": 0, "output_tokens": 0, "finish_reason": "length"}
    with closing(stream(room)) as responses:
        text, count, reason = completion(responses, request["deadline_ms"], request["json_stop"])
    return {"text": text, "input_tokens": len(tokens), "output_tokens": count, "finish_reason": reason}


def main():
    folder = Path(sys.argv[1]).resolve(strict=True)
    if not all((folder / name).is_file() for name in ("config.json", "tokenizer.json", "model.safetensors")):
        raise SystemExit("Expected a local MLX model directory.")
    from mlx_lm import load, stream_generate
    from mlx_lm.sample_utils import make_sampler

    model_info = manifest(folder)
    model, tokenizer = load(str(folder), tokenizer_config={"trust_remote_code": False}, trust_remote_code=False)
    versions = {name: metadata.version(name) for name in ("mlx", "mlx-lm", "transformers")}
    emit({**model_info, "versions": {**versions, "python": sys.version.split()[0]}})

    for line in sys.stdin:
        request = json.loads(line)
        tokens = tokenizer.apply_chat_template(
            request["messages"], tokenize=True, add_generation_prompt=True, enable_thinking=False
        )
        if hasattr(tokens, "input_ids"):
            tokens = tokens.input_ids
        # Do not share prompt caches across groups or tasks.
        emit(generate(request, tokens, lambda room: stream_generate(
            model, tokenizer, tokens, max_tokens=room, sampler=make_sampler(temp=0)
        )))


if __name__ == "__main__":
    main()
