# Deployment Assets

This directory contains deployment manifests, templates, and scripts.

- `compose/` - Docker Compose stacks and monitoring dashboards.
- `docker/` - Dockerfiles for AX DB services.
- `grafana/` - standalone monitoring dashboards.
- `ansible/` - checksum-pinned Linux AMD64 cluster qualification, WireGuard
  overlay, rolling deployment, verification, and rollback for the independent
  multi-shard lab. It is not the PostgreSQL-led full-replica HA design.

Compiled binaries are build artifacts and are not tracked in git. Build them
under `target/` for development. Cluster deployments consume one immutable CI
archive; see [`ansible/README.md`](ansible/README.md).

The accepted knowledge-serving topology and the boundary between full replicas
and shards are documented in
[`docs/architecture/knowledge-serving.md`](../docs/architecture/knowledge-serving.md).

## Use published AX DB-R images

The default Compose file builds from source. On Linux AMD64, add the GHCR
overlay to pull the [server and coordinator](../docs/platform/INSTALL.md#ax-db-r-container-images)
while preserving service discovery and the server data volume. Run from the
repository root with Docker Compose supporting `!reset`.

```sh
cd deploy/compose
docker compose -f docker-compose.yml -f docker-compose.ghcr.yml config --images akidb-server akidb-coordinator
docker compose -f docker-compose.yml -f docker-compose.ghcr.yml up --pull always -d akidb-server akidb-coordinator
```

Both services default to `main`. To select a particular build, export
`AX_DB_IMAGE_TAG` with a short commit tag available on both packages before
running the commands. Use the same Compose files for subsequent updates.
