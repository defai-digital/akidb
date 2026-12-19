//! Delivers twice against an in-process AkiDB-R gRPC server.

use akidb_faiss::{HnswConfig, HnswIndex};
use akidb_grpc::AkiDbService;
use akidb_proto::akidb_client::AkidbClient;
use akidb_proto::akidb_server::AkidbServer;
use akidb_proto::{DocumentChunk, GetDocumentRequest};
use akidb_storage::{IdMapping, RocksDbBackend};
use akidb_task_delivery::{DeliveryOutcome, DocumentStore, Envelope, RetrievalAdapter};
use sha2::Digest;
use std::fmt::Write as _;
use std::sync::Arc;

fn sha256_hex(text: &str) -> String {
    let digest = sha2::Sha256::digest(text.as_bytes());
    let mut out = String::with_capacity(64);
    for byte in digest {
        write!(&mut out, "{byte:02x}").unwrap();
    }
    out
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delivers_twice_against_in_process_server_with_one_document_head() {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(RocksDbBackend::open(dir.path()).unwrap());
    let mapping = Arc::new(IdMapping::new(storage, "default"));
    let index = Arc::new(HnswIndex::new(HnswConfig::new(2)).unwrap());
    let service = AkiDbService::new(index, mapping.clone(), "default");

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let incoming = tonic::transport::server::TcpIncoming::from(listener).with_nodelay(Some(true));
    let server = tokio::spawn(async move {
        tonic::transport::Server::builder()
            .add_service(AkidbServer::new(service))
            .serve_with_incoming(incoming)
            .await
            .unwrap();
    });

    let client = AkidbClient::connect(format!("http://{address}"))
        .await
        .unwrap();
    let settings_fingerprint = sha256_hex("test-settings");
    let adapter = RetrievalAdapter::new(
        client,
        "default",
        "https://akidb.example/tasks",
        settings_fingerprint.clone(),
        |envelope| {
            Ok(vec![DocumentChunk {
                vector: vec![1.0, 0.0],
                metadata: b"{}".to_vec(),
                text: format!("payload {}", envelope.payload),
            }])
        },
    );
    let envelope = Envelope {
        workspace_id: "default".into(),
        task_id: "task-1".into(),
        run_id: "run-1".into(),
        attempt_id: "attempt-1".into(),
        operation_id: "op-1".into(),
        event_id: "evt-1".into(),
        sequence: "1".into(),
        destination: "retrieval".into(),
        payload: "{}".into(),
    };

    assert_eq!(adapter.deliver(&envelope).await, DeliveryOutcome::Delivered);
    let first = adapter
        .store
        .get(GetDocumentRequest {
            collection: "default".into(),
            document_id: envelope.document_id(),
        })
        .await
        .unwrap();
    assert!(first.found);
    assert_eq!(first.document_version, envelope.envelope_sha256());
    assert_eq!(first.settings_fingerprint, settings_fingerprint);
    assert_eq!(first.chunk_count, 1);
    assert!(first.complete);

    assert_eq!(adapter.deliver(&envelope).await, DeliveryOutcome::Delivered);
    let second = adapter
        .store
        .get(GetDocumentRequest {
            collection: "default".into(),
            document_id: envelope.document_id(),
        })
        .await
        .unwrap();
    assert!(second.found);
    assert_eq!(second.revision, first.revision);
    assert_eq!(second.document_version, envelope.envelope_sha256());
    assert_eq!(second.chunk_count, 1);
    assert_eq!(mapping.load_active_vectors().unwrap().len(), 1);

    server.abort();
}
