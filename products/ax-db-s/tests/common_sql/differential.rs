//! Replay the same generated batches against SQLite and the MVCC API.
use super::{block_on, ensure, open, rusqlite, turso, Context, Database, Result, Session};

const SCHEMA: &str = "
    CREATE TABLE items(id INTEGER PRIMARY KEY, sku TEXT UNIQUE COLLATE NOCASE,
        qty INTEGER NOT NULL DEFAULT 1 CHECK(qty>=0), dept INTEGER, note TEXT);
    CREATE INDEX category ON items(dept,qty DESC);
    CREATE TABLE ledger(line INTEGER PRIMARY KEY, id INTEGER, change TEXT);
    CREATE TRIGGER made AFTER INSERT ON items
        BEGIN INSERT INTO ledger(id,change) VALUES(new.id,'new'); END;
    CREATE TRIGGER edited AFTER UPDATE ON items
        BEGIN INSERT INTO ledger(id,change) VALUES(new.id,'upd'); END;
    CREATE TRIGGER gone AFTER DELETE ON items
        BEGIN INSERT INTO ledger(id,change) VALUES(old.id,'del'); END;
    CREATE VIEW active AS SELECT id,sku FROM items WHERE qty>0;";

// Stable across platforms and builds. A failing seed and step reproduce
// the same statements without relying on an external random generator.
fn batch(state: &mut u64) -> Vec<String> {
    let mut draw = |bound: u64| {
        *state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (*state >> 32) % bound
    };
    (0..=draw(4))
        .map(|_| {
            let id = 1 + draw(64);
            let sku = draw(125);
            let qty = draw(25);
            let dept = draw(7);
            let row = format!("({id},'Art{sku}',{qty},{dept},NULL)");
            match draw(15) {
                0 => format!("INSERT INTO items VALUES {row}"),
                1 => format!("INSERT OR IGNORE INTO items VALUES {row}"),
                2 => format!("INSERT OR REPLACE INTO items VALUES {row}"),
                3 => format!("UPDATE items SET qty=qty+{qty} WHERE id={id}"),
                4 => format!("UPDATE items SET qty=qty-1 WHERE dept={dept}"),
                5 => format!("DELETE FROM items WHERE id={id}"),
                6 => format!("DELETE FROM items WHERE sku='art{sku}'"),
                7 => format!(
                    "UPDATE items SET note='樣本 {qty}' WHERE qty BETWEEN {qty} AND {}",
                    qty + 2
                ),
                8 => format!(
                    "INSERT INTO items VALUES {row} ON CONFLICT(id) DO UPDATE SET qty=excluded.qty"
                ),
                9 => format!(
                    "INSERT INTO items VALUES {row} ON CONFLICT(sku) DO UPDATE SET qty=qty+1"
                ),
                10 => {
                    format!("INSERT INTO items(id,dept) VALUES({id},{dept}) ON CONFLICT DO NOTHING")
                }
                11 => format!("UPDATE items SET sku=NULL WHERE id={id}"),
                12 => format!(
                    "DELETE FROM items WHERE id IN
                (SELECT id FROM items WHERE dept={dept} ORDER BY id LIMIT 1)"
                ),
                13 => format!("UPDATE items SET dept={dept} WHERE qty>9 AND sku LIKE 'Art{dept}%'"),
                _ => format!(
                    "INSERT OR IGNORE INTO items(id,qty,dept,note) VALUES ({id},{qty},{dept},'💡')"
                ),
            }
        })
        .collect()
}

fn replay(seed: u64, steps: usize) -> Result<usize> {
    let dir = tempfile::tempdir()?;
    let sqlite = Session::Sqlite(open(dir.path().join("stock.sqlite"))?);
    let db = block_on(Database::open(dir.path().join("mvcc.db")))?;
    let mvcc = Session::Turso(block_on(db.connect())?);
    sqlite.execute(SCHEMA)?;
    mvcc.execute(SCHEMA)?;
    let mut state = seed;
    let mut committed = 0;
    for step in 1..=steps {
        let statements = batch(&mut state);
        let context = || format!("seed {seed} step {step} {statements:?}");
        sqlite.execute("BEGIN")?;
        let expected = statements
            .iter()
            .enumerate()
            .try_for_each(|(i, sql)| sqlite.execute(sql).map_err(|e| (i, e)));
        sqlite.execute(if expected.is_ok() {
            "COMMIT"
        } else {
            "ROLLBACK"
        })?;
        let actual = block_on(db.write_batch(statements.iter().map(|sql| (sql, ())), 0));
        match (expected, actual) {
            (Ok(()), Ok(results)) => {
                ensure!(results.len() == statements.len(), "{}", context());
                committed += 1;
            }
            (Err((failed, e)), Err(turso::Error::BatchStatementFailed { index, error, .. }))
                if failed == index
                    && e.downcast_ref::<rusqlite::Error>()
                        .and_then(|e| e.sqlite_error_code())
                        == Some(rusqlite::ErrorCode::ConstraintViolation)
                    && matches!(*error, turso::Error::Constraint(_)) => {}
            (left, right) => anyhow::bail!(
                "{} SQLite {left:?} and Turso {:?}",
                context(),
                right.map(|_| ())
            ),
        }
        let compare = |sql: &str| mvcc.check(sql, &sqlite.rows(sql)?).with_context(context);
        compare("SELECT * FROM items ORDER BY id")?;
        if step % 50 == 0 || step == steps {
            compare("SELECT dept,count(*),sum(qty),count(DISTINCT sku) FROM items GROUP BY dept ORDER BY dept")?;
            compare("SELECT * FROM active ORDER BY id")?;
            compare("SELECT id,qty FROM items WHERE dept BETWEEN 2 AND 5 ORDER BY dept,qty DESC,id LIMIT 6 OFFSET 1")?;
            // Generated rowids can have gaps after aborts. Compare each
            // item's event history independently of its assigned line ids.
            compare("SELECT id,change FROM ledger ORDER BY id,line")?;
        }
    }
    let exported = dir.path().join("exchange.sqlite");
    block_on(db.export_sqlite(&exported))?;
    let stock = Session::Sqlite(rusqlite::Connection::open_with_flags(
        exported,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?);
    for sql in [
        "SELECT * FROM items ORDER BY id",
        "SELECT * FROM active ORDER BY id",
        "SELECT * FROM ledger ORDER BY line",
    ] {
        stock.check(sql, &mvcc.rows(sql)?)?;
    }
    Ok(committed)
}

#[test]
fn mixed_batches_match_sqlite_after_every_commit_and_rollback() -> Result<()> {
    let count = match std::env::var("AKIDB_S_DIFFERENTIAL_BATCHES") {
        Ok(value) => value.parse::<usize>()?,
        Err(std::env::VarError::NotPresent) => 100,
        Err(e) => return Err(e.into()),
    };
    ensure!((100..=20_000).contains(&count));
    let mut committed = 0;
    for (seed, start) in (0..count).step_by(1000).enumerate() {
        committed += replay(seed as u64, (count - start).min(1000))?;
    }
    ensure!(committed > 0 && committed < count);
    println!(
        "{count} matched batches per engine, {committed} committed, {} rejected",
        count - committed
    );
    Ok(())
}
