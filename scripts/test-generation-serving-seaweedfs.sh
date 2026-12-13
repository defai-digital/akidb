#!/usr/bin/env bash
# Real SeaweedFS + gRPC + restart/rollback gate for the Phase 2 preview.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PYTHON="${AKIDB_QA_PYTHON:-$ROOT/sdks/python/.venv/bin/python}"
SEAWEEDFS_IMAGE="${AKIDB_SEAWEEDFS_IMAGE:-chrislusf/seaweedfs:4.47}"
CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/akidb-generation-qa-target}"
SERVER_BIN="${AKIDB_SERVER_BIN:-$CARGO_TARGET_DIR/debug/akidb-server}"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/akidb-generation-qa.XXXXXX")"
SEAWEEDFS_CONTAINER="akidb-generation-seaweedfs-$$"
SEAWEEDFS_ACCESS_KEY="generationqa"
SEAWEEDFS_SECRET_KEY="$(openssl rand -hex 24)"
AKIDB_AUTH_TOKEN="data-$(openssl rand -hex 24)"
AKIDB_GENERATION_CONTROL_TOKEN="control-$(openssl rand -hex 24)"
export AKIDB_AUTH_TOKEN
export AKIDB_GENERATION_CONTROL_TOKEN
SERVER_PID=""

cleanup() {
  if [[ -n "$SERVER_PID" ]]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  docker rm --force --volumes "$SEAWEEDFS_CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

for command in docker curl openssl; do
  if ! command -v "$command" >/dev/null 2>&1; then
    echo "ERROR: required command is missing: $command" >&2
    exit 1
  fi
done
if [[ ! -x "$PYTHON" ]]; then
  echo "ERROR: Python SDK environment is missing: $PYTHON" >&2
  echo 'Run: (cd sdks/python && python -m venv .venv && .venv/bin/pip install -e ".[dev]")' >&2
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "ERROR: Docker daemon is unavailable" >&2
  exit 1
fi

if [[ -z "${AKIDB_SERVER_BIN:-}" ]]; then
  (
    cd "$ROOT"
    CARGO_TARGET_DIR="$CARGO_TARGET_DIR" \
      cargo build -p akidb-server --features generation-s3
  )
fi

# SeaweedFS must start with a complete credentials file. Stream it into
# private tmpfs so Docker never records the key in its arguments or environment.
docker run --detach --pull=missing \
  --name "$SEAWEEDFS_CONTAINER" \
  --user 1000:1000 \
  --publish 127.0.0.1::8333 \
  --tmpfs /run/akidb-qa:rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=0700 \
  --entrypoint /bin/sh \
  "$SEAWEEDFS_IMAGE" \
  -c 'until test -s /run/akidb-qa/s3.json; do sleep 0.1; done
      exec weed server -filer -s3 -dir=/data -ip.bind=0.0.0.0 -s3.port=8333 \
        -volume.max=0 -master.volumeSizeLimitMB=256 -s3.config=/run/akidb-qa/s3.json' >/dev/null

printf '{"identities":[{"name":"generation-qa","credentials":[{"accessKey":"%s","secretKey":"%s"}],"actions":["Admin","Read","Write","List","Tagging"]}]}' \
  "$SEAWEEDFS_ACCESS_KEY" "$SEAWEEDFS_SECRET_KEY" |
  docker exec -i "$SEAWEEDFS_CONTAINER" /bin/sh -ec \
    'umask 077; cd /run/akidb-qa; cat > s3.tmp; mv s3.tmp s3.json'

SEAWEEDFS_PORT="$(docker port "$SEAWEEDFS_CONTAINER" 8333/tcp | awk -F: 'NR == 1 {print $NF}')"
if [[ -z "$SEAWEEDFS_PORT" ]]; then
  echo "ERROR: failed to resolve the SeaweedFS test port" >&2
  exit 1
fi
SEAWEEDFS_ENDPOINT="http://127.0.0.1:$SEAWEEDFS_PORT"
for _ in $(seq 1 60); do
  if curl --fail --silent "$SEAWEEDFS_ENDPOINT/healthz" >/dev/null; then
    break
  fi
  sleep 0.5
done
curl --fail --silent "$SEAWEEDFS_ENDPOINT/healthz" >/dev/null

"$PYTHON" "$ROOT/scripts/qa_generation_serving.py" prepare \
  --output "$TMP_DIR/artifacts" \
  --seaweedfs-endpoint "127.0.0.1:$SEAWEEDFS_PORT"

s3_curl() {
  printf 'user = "%s:%s"\n' "$SEAWEEDFS_ACCESS_KEY" "$SEAWEEDFS_SECRET_KEY" |
    curl --config - --fail --silent --show-error \
      --aws-sigv4 "aws:amz:us-east-1:s3" "$@"
}

s3_curl --request PUT "$SEAWEEDFS_ENDPOINT/knowledge"
for suffix in a b; do
  bundle="$TMP_DIR/artifacts/bundle-$suffix.ndjson"
  digest="$(openssl dgst -sha256 "$bundle" | awk '{print $NF}')"
  s3_curl --upload-file "$bundle" \
    "$SEAWEEDFS_ENDPOINT/knowledge/generations/$digest/bundle-$suffix.ndjson"
done

GRPC_PORT="$(
  "$PYTHON" -c \
    'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
)"
ADDRESS="127.0.0.1:$GRPC_PORT"
CONFIG="$TMP_DIR/artifacts/akidb.toml"
SNAPSHOT="$TMP_DIR/generation-a-snapshot.json"
if [[ "$(<"$CONFIG")" == *"$SEAWEEDFS_SECRET_KEY"* ]]; then
  echo "ERROR: SeaweedFS credential persisted in the QA configuration" >&2
  exit 1
fi

# The fixture keys are alphanumeric. Fill in only the SeaweedFS fields in
# the stream sent to this server, keeping the saved TOML credential-free.
server_config() {
  QA_ACCESS="$SEAWEEDFS_ACCESS_KEY" QA_SECRET="$SEAWEEDFS_SECRET_KEY" awk '
    /^\[/ { storage = ($0 == "[storage.seaweedfs]") }
    storage && $1 == "access_key" { $3 = "\"" ENVIRON["QA_ACCESS"] "\"" }
    storage && $1 == "secret_key" { $3 = "\"" ENVIRON["QA_SECRET"] "\"" }
    { print }
  ' "$CONFIG"
}

start_server() {
  local log_file="$1"
  "$SERVER_BIN" \
    --config /dev/stdin \
    --listen "$ADDRESS" \
    --metrics-addr 127.0.0.1:0 \
    --log-level info < <(server_config) >"$log_file" 2>&1 &
  SERVER_PID="$!"
}

stop_server() {
  kill "$SERVER_PID"
  wait "$SERVER_PID" 2>/dev/null || true
  SERVER_PID=""
}

start_server "$TMP_DIR/server-before-restart.log"
"$PYTHON" "$ROOT/scripts/qa_generation_serving.py" exercise \
  --phase initial \
  --address "$ADDRESS" \
  --artifacts "$TMP_DIR/artifacts" \
  --snapshot "$SNAPSHOT"
stop_server

start_server "$TMP_DIR/server-after-restart.log"
"$PYTHON" "$ROOT/scripts/qa_generation_serving.py" exercise \
  --phase after-restart \
  --address "$ADDRESS" \
  --artifacts "$TMP_DIR/artifacts" \
  --snapshot "$SNAPSHOT"
stop_server

echo "PASS: immutable SeaweedFS publication, atomic cutover, restart recovery, and rollback"
