#!/usr/bin/env python3
"""Run a native AX DB soak or verify the eight original release reports offline."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import platform
import re
import signal
import subprocess
import sys
import tomllib
from datetime import datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SQL = ROOT / "products/ax-db-s"
ANALYTICS = ROOT / "products/ax-db-a"
sys.path.insert(0, str(SQL / "scripts"))
from qualification import (  # noqa: E402
    require,
    run_soak,
    sha256,
    source_hash,
    turso_sources,
    validate_soak,
)

RELEASE_HOURS = 4
EXTENDED_HOURS = 24
RELEASE_SECONDS = RELEASE_HOURS * 3600
EXTENDED_SECONDS = EXTENDED_HOURS * 3600
# Keep the existing Node and native archive target names.
HOSTS = {
    "macos-arm64": ("Darwin", "arm64", "macos", "aarch64"),
    "linux-amd64": ("Linux", "x86_64", "linux", "x86_64"),
    "windows-x64": ("Windows", "AMD64", "windows", "x86_64"),
}
NODE_TARGETS = {
    "macos-arm64": "darwin-arm64",
    "linux-amd64": "linux-x64",
    "windows-x64": "win32-x64",
}
TARGETS = {
    "akidb-a": tuple(NODE_TARGETS.values()),
    "akidb-s": tuple(HOSTS),
    "akidb-r": ("macos-arm64", "linux-amd64"),
}
SQL_INPUTS = ("products/ax-db-s/Cargo.toml", "products/ax-db-s/build.rs",
              "products/ax-db-s/src", "products/ax-db-s/proto")
INPUTS = {
    "akidb-a": ("products/ax-db-a",),
    "akidb-s": (*SQL_INPUTS, "vendor/turso", "products/ax-db-s/Cargo.lock", "products/ax-db-s/examples",
                "products/ax-db-s/scripts", "products/ax-db-s/tests", "rust-toolchain.toml"),
    "akidb-r": (*SQL_INPUTS, "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "crates", "config",
                "scripts/qa_adoption.py",
                "scripts/qa_retrieval_soak.py", "scripts/qa_grpc.py",
                "scripts/requirements-qa-grpc.txt", "products/ax-db-s/scripts/qualification.py"),
}


def versions() -> dict[str, str]:
    return {
        "akidb-a": json.loads((ANALYTICS / "package.json").read_bytes())["version"],
        "akidb-s": tomllib.loads((SQL / "Cargo.toml").read_text("utf-8"))["package"]["version"],
        "akidb-r": tomllib.loads((ROOT / "Cargo.toml").read_text("utf-8"))["workspace"]["package"]["version"],
    }


def git(*args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True, timeout=60).strip()


def check_source(product: str, commit: str) -> None:
    # Reviewed receipts are added after the measurement. Only allow the
    # measured revision or a descendant with identical qualification inputs.
    require(re.fullmatch("[0-9a-f]{40}", commit), "invalid candidate revision")
    paths = (*INPUTS[product], "scripts/release_soak.py")
    git("merge-base", "--is-ancestor", commit, "HEAD")
    require(not git("diff", "--name-only", commit, "HEAD", "--", *paths),
            f"{product} release inputs changed since {commit}")
    require(not git("status", "--porcelain", "--untracked-files=all", "--", *paths),
            f"{product} qualification requires a clean checkout")


def host_target(product: str) -> str:
    host = platform.system(), platform.machine()
    for target, identity in HOSTS.items():
        if host == identity[:2]:
            if product == "akidb-a":
                return NODE_TARGETS[target]
            if target in TARGETS[product]:
                return target
    raise RuntimeError(f"unsupported {product} host {host}")


def os_version() -> str:
    if sys.platform == "darwin":
        return platform.mac_ver()[0]
    if sys.platform == "linux":
        release = platform.freedesktop_os_release()
        return f"{release['ID']} {release['VERSION_ID']}"
    return platform.version()


def check_platform(product: str, target: str, version: str, cpu: str = "") -> None:
    if target == "macos-arm64":
        require(re.fullmatch(r"\d+(?:\.\d+){1,2}", version), "missing macOS version")
        major = int(version.split(".")[0])
        require(major == 26 if product == "akidb-r" else major >= 26,
                f"unsupported {product} macOS version {version}")
        if product == "akidb-r":
            chip = re.match(r"Apple M(\d+)\b", cpu)
            require(chip and int(chip[1]) >= 2, "AX DB-R requires Apple M2 or newer")
    elif target == "linux-amd64":
        if product == "akidb-s":
            require(version == "ubuntu 24.04", "AX DB-S requires Ubuntu 24.04")
            return
        match = re.fullmatch(r"ubuntu (\d+)\.(\d+)", version)
        require(match and tuple(map(int, match.groups())) >= (24, 4), "Ubuntu 24.04+ required")
    elif target == "windows-x64" and product == "akidb-s":
        require(re.fullmatch(r"\d+\.\d+\.\d+", version), "missing Windows version")
    else:
        raise RuntimeError(f"unsupported {product} target {target}")


def check_retrieval(result: dict, seconds: int, wall: float) -> None:
    for field in ("waves", "probes", "upserts", "deletes", "isolation_checks", "vector_searches",
                  "bm25_packs", "graph_packs", "peak_rss_kib", "peak_data_bytes"):
        require(type(result[field]) is int and result[field] > 0, f"invalid {field}")
    waves, probes = result["waves"], result["probes"]
    elapsed, gap = result["elapsed_seconds"], result["max_wave_gap_seconds"]
    drift = result["max_clock_drift_seconds"]
    require(type(drift) in (int, float) and 0 <= drift < 5 and abs(wall - elapsed) <= drift + 1e-6,
            "invalid clock drift")
    require(type(gap) in (int, float) and 0 < gap < 30 and elapsed <= waves * gap + 1e-6,
            "retrieval gap or insufficient waves")
    require((waves - 1) * 0.25 <= elapsed + 0.01 and waves >= 2, "invalid wave cadence")
    require(max(1, seconds // 60) <= probes <= math.floor(elapsed / 60) + 1,
            "missing or extra mutation probes")
    require(result["upserts"] == probes * 2 and result["deletes"] == probes,
            "mutation coverage mismatch")
    require(result["isolation_checks"] == result["vector_searches"] == waves * 2
            and result["bm25_packs"] == ((waves + 1) // 2) * 2
            and result["graph_packs"] == (waves // 2) * 2, "retrieval coverage mismatch")
    latency = [result["wave_ms"][key] for key in ("p50", "p95", "p99", "max")]
    require(all(type(t) is int and t > 0 for t in latency)
            and latency == sorted(latency) and latency[-1] <= math.ceil(gap * 1000),
            "invalid wave latency")
    require(result["reopened"] is True, "missing reopen verification")


def check_native(report: dict, product: str, target: str, version: str, seconds: int) -> None:
    qualified = seconds in (RELEASE_SECONDS, EXTENDED_SECONDS)
    require(report["schema"] == f"{product}.soak.v1"
            and report["completed_4h"] is (seconds == RELEASE_SECONDS)
            and report["completed_24h"] is (seconds == EXTENDED_SECONDS),
            "wrong report type or incomplete duration")
    modes = (run_mode(seconds // 3600),) if qualified else ("trial", "smoke")
    require(report["verified"] is True and report["mode"] in modes,
            "unverified or wrong qualification mode")
    require(type(report["requested_seconds"]) is int and report["requested_seconds"] == seconds,
            "wrong requested duration")
    system, machine, rust_os, rust_arch = HOSTS[target]
    require((report["system"], report["architecture"]) == (system, machine),
            "report does not match target")
    if qualified:
        check_platform(product, target, report["os_version"], report.get("cpu", ""))
        check_source(product, report["commit"])
    build = report["build"]
    lock = (SQL if product == "akidb-s" else ROOT) / "Cargo.lock"
    require(build["version"] == version and build["lock_sha256"] == sha256(lock),
            "wrong version or lockfile")
    require(re.fullmatch("[0-9a-f]{64}", build["executable_sha256"]), "invalid binary digest")
    start, end = (datetime.fromisoformat(report[k]) for k in ("started_utc", "finished_utc"))
    require(start.utcoffset() == end.utcoffset() == timedelta(0), "UTC timestamps required")
    wall = (end - start).total_seconds()
    elapsed = report["elapsed_seconds"]
    require(type(elapsed) in (int, float) and seconds <= elapsed <= seconds + 180
            and wall >= seconds and abs(elapsed - wall) < 5, "short or discontinuous run")
    if product == "akidb-s":
        require(report["source_sha256"] == source_hash(SQL / "scripts/qualify-soak.py")
                and build["turso_sources"] == turso_sources(lock), "SQL inputs changed")
        workload = report["workload"]
        require((workload["platform"], workload["architecture"]) == (rust_os, rust_arch),
                "SQL binary target mismatch")
        require(report["continuous"] is True, "missing SQL continuity checks")
        validate_soak(workload, version, seconds, 20, elapsed, continuous=True)
    else:
        check_retrieval(report, seconds, wall)


def verify(evidence: Path, hours: int = RELEASE_HOURS) -> dict:
    require(hours in (RELEASE_HOURS, EXTENDED_HOURS), "expected a 4-hour or 24-hour matrix")
    seconds = hours * 3600
    selected = versions()
    paths = {
        product: [evidence / product / selected[product] / f"{target}.json" for target in targets]
        for product, targets in TARGETS.items()
    }
    missing = [str(path) for files in paths.values() for path in files if not path.is_file()]
    require(not missing, f"missing {hours}-hour evidence\n" + "\n".join(missing))
    digests = {}
    for product, files in paths.items():
        for target, path in zip(TARGETS[product], files):
            require(not path.is_symlink() and 0 < path.stat().st_size <= 1024 * 1024,
                    f"invalid evidence file {path}")
            raw = path.read_bytes()
            if product != "akidb-a":
                check_native(json.loads(raw), product, target, selected[product], seconds)
            digests[f"{product}/{target}"] = hashlib.sha256(raw).hexdigest()
    # Reuse the SDK's full duration and pinned DuckDB checks, never --inspect.
    analytics = json.loads(subprocess.check_output(
        ["node", ANALYTICS / "scripts/qualify-soak.mjs", "--hours", str(hours), *paths["akidb-a"]], timeout=60))
    require(analytics["platform_durations_verified"] is True and analytics["duration_hours"] == hours,
            "analytics qualification failed")
    require([(row["platform"], row["sha256"]) for row in analytics["reports"]] == [
        (target, digests[f"akidb-a/{target}"]) for target in TARGETS["akidb-a"]
    ], "misnamed analytics reports")
    return {"duration_seconds": seconds, "versions": selected, "report_sha256": digests}


def build_retrieval() -> Path:
    env = dict(os.environ)
    if sys.platform == "darwin":
        env["MACOSX_DEPLOYMENT_TARGET"] = "26.0"
    else:
        env["CXXFLAGS"] = env.get("CXXFLAGS", "") + " -include cstdint"
    output = subprocess.check_output(
        ["cargo", "build", "--locked", "--release", "-p", "ax-db-cli", "--bin", "ax-db",
         "--message-format=json-render-diagnostics"], cwd=ROOT, env=env, timeout=3600)
    binary, = (Path(row["executable"]) for row in map(json.loads, output.splitlines())
               if row.get("executable") and row["target"]["name"] == "ax-db")
    return binary


def run_mode(hours: int | None) -> str:
    if hours is None:
        return "smoke"
    if hours == RELEASE_HOURS:
        return "candidate-4h"
    if hours == EXTENDED_HOURS:
        return "extended-24h"
    return "trial"


def run_analytics(attempt: Path, target: str, seconds: int, hours: int | None) -> bytes:
    duration = ["--hours", str(hours)] if hours else ["--seconds", str(seconds)]
    command = ["node", ANALYTICS / "scripts/run-soak.mjs", *duration, "--output", attempt]
    with subprocess.Popen(command, cwd=ANALYTICS) as process:
        try:
            if process.wait(timeout=seconds + 180):
                raise RuntimeError(f"analytics workload failed, see {attempt / 'soak.log'}")
        except (KeyboardInterrupt, subprocess.TimeoutExpired):
            if process.poll() is None:
                if sys.platform == "win32":
                    # Terminating the Node runner directly leaves its workload alive.
                    try:
                        subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                                       check=True, timeout=15)
                    except (OSError, subprocess.SubprocessError) as error:
                        if process.poll() is None:
                            print(f"Failed to stop the analytics process tree: {error}",
                                  file=sys.stderr)
                            process.kill()
                else:
                    # Let the runner forward SIGTERM to its detached workload.
                    process.terminate()
                    try:
                        process.wait(timeout=15)
                    except subprocess.TimeoutExpired:
                        process.kill()
            raise
    receipt = (attempt / "soak.json").read_bytes()
    inspection, = json.loads((attempt / "inspection.json").read_bytes())["reports"]
    require(inspection["platform"] == target
            and inspection["completed_4h"] is (seconds == RELEASE_SECONDS)
            and inspection["completed_24h"] is (seconds == EXTENDED_SECONDS)
            and inspection["mode"] == run_mode(hours)
            and json.loads(receipt)["requested_ms"] == seconds * 1000
            and inspection["sha256"] == hashlib.sha256(receipt).hexdigest()
            and inspection["pinned_engine"] is True, "unexpected analytics report")
    return receipt


def run(args) -> Path:
    product = args.product
    target = host_target(product)
    version = versions()[product]
    seconds = args.hours * 3600 if args.hours else args.seconds
    qualified = seconds in (RELEASE_SECONDS, EXTENDED_SECONDS)
    commit = git("rev-parse", "HEAD")
    cpu = ""
    if product == "akidb-r" and target == "macos-arm64":
        cpu = subprocess.check_output(
            ["/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string"], text=True, timeout=5,
        ).strip()
    if qualified:
        check_source(product, commit)
        if product != "akidb-a":
            check_platform(product, target, os_version(), cpu)
    destination = args.output.resolve() / product / version
    destination.mkdir(parents=True, exist_ok=True)
    path = destination / f"{target}.json"
    attempt = destination / f"{target}.run"
    require(not path.exists() and not attempt.exists(), "choose a fresh output directory")
    print(f"Progress log {attempt / 'soak.log'}", file=sys.stderr, flush=True)
    if product == "akidb-a":
        receipt = run_analytics(attempt, target, seconds, args.hours)
    else:
        attempt.mkdir(mode=0o700)
        with (attempt / "soak.log").open("x", encoding="utf-8") as log:
            if product == "akidb-s":
                report = run_soak(seconds, 20, True, commit, log)
            else:
                from qa_retrieval_soak import run as run_retrieval

                binary = args.binary.resolve(strict=True) if args.binary else build_retrieval()
                identity = subprocess.check_output([binary, "--version"], text=True, timeout=10)
                accepted = {f"{name} {version}" for name in ("ax-db", "ax-db-r", "akidb")}
                require(identity.strip() in accepted, "wrong AX DB-R executable")
                digest = sha256(binary)
                report = run_retrieval(binary, seconds, log)
                require(sha256(binary) == digest, "AX DB-R executable changed")
                if cpu:
                    report["cpu"] = cpu
                report.update(commit=commit, system=platform.system(), architecture=platform.machine(),
                              build={"version": version, "executable_sha256": digest,
                                     "lock_sha256": sha256(ROOT / "Cargo.lock")})
        report.update(schema=f"{product}.soak.v1", os_version=os_version(),
                      mode=run_mode(args.hours), verified=True,
                      requested_seconds=seconds, completed_4h=seconds == RELEASE_SECONDS,
                      completed_24h=seconds == EXTENDED_SECONDS)
        check_native(report, product, target, version, seconds)
        receipt = (json.dumps(report, indent=2, allow_nan=False) + "\n").encode()
    if qualified:
        check_source(product, commit)
    with path.open("xb") as output:
        output.write(receipt)
    return path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    measure = commands.add_parser("run", help="exercise one product on the current native host")
    product_names = {f"ax-db-{product[-1]}": product for product in TARGETS}
    measure.add_argument("product", choices=(*product_names, *TARGETS))
    measure.add_argument("--output", type=Path, required=True, help="fresh evidence root")
    duration = measure.add_mutually_exclusive_group(required=True)
    duration.add_argument("--hours", type=int, choices=range(1, EXTENDED_HOURS + 1),
                          help="4 for release qualification, 24 for extended testing")
    duration.add_argument("--seconds", type=int, help="smoke only, from 1 to 3600")
    measure.add_argument("--binary", type=Path, help="prebuilt AX DB-R executable for smoke only")
    gate = commands.add_parser("verify", help="verify a complete native duration matrix")
    gate.add_argument("--hours", type=int, choices=(RELEASE_HOURS, EXTENDED_HOURS), default=RELEASE_HOURS,
                      help="4-hour release matrix (default) or 24-hour extended matrix")
    gate.add_argument("--evidence", type=Path, default=ROOT / "docs/quality/evidence")
    args = parser.parse_args()
    if args.command == "verify":
        print(json.dumps(verify(args.evidence.resolve(), args.hours), indent=2))
        return
    args.product = product_names.get(args.product, args.product)
    if args.seconds is not None and not 1 <= args.seconds <= 3600:
        parser.error("--seconds must be between 1 and 3600")
    if args.binary and (args.product != "akidb-r" or not args.seconds):
        parser.error("--binary is only available for AX DB-R smoke checks")
    print(json.dumps({"receipt": str(run(args)), "completed_4h": args.hours == RELEASE_HOURS,
                      "completed_24h": args.hours == EXTENDED_HOURS}))


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        main()
    except KeyboardInterrupt:
        sys.exit("release soak interrupted")
    except (OSError, ValueError, TypeError, KeyError, OverflowError, RuntimeError,
            subprocess.SubprocessError) as exc:
        sys.exit(f"release soak failed: {exc}")
