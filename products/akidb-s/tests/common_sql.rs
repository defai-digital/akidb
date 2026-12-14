//! The same SQL and typed expectations run against both on-disk engines.
use akidb_s::{
    open,
    rusqlite::{self, types::Value},
};
#[cfg(feature = "turso-preview")]
use akidb_s::{turso, Database};
use anyhow::{ensure, Context, Result};
#[cfg(feature = "turso-preview")]
use futures_executor::block_on;
use Value::{Blob, Integer as I, Null, Real, Text};

enum Session {
    Sqlite(rusqlite::Connection),
    #[cfg(feature = "turso-preview")]
    Turso(akidb_s::Session),
}

fn both(test: impl Fn(&Session) -> Result<()>) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let sqlite = open(dir.path().join("stock.sqlite"))?;
    test(&Session::Sqlite(sqlite)).context("SQLite WAL")?;
    #[cfg(feature = "turso-preview")]
    {
        let db = block_on(Database::open(dir.path().join("mvcc.db")))?;
        test(&Session::Turso(block_on(db.connect())?)).context("Turso MVCC")?;
    }
    Ok(())
}

impl Session {
    fn execute(&self, sql: &str) -> Result<()> {
        match self {
            Self::Sqlite(db) => db.execute_batch(sql).context(sql.to_owned()),
            #[cfg(feature = "turso-preview")]
            Self::Turso(db) => block_on(db.execute_batch(sql)).context(sql.to_owned()),
        }
    }

    fn rows(&self, sql: &str) -> Result<Vec<Vec<Value>>> {
        match self {
            Self::Sqlite(db) => {
                let mut stmt = db.prepare(sql)?;
                let count = stmt.column_count();
                let rows = stmt.query_map([], |row| (0..count).map(|i| row.get(i)).collect())?;
                Ok(rows.collect::<rusqlite::Result<_>>()?)
            }
            #[cfg(feature = "turso-preview")]
            Self::Turso(db) => block_on(async {
                let mut rows = db.query(sql, ()).await?;
                let mut result = Vec::new();
                while let Some(row) = rows.next().await? {
                    let mut cells = Vec::new();
                    for col in 0..row.column_count() {
                        cells.push(match row.get_value(col)? {
                            turso::Value::Integer(i) => I(i),
                            turso::Value::Real(x) => Real(x),
                            turso::Value::Text(s) => Text(s),
                            turso::Value::Blob(b) => Blob(b),
                            turso::Value::Null => Null,
                        });
                    }
                    result.push(cells);
                }
                Ok(result)
            }),
        }
    }

    fn check(&self, sql: &str, expected: &[Vec<Value>]) -> Result<()> {
        let rows = self.rows(sql).with_context(|| sql.to_owned())?;
        ensure!(
            rows == expected,
            "{sql} gave {rows:?}, expected {expected:?}"
        );
        Ok(())
    }
}

fn text(s: &str) -> Value {
    Text(s.into())
}

#[test]
fn create_alter_index_view_and_drop() -> Result<()> {
    both(|db| {
        db.execute(
            "CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY, title TEXT NOT NULL);
                    INSERT INTO tasks VALUES(1,'a'),(2,'b'),(3,'c');
                    ALTER TABLE tasks ADD COLUMN done INTEGER NOT NULL DEFAULT 0;
                    ALTER TABLE tasks RENAME COLUMN title TO label;
                    UPDATE tasks SET done=1 WHERE id=2;
                    ALTER TABLE tasks RENAME TO todos;
                    CREATE INDEX pending ON todos(label) WHERE done=0;
                    CREATE VIEW outstanding AS SELECT id,label FROM todos WHERE done=0;",
        )?;
        db.check(
            "SELECT * FROM outstanding ORDER BY id DESC",
            &[vec![I(3), text("c")], vec![I(1), text("a")]],
        )?;
        db.check(
            "SELECT count(*) FROM todos INDEXED BY pending WHERE done=0",
            &[vec![I(2)]],
        )?;
        db.execute("DROP VIEW outstanding; DROP INDEX pending; DROP TABLE todos")?;
        db.check(
            "SELECT count(*) FROM sqlite_schema WHERE name IN ('todos','pending','outstanding')",
            &[vec![I(0)]],
        )
    })
}

#[test]
fn upsert_ignore_replace_returning_and_delete() -> Result<()> {
    both(|db| {
        db.execute(
            "CREATE TABLE stock(sku TEXT PRIMARY KEY, qty INTEGER DEFAULT 1);
                    INSERT INTO stock(sku) VALUES('A'),('B');
                    INSERT OR IGNORE INTO stock VALUES('A',99);
                    INSERT OR REPLACE INTO stock VALUES('B',7);",
        )?;
        db.check(
            "INSERT INTO stock VALUES('A',3)
                  ON CONFLICT(sku) DO UPDATE SET qty=qty+excluded.qty RETURNING sku,qty",
            &[vec![text("A"), I(4)]],
        )?;
        db.check(
            "UPDATE stock SET qty=qty-2 WHERE sku='B' RETURNING qty",
            &[vec![I(5)]],
        )?;
        db.check(
            "DELETE FROM stock WHERE qty>4 RETURNING sku",
            &[vec![text("B")]],
        )?;
        db.check("SELECT sku,qty FROM stock", &[vec![text("A"), I(4)]])
    })
}

#[test]
fn check_unique_not_null_foreign_keys_and_trigger_effects() -> Result<()> {
    both(|db| {
        db.execute("CREATE TABLE accounts(id INTEGER PRIMARY KEY, email TEXT COLLATE NOCASE UNIQUE);
                    CREATE TABLE events(id INTEGER PRIMARY KEY, amount INTEGER NOT NULL CHECK(amount>0),
                      owner INTEGER REFERENCES accounts(id) ON UPDATE CASCADE ON DELETE CASCADE);
                    CREATE TABLE audit(event INTEGER);
                    CREATE TRIGGER log_event AFTER INSERT ON events
                      BEGIN INSERT INTO audit VALUES(new.id); END;
                    INSERT INTO accounts VALUES(1,'Alice'),(2,NULL),(3,NULL);
                    INSERT INTO events VALUES(10,5,1);")?;
        for invalid in [
            "INSERT INTO accounts VALUES(4,'ALICE')",
            "INSERT INTO events VALUES(11,0,1)",
            "INSERT INTO events VALUES(12,NULL,1)",
            "INSERT INTO events VALUES(13,7,99)",
            "INSERT INTO events VALUES(10,3,1)",
        ] {
            ensure!(db.execute(invalid).is_err(), "accepted {invalid}");
        }
        db.check("SELECT * FROM audit", &[vec![I(10)]])?;
        db.execute("UPDATE accounts SET id=7 WHERE id=1")?;
        db.check("SELECT id,owner FROM events", &[vec![I(10), I(7)]])?;
        db.execute("DELETE FROM accounts WHERE id=7")?;
        db.check("SELECT * FROM events", &[])
    })
}

#[test]
fn commit_rollback_and_nested_savepoints() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let sqlite = Session::Sqlite(open(dir.path().join("stock.sqlite"))?);
    // Explicit savepoints require native SQL. Check each committed result
    // through a separate application session.
    #[cfg(feature = "turso-preview")]
    let (writer, reader) = block_on(async {
        let db = Database::open(dir.path().join("mvcc.db")).await?;
        Ok::<_, anyhow::Error>((
            db.connect_native().await?,
            Session::Turso(db.connect().await?),
        ))
    })?;
    for script in [
        "CREATE TABLE ledger(id INTEGER PRIMARY KEY, amount INTEGER);
         BEGIN IMMEDIATE;
         INSERT INTO ledger VALUES(1,20);
         SAVEPOINT outer_step;
         UPDATE ledger SET amount=19;
         SAVEPOINT inner_step;
         DELETE FROM ledger;
         ROLLBACK TO inner_step;
         RELEASE inner_step;
         RELEASE outer_step;
         COMMIT;
         BEGIN; UPDATE ledger SET amount=0; ROLLBACK;",
        "BEGIN; INSERT INTO ledger VALUES(2,30); ROLLBACK",
    ] {
        let query = "SELECT id,amount FROM ledger";
        let expected = [vec![I(1), I(19)]];
        sqlite.execute(script)?;
        sqlite.check(query, &expected)?;
        #[cfg(feature = "turso-preview")]
        {
            block_on(writer.execute_batch(script))?;
            reader.check(query, &expected)?;
        }
    }
    Ok(())
}

#[test]
fn joins_grouping_subqueries_and_pagination() -> Result<()> {
    both(|db| {
        db.execute(
            "CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT);
                    CREATE TABLE orders(id INTEGER PRIMARY KEY, owner INTEGER, price INTEGER);
                    CREATE INDEX by_owner ON orders(owner,price);
                    INSERT INTO users VALUES (1,'A'),(2,'B'),(3,'C');
                    INSERT INTO orders VALUES(1,1,8),(2,1,8),(3,2,5);",
        )?;
        db.check(
            "SELECT u.name, count(o.id), coalesce(sum(o.price),0), avg(o.price)
                  FROM users u LEFT JOIN orders o ON o.owner=u.id
                  GROUP BY u.id,u.name ORDER BY u.id",
            &[
                vec![text("A"), I(2), I(16), Real(8.0)],
                vec![text("B"), I(1), I(5), Real(5.0)],
                vec![text("C"), I(0), I(0), Null],
            ],
        )?;
        db.check(
            "SELECT u.name,count(DISTINCT o.price) FROM orders o
                  JOIN users u ON o.owner=u.id GROUP BY u.name HAVING sum(o.price)>6",
            &[vec![text("A"), I(1)]],
        )?;
        db.check(
            "SELECT name FROM users u WHERE NOT EXISTS
                  (SELECT 1 FROM orders WHERE owner=u.id)",
            &[vec![text("C")]],
        )?;
        db.check(
            "SELECT id FROM orders WHERE price BETWEEN 3 AND 9 AND owner IN (1,2)
                  ORDER BY price DESC,id LIMIT 1 OFFSET 1",
            &[vec![I(2)]],
        )
    })
}

#[test]
fn recursive_ctes_windows_and_set_operations() -> Result<()> {
    both(|db| {
        db.check(
            "WITH RECURSIVE seq(n) AS (
                      VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<5
                  ) SELECT sum(n),min(n),max(n) FROM seq",
            &[vec![I(15), I(1), I(5)]],
        )?;
        db.check(
            "WITH ranked(g,v) AS (VALUES('a',3),('b',5),('a',4))
                  SELECT v,row_number() OVER(PARTITION BY g ORDER BY v),
                      sum(v) OVER(PARTITION BY g ORDER BY v ROWS UNBOUNDED PRECEDING)
                  FROM ranked ORDER BY v",
            &[
                vec![I(3), I(1), I(3)],
                vec![I(4), I(2), I(7)],
                vec![I(5), I(1), I(5)],
            ],
        )?;
        db.check(
            "SELECT 1 UNION SELECT 2 UNION SELECT 1 EXCEPT SELECT 2",
            &[vec![I(1)]],
        )
    })
}

#[test]
fn json_dates_string_functions_and_null_semantics() -> Result<()> {
    both(|db| {
        db.check(
            r#"SELECT json_valid('{"ok":1}'),json_extract('{"a":[4,5]}','$.a[1]'),
                         json_array_length('[1,2,3]'), json_extract('{}','$.missing')"#,
            &[vec![I(1), I(5), I(3), Null]],
        )?;
        db.check("SELECT date('2024-02-28','+1 day'),strftime('%Y-%m','2024-12-31'),unixepoch('1970-01-01')",
                 &[vec![text("2024-02-29"),text("2024-12"),I(0)]])?;
        db.check(
            "SELECT substr('雪🌱山',2,1),upper(trim(' abc ')),length('東京'),
                         'Abc' LIKE 'a%',hex(x'00ff'),CAST('45' AS INTEGER)",
            &[vec![
                text("🌱"),
                text("ABC"),
                I(2),
                I(1),
                text("00FF"),
                I(45),
            ]],
        )?;
        db.check(
            "SELECT NULL=NULL, NULL IS NULL, 1 NOT IN (3,NULL), nullif(1,1),
                         CASE WHEN 0 THEN 'no' ELSE coalesce(NULL,'yes') END",
            &[vec![Null, I(1), Null, Null, text("yes")]],
        )
    })
}

#[test]
fn typed_bindings_reuse_statements_without_truncation_or_sql_injection() -> Result<()> {
    both(|db| {
        db.execute("CREATE TABLE data(i INTEGER PRIMARY KEY, x REAL, s TEXT, b BLOB, n INTEGER)")?;
        let sql = "INSERT INTO data VALUES(?1,?2,?3,?4,?5)";
        let tricky = "O'Brien'); DROP TABLE data; --\0測試🌱";
        let inputs = [
            (i64::MIN, -1.25, tricky, vec![0u8, 255], None),
            (i64::MAX, 0.125, "", Vec::new(), Some(0i64)),
        ];
        match db {
            Session::Sqlite(c) => {
                let mut stmt = c.prepare_cached(sql)?;
                for args in inputs {
                    assert_eq!(stmt.execute(args)?, 1);
                }
            }
            #[cfg(feature = "turso-preview")]
            Session::Turso(c) => block_on(async {
                let mut stmt = c.prepare_cached(sql).await?;
                for args in inputs {
                    assert_eq!(stmt.execute(args).await?, 1);
                }
                Ok::<_, turso::Error>(())
            })?,
        }
        db.check(
            "SELECT * FROM data ORDER BY i",
            &[
                vec![
                    I(i64::MIN),
                    Real(-1.25),
                    text(tricky),
                    Blob(vec![0, 255]),
                    Null,
                ],
                vec![I(i64::MAX), Real(0.125), text(""), Blob(vec![]), I(0)],
            ],
        )
    })
}

#[test]
fn strict_tables_and_unique_expression_indexes() -> Result<()> {
    both(|db| {
        db.execute(
            "CREATE TABLE lines(id INTEGER PRIMARY KEY, name TEXT NOT NULL, cents INTEGER) STRICT;
                    CREATE UNIQUE INDEX idx_lower ON lines(lower(name));
                    INSERT INTO lines VALUES(1,'Pen',10);",
        )?;
        for bad in [
            "INSERT INTO lines VALUES(2,'ink','oops')",
            "INSERT INTO lines VALUES(3,'PEN',0)",
            "UPDATE lines SET cents=x'00' WHERE id=1",
        ] {
            ensure!(db.execute(bad).is_err(), "accepted {bad}");
        }
        db.check(
            "SELECT name,cents*2 FROM lines WHERE lower(name)='pen'",
            &[vec![text("Pen"), I(20)]],
        )
    })
}

#[cfg(feature = "turso-preview")]
#[path = "common_sql/differential.rs"]
mod differential;
