//! Worker for scripts/qualify-upgrade.py. The same source builds against
//! both releases, using the public API shared since AkiDB-S 0.1.0.
use akidb_s::{backup, open, rusqlite, turso, Database};
use anyhow::{bail, ensure, Context, Result};
use futures_executor::block_on;
use std::{env, path::PathBuf};

const SEED: &str = "CREATE TABLE accounts(id INTEGER PRIMARY KEY, name TEXT UNIQUE);
    CREATE TABLE entries(id INTEGER PRIMARY KEY, account INTEGER REFERENCES accounts(id),
                         amount INTEGER NOT NULL, memo BLOB);
    INSERT INTO accounts VALUES(1,'東京');
    INSERT INTO entries VALUES(1,1,100,x'00FF');";
const BALANCE: &str = "SELECT sum(amount) FROM entries e JOIN accounts a ON e.account=a.id
    WHERE a.name='東京' AND ((e.id=1 AND memo=x'00FF') OR (e.id<>1 AND memo IS NULL))";
const INVALID: &str = "INSERT INTO entries VALUES(99,404,500,NULL)";

fn main() -> Result<()> {
    let mut args = env::args_os().skip(1);
    let mode = args.next().context("run scripts/qualify-upgrade.py")?;
    let mode = mode.to_str().context("invalid mode")?;
    if mode == "--version" {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    let dir = PathBuf::from(args.next().context("missing fixture directory")?);
    let (before, after, change) = match mode {
        "seed" | "interrupt" => (100, 100, None),
        "upgrade" => (100, 125, Some("INSERT INTO entries VALUES(2,1,25,NULL)")),
        "rollback" => (100, 93, Some("INSERT INTO entries VALUES(3,1,-7,NULL)")),
        "verify-upgrade" => (125, 125, None),
        "verify-rollback" => (93, 93, None),
        _ => bail!("unknown mode {mode}"),
    };
    let seed = matches!(mode, "seed" | "interrupt");
    let snapshot = seed || mode == "upgrade";
    let wal = dir.join("wal.db");
    let mvcc = dir.join("mvcc.db");
    if seed {
        ensure!(!wal.exists() && !mvcc.exists(), "expected fresh paths");
    } else {
        ensure!(wal.is_file() && mvcc.is_file(), "missing existing database");
    }
    let mut sqlite = open(wal)?;
    if seed {
        sqlite.execute_batch(SEED)?;
    }
    let balance = || sqlite.query_row(BALANCE, [], |row| row.get::<_, i64>(0));
    ensure!(balance()? == before);
    let error = sqlite.execute(INVALID, []).expect_err("orphan inserted");
    ensure!(error.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation));
    if let Some(sql) = change {
        ensure!(sqlite.execute(sql, [])? == 1);
    }
    ensure!(balance()? == after);
    if snapshot {
        backup(&sqlite, dir.join(format!("{mode}-wal.db")))?;
    }
    block_on(async {
        let db = Database::open(mvcc).await?;
        let c = db.connect().await?;
        if seed {
            c.execute_batch(SEED).await?;
        }
        let mut balance = c.prepare(BALANCE).await?;
        ensure!(balance.query_row(()).await?.get::<i64>(0)? == before);
        let error = c.execute(INVALID, ()).await.expect_err("orphan inserted");
        ensure!(matches!(error, turso::Error::Constraint(_)), "{error:?}");
        if let Some(sql) = change {
            ensure!(c.execute(sql, ()).await? == 1);
        }
        ensure!(balance.query_row(()).await?.get::<i64>(0)? == after);
        drop(balance);
        drop(c);
        if snapshot {
            db.backup(dir.join(format!("{mode}-mvcc.db"))).await?;
        }
        db.export_sqlite(dir.join(format!("{mode}.sqlite"))).await?;
        if mode == "interrupt" {
            // Exit before either transaction commits or runs its Drop handler.
            let tx = sqlite.transaction()?;
            ensure!(tx.execute("DELETE FROM entries", [])? == 1);
            db.with_transaction(async |session| {
                let deleted = session.execute("DELETE FROM entries", ()).await?;
                assert_eq!(deleted, 1);
                std::process::exit(73)
            })
            .await?;
            bail!("expected an interrupted writer");
        }
        Ok(())
    })
}
