#!/usr/bin/env python3
"""Test and package AkiDB-S diagnostics from a clean release checkout."""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import tomllib
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SQL = REPO / "products/akidb-s"
sys.path.insert(0, str(SQL / "scripts"))

from qualification import require, sha256, verify_engine

TARGETS = {
    "macos-arm64": ("macos", "aarch64"),
    "linux-amd64": ("linux", "x86_64"),
    "windows-x64": ("windows", "x86_64"),
}


def checksum(path):
    path.with_name(path.name + ".sha256").write_bytes(
        f"{sha256(path)}  {path.name}\n".encode()
    )


def check_binary(binary, target):
    os_name, arch = TARGETS[target]
    expected = {
        "platform": os_name,
        "architecture": arch,
        "bundled_sqlite": True,
        "turso_preview": True,
        "fullfsync": 0 if os_name == "macos" else None,
    }
    cli = os.environ.get("AKIDB_S_SQLITE3") or shutil.which("sqlite3")
    require(cli, "stock sqlite3 is required")
    results = {
        "sqlite_cli": subprocess.check_output([cli, "-version"], text=True).strip()
    }
    for engine in ("sqlite", "turso"):

        def invoke(*args, engine=engine):
            with tempfile.TemporaryDirectory(prefix="AkiDB-S O'Brien 測試 ") as temp:
                env = dict(
                    os.environ, AKIDB_S_SQLITE3=cli, TMPDIR=temp, TMP=temp, TEMP=temp
                )
                data = subprocess.check_output(
                    [binary, engine, *args], cwd=temp, env=env, timeout=120
                )
                require(
                    not any(Path(temp).iterdir()),
                    f"{engine} {args} left temporary files",
                )
                return json.loads(data)

        print(f"Checking {target} {engine}", flush=True)
        results[engine] = verify_engine(engine, invoke, expected, cycles=5)
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=TARGETS)
    parser.add_argument("--output", type=Path, default=REPO / "dist")
    args = parser.parse_args()
    out = args.output.resolve()
    out.mkdir(parents=True, exist_ok=True)
    version = tomllib.loads((SQL / "Cargo.toml").read_text())["package"]["version"]
    revision = subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=REPO, text=True
    ).strip()
    require(
        revision == os.environ.get("GITHUB_SHA", revision),
        "unexpected release revision",
    )
    subprocess.run(
        ["git", "diff", "--exit-code", "HEAD", "--", "products/akidb-s", "LICENSE"],
        cwd=REPO,
        check=True,
    )
    build = subprocess.check_output(
        [
            "cargo",
            "build",
            "--release",
            "--locked",
            "--example",
            "qualification",
            "--message-format=json",
        ],
        cwd=SQL,
        text=True,
    )
    (binary,) = (
        Path(item["executable"])
        for item in map(json.loads, build.splitlines())
        if item.get("executable") and item["target"]["name"] == "qualification"
    )
    digest = sha256(binary)
    results = check_binary(binary, args.target)
    require(sha256(binary) == digest, "binary changed during qualification")
    results.update(
        commit=revision, version=version, target=args.target, binary_sha256=digest
    )
    stem = f"akidb-s-{version}"
    kit = out / f"{stem}-{args.target}.zip"
    command = (
        r".\qualification.exe" if args.target == "windows-x64" else "./qualification"
    )
    instructions = f"""# AkiDB-S {version} diagnostics for {args.target}

This utility runs the default SQLite WAL and Turso MVCC probes on disposable
local files. Install stock `sqlite3` on PATH for the interoperability checks.
In the extracted directory run the following commands.

```
{command} sqlite probe
{command} turso probe
{command} sqlite recover committed
{command} turso recover committed
```

Recovery tests forcibly stop a child process. The SQLite probe opens its
working file with the stock CLI. For Turso, expect the stock CLI to reject
the native file and to accept the exported SQLite snapshot.

See `qualification.json` for results for this executable, including all four
recovery phases and the four-writer checks. The Rust library and full test
suite are in the [{stem} source](https://github.com/defai-digital/akidb/tree/{revision}/products/akidb-s).
"""
    files = {
        "LICENSE": (REPO / "LICENSE").read_bytes(),
        "RUN.md": instructions.encode(),
        "qualification.json": (json.dumps(results, indent=2) + "\n").encode(),
    }
    sums = [f"{digest}  {binary.name}\n"]
    sums.extend(
        f"{hashlib.sha256(data).hexdigest()}  {name}\n" for name, data in files.items()
    )
    with zipfile.ZipFile(kit, "x", zipfile.ZIP_DEFLATED) as archive:
        archive.write(binary, binary.name)
        for name, data in files.items():
            archive.writestr(name, data)
        archive.writestr("SHA256SUMS", "".join(sums))
    checksum(kit)
    if args.target == "linux-amd64":
        source = out / f"{stem}-source.tar.gz"
        subprocess.run(
            [
                "git",
                "archive",
                "--format=tar.gz",
                f"--prefix={stem}/",
                "--add-file=LICENSE",
                f"--output={source}",
                f"{revision}:products/akidb-s",
            ],
            cwd=REPO,
            check=True,
        )
        checksum(source)


if __name__ == "__main__":
    main()
