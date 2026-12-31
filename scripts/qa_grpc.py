"""Load the canonical gRPC contract for repository qualification scripts."""

import sys
from pathlib import Path


def load_qa_grpc():
    import grpc

    proto = Path(__file__).resolve().parents[1] / "crates" / "proto" / "proto"
    sys.path.insert(0, str(proto))
    try:
        return grpc.protos_and_services("akidb.proto")
    finally:
        sys.path.remove(str(proto))
