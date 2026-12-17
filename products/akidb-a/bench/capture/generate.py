# Licensed under the Apache License, Version 2.0.
"""Optional local MLX worker for the synthetic comparison, one JSON request per line."""

import hashlib
import json
import os
import sys
import time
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
        room = min(request["max_tokens"] - len(tokens), request["max_output"])
        text, count, reason = [], 0, "length"
        if room > 0:
            # Do not share prompt caches across groups or tasks.
            for response in stream_generate(model, tokenizer, tokens, max_tokens=room, sampler=make_sampler(temp=0)):
                text.append(response.text)
                count = response.generation_tokens
                if response.finish_reason:
                    reason = response.finish_reason
                if time.time_ns() // 1_000_000 >= request["deadline_ms"]:
                    reason = "timeout"
                    break
        emit({"text": "".join(text), "input_tokens": len(tokens), "output_tokens": count, "finish_reason": reason})


if __name__ == "__main__":
    main()
