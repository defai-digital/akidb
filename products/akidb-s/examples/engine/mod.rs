use akidb_s::rusqlite::{self, Connection as Sqlite, OpenFlags};
use anyhow::{bail, ensure, Result};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use std::{path::Path, time::Duration};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Engine {
    Sqlite,
    Concurrent,
    Hctree,
    #[cfg(feature = "turso-preview")]
    Turso,
}

impl Engine {
    pub fn parse(name: &str) -> Result<Self> {
        Ok(match name {
            "sqlite" => Self::Sqlite,
            "begin-concurrent" => Self::Concurrent,
            "hctree" => Self::Hctree,
            #[cfg(feature = "turso-preview")]
            "turso" => Self::Turso,
            _ => bail!("unknown or disabled engine {name}"),
        })
    }

    pub fn begin_write(self) -> &'static str {
        match self {
            Self::Sqlite => "BEGIN IMMEDIATE",
            _ => "BEGIN CONCURRENT",
        }
    }

    pub async fn open(self, path: &Path) -> Result<Database<'_>> {
        #[cfg(feature = "turso-preview")]
        if self == Self::Turso {
            return Ok(Database::Turso(akidb_s::Database::open(path).await?));
        }
        Ok(Database::Sqlite(self, path))
    }
}

pub enum Database<'a> {
    Sqlite(Engine, &'a Path),
    #[cfg(feature = "turso-preview")]
    Turso(akidb_s::Database),
}

impl Database<'_> {
    pub async fn backup(&self, destination: &Path) -> Result<()> {
        match self {
            Self::Sqlite(Engine::Hctree, _) => bail!("HC-tree does not support online backup"),
            Self::Sqlite(_, path) => Ok(akidb_s::backup(&akidb_s::open(path)?, destination)?),
            #[cfg(feature = "turso-preview")]
            Self::Turso(db) => Ok(db.backup(destination).await?),
        }
    }

    pub async fn connect(&self) -> Result<Connection> {
        match self {
            Self::Sqlite(Engine::Hctree, path) => {
                let path = path
                    .to_str()
                    .ok_or_else(|| anyhow::anyhow!("non-UTF-8 path"))?;
                let uri = format!(
                    "file:{}?hctree=1",
                    utf8_percent_encode(path, NON_ALPHANUMERIC)
                );
                let db = Sqlite::open_with_flags(uri, OpenFlags::default())?;
                db.busy_timeout(Duration::ZERO)?;
                db.query_row("PRAGMA hct_npageset", [], |_| Ok(()))?;
                db.execute_batch("PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;")?;
                Ok(Connection::Sqlite(db))
            }
            Self::Sqlite(_, path) => {
                let db = akidb_s::open(path)?;
                db.busy_timeout(Duration::ZERO)?;
                Ok(Connection::Sqlite(db))
            }
            #[cfg(feature = "turso-preview")]
            Self::Turso(database) => {
                // The diagnostic measures explicit engine transaction modes.
                let db = database.connect_native().await?;
                db.busy_timeout(Duration::ZERO)?;
                Ok(Connection::Turso(db))
            }
        }
    }
}

pub enum Connection {
    Sqlite(Sqlite),
    #[cfg(feature = "turso-preview")]
    Turso(turso::Connection),
}

impl Connection {
    pub async fn turso_version(&self) -> Result<Option<String>> {
        match self {
            Self::Sqlite(_) => Ok(None),
            #[cfg(feature = "turso-preview")]
            Self::Turso(_) => Ok(Some(self.text("SELECT turso_version()").await?)),
        }
    }

    pub async fn execute(&self, sql: &str, args: &[i64]) -> Result<()> {
        match self {
            Self::Sqlite(db) => {
                db.prepare_cached(sql)?
                    .execute(rusqlite::params_from_iter(args))?;
            }
            #[cfg(feature = "turso-preview")]
            Self::Turso(db) => {
                db.prepare_cached(sql).await?.execute(args.to_vec()).await?;
            }
        }
        Ok(())
    }

    pub async fn integer(&self, sql: &str, args: &[i64]) -> Result<i64> {
        match self {
            Self::Sqlite(db) => Ok(db
                .prepare_cached(sql)?
                .query_row(rusqlite::params_from_iter(args), |row| row.get(0))?),
            #[cfg(feature = "turso-preview")]
            Self::Turso(db) => {
                let mut statement = db.prepare_cached(sql).await?;
                Ok(statement.query_row(args.to_vec()).await?.get(0)?)
            }
        }
    }

    pub async fn text(&self, sql: &str) -> Result<String> {
        match self {
            Self::Sqlite(db) => Ok(db.query_row(sql, [], |row| row.get(0))?),
            #[cfg(feature = "turso-preview")]
            Self::Turso(db) => Ok(db.prepare(sql).await?.query_row(()).await?.get(0)?),
        }
    }

    pub async fn verify_configuration(&self, engine: Engine) -> Result<()> {
        let expected_mode = match engine {
            Engine::Sqlite | Engine::Concurrent => "wal",
            Engine::Hctree => "hctree",
            #[cfg(feature = "turso-preview")]
            Engine::Turso => "mvcc",
        };
        if engine != Engine::Hctree {
            ensure!(self.text("PRAGMA journal_mode").await? == expected_mode);
        }
        ensure!(self.integer("PRAGMA synchronous", &[]).await? == 2);
        ensure!(self.integer("PRAGMA foreign_keys", &[]).await? == 1);
        ensure!(self.integer("PRAGMA busy_timeout", &[]).await? == 0);
        Ok(())
    }

    pub async fn rollback_if_active(&self) -> Result<()> {
        let autocommit = match self {
            Self::Sqlite(db) => db.is_autocommit(),
            #[cfg(feature = "turso-preview")]
            Self::Turso(db) => db.is_autocommit()?,
        };
        if !autocommit {
            self.execute("ROLLBACK", &[]).await?;
        }
        Ok(())
    }
}

pub fn is_contention(error: &anyhow::Error) -> bool {
    #[cfg(feature = "turso-preview")]
    if let Some(error) = error.downcast_ref::<turso::Error>() {
        return akidb_s::is_contention(error);
    }
    matches!(
        error.downcast_ref::<rusqlite::Error>(),
        Some(rusqlite::Error::SqliteFailure(code, _))
            if matches!(code.code, rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
    )
}
