#!/usr/bin/env python3
"""Exercise concurrent applications and live restores for a measured duration."""

import argparse
import json
import os
from pathlib import Path

from qualification import require, run_soak


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=int, default=60, help="duration of all four profiles in parallel")
    parser.add_argument("--pause-ms", type=int, default=20, help="delay after each writer operation")
    parser.add_argument("--output", type=Path, help="new JSON receipt")
    parser.add_argument("--continuous", action="store_true",
                        help="reject clock drift or a gap in any writer, reader or live restore")
    args = parser.parse_args()
    require(args.seconds > 0 and 0 <= args.pause_ms <= 1000, "invalid duration or delay")
    require(not args.output or not args.output.exists(), "receipt already exists")
    report = run_soak(args.seconds, args.pause_ms, args.continuous, os.environ.get("GITHUB_SHA"))
    if args.output:
        with args.output.open("x", encoding="utf-8") as file:
            json.dump(report, file, indent=2)
            file.write("\n")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
