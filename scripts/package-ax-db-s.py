#!/usr/bin/env python3
"""Package AX DB-S source or tested diagnostics from a clean release checkout."""

import argparse
import gzip
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import tomllib
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SQL = REPO / "products/ax-db-s"
sys.path.insert(0, str(SQL / "scripts"))

from qualification import require, sha256, verify_engine

TARGETS = {
    "macos-arm64": ("macos", "aarch64"),
    "linux-amd64": ("linux", "x86_64"),
    "windows-x64": ("windows", "x86_64"),
}


def checksum(path):
    with path.with_name(path.name + ".sha256").open("xb") as output:
        output.write(f"{sha256(path)}  {path.name}\n".encode())


def check_checkout(revision):
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()
    require(head == revision, "release revision changed during qualification")
    changes = subprocess.check_output(
        ["git", "status", "--porcelain", "--untracked-files=all", "--",
         "products/ax-db-s", "vendor/turso", "scripts/package-ax-db-s.py", ".cargo/config.toml", "LICENSE"],
        cwd=REPO, text=True,
    )
    require(not changes, f"unexpected release inputs\n{changes}")


def package_source(out, stem, revision):
    source = out / f"{stem}-source.tar.gz"
    # Keep Cargo.toml at the archive root for existing path consumers. Embed
    # the engine beside it and relocate only the two relative dependency paths.
    archive = subprocess.check_output(
        ["git", "archive", "--format=tar", revision, "products/ax-db-s", "vendor/turso", "LICENSE", ".cargo/config.toml"],
        cwd=REPO,
    )
    check_checkout(revision)
    with (tarfile.open(fileobj=io.BytesIO(archive)) as tracked,
          source.open("xb") as output,
          gzip.GzipFile(filename="", fileobj=output, mode="wb", mtime=0) as compressed,
          tarfile.open(fileobj=compressed, mode="w") as package):
        for member in tracked:
            if member.isdir():
                continue
            require(member.isfile(), f"unexpected archive entry {member.name}")
            data = tracked.extractfile(member).read()
            name = member.name.removeprefix("products/ax-db-s/")
            if name == "Cargo.toml":
                prefix = b'path = "../../vendor/turso/'
                require(data.count(prefix) == 2, "unexpected engine paths")
                data = data.replace(prefix, b'path = "vendor/turso/')
            elif name == "README.md":
                data = data.replace(b"](../../vendor/turso/", b"](vendor/turso/")
            member.name = f"{stem}/{name}"
            member.pax_headers = {}
            member.size = len(data)
            package.addfile(member, io.BytesIO(data))
    checksum(source)


def check_binary(binary, target):
    os_name, arch = TARGETS[target]
    expected = {
        "platform": os_name,
        "architecture": arch,
        "bundled_sqlite": True,
        "mvcc": True,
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


def verify_kit(kit, target, digest, files):
    """Run the shipped executable only after validating every archived file."""
    name = "qualification.exe" if target == "windows-x64" else "qualification"
    with tempfile.TemporaryDirectory(prefix="AX DB-S kit ") as temp:
        with zipfile.ZipFile(kit) as archive:
            require(
                sorted(archive.namelist()) == sorted([name, *files]),
                "unexpected diagnostic ZIP contents",
            )
            for file, data in files.items():
                require(archive.read(file) == data, f"diagnostic ZIP changed {file}")
            binary = Path(archive.extract(name, temp))
            require(sha256(binary) == digest, "diagnostic ZIP changed the executable")
            if target != "windows-x64":
                # Python's ZIP extractor does not restore Unix executable bits.
                mode = archive.getinfo(name).external_attr >> 16
                require(mode & 0o100, "diagnostic ZIP lacks execute permission")
                binary.chmod(0o700)
        check_binary(binary, target)
        print(f"Verified extracted {target} diagnostic {digest}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=["source", *TARGETS])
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
    check_checkout(revision)
    stem = f"ax-db-s-{version}"
    if args.target == "source":
        package_source(out, stem, revision)
        return
    if args.target == "macos-arm64":
        os.environ["MACOSX_DEPLOYMENT_TARGET"] = "27.0"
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
    check_checkout(revision)
    results.update(
        commit=revision, version=version, target=args.target, binary_sha256=digest
    )
    kit = out / f"{stem}-{args.target}.zip"
    command = (
        r".\qualification.exe" if args.target == "windows-x64" else "./qualification"
    )
    instructions = f"""# AX DB-S {version} diagnostics for {args.target}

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
suite are in the [{stem} source](https://github.com/defai-digital/ax-db/tree/{revision}/products/ax-db-s).
"""
    files = {
        "LICENSE": (REPO / "LICENSE").read_bytes(),
        "TURSO-LICENSE.md": (REPO / "vendor/turso/LICENSE.md").read_bytes(),
        "TURSO-NOTICE.md": (REPO / "vendor/turso/NOTICE.md").read_bytes(),
        "RUN.md": instructions.encode(),
        "qualification.json": (json.dumps(results, indent=2) + "\n").encode(),
    }
    sums = [f"{digest}  {binary.name}\n"]
    sums.extend(
        f"{hashlib.sha256(data).hexdigest()}  {name}\n" for name, data in files.items()
    )
    files["SHA256SUMS"] = "".join(sums).encode()
    with zipfile.ZipFile(kit, "x", zipfile.ZIP_DEFLATED) as archive:
        archive.write(binary, binary.name)
        for name, data in files.items():
            archive.writestr(name, data)
    verify_kit(kit, args.target, digest, files)
    check_checkout(revision)
    checksum(kit)
    if args.target == "linux-amd64":
        package_source(out, stem, revision)


if __name__ == "__main__":
    main()
