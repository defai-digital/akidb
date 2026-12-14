//! Validate parent/child relations on the same snapshot as the write.
use crate::exchange::identifier;
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};
use turso::{Connection, Error, Result};
use turso_parser::{
    ast::{
        Cmd, ColumnConstraint, CreateTableBody, DeferSubclause, InitDeferredPred, InsertBody, Name,
        ResolveType, Stmt, TableConstraint, TriggerCmd, TriggerEvent, Upsert, UpsertDo,
    },
    parser::Parser,
};

#[derive(Debug, Clone, Default)]
pub(crate) struct SchemaCache(Arc<Mutex<Option<VersionedKeys>>>);

#[derive(Debug)]
struct VersionedKeys {
    version: i64,
    keys: ForeignKeys,
}

impl SchemaCache {
    // Cache metadata only. Each begin checks the committed schema version
    // and each commit checks the actual rows. Do not cache uncommitted DDL.
    pub(crate) async fn current(&self, connection: &Connection) -> Result<ForeignKeys> {
        let version = connection
            .prepare_cached("PRAGMA main.schema_version")
            .await?
            .query_row(())
            .await?
            .get::<i64>(0)?;
        if let Some(entry) = self.0.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            if entry.version == version {
                return Ok(entry.keys.clone());
            }
        }
        let keys = ForeignKeys::read(connection).await?;
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(VersionedKeys {
            version,
            keys: keys.clone(),
        });
        Ok(keys)
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ForeignKeys(Arc<[Check]>);

#[derive(Debug)]
struct Check {
    sql: String,
    parent: String,
    immediate: bool,
    restrict_update: bool,
    restrict_delete: bool,
    check_update: bool,
    check_delete: bool,
}

impl Check {
    async fn verify(&self, connection: &Connection) -> Result<()> {
        if connection
            .query(&self.sql, ())
            .await?
            .next()
            .await?
            .is_some()
        {
            return Err(Error::Constraint("FOREIGN KEY constraint failed".into()));
        }
        Ok(())
    }
}

#[derive(Default)]
struct Reference {
    parent: String,
    columns: Vec<(String, String)>,
    restrict_delete: bool,
    restrict_update: bool,
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum TriggerWrite {
    Insert,
    Update,
}

impl ForeignKeys {
    pub(crate) fn present(&self) -> bool {
        !self.0.is_empty()
    }

    pub(crate) async fn read(connection: &Connection) -> Result<Self> {
        // Re-read the schema even on a reused session. Turso 0.8.4's
        // table-valued pragma resolves temp first and mishandles embedded
        // double quotes. The statement form honors an explicit main schema.
        let mut checks = Vec::new();
        let mut rows = connection
            .prepare_cached("SELECT name,sql FROM main.sqlite_schema WHERE type='table'")
            .await?
            .query(())
            .await?;
        let mut tables = Vec::new();
        while let Some(row) = rows.next().await? {
            tables.push((row.get::<String>(0)?, row.get::<String>(1)?));
        }
        for (name, sql) in &tables {
            let table = identifier(name);
            let mut keys = connection
                .query(format!("PRAGMA main.foreign_key_list({table})"), ())
                .await?;
            if keys.column_count() != 8 {
                return Err(Error::Misuse("foreign key metadata unavailable".into()));
            }
            let mut references: BTreeMap<i64, Reference> = BTreeMap::new();
            while let Some(row) = keys.next().await? {
                let key = references.entry(row.get(0)?).or_default();
                key.parent = row.get(2)?;
                key.columns.push((row.get(3)?, row.get(4)?));
                key.restrict_update = row.get::<String>(5)? == "RESTRICT";
                key.restrict_delete = row.get::<String>(6)? == "RESTRICT";
            }
            if references.is_empty() {
                continue;
            }
            let timing = deferrals(sql)?;
            if timing.len() != references.len() {
                return Err(Error::Misuse(
                    "foreign key declaration count mismatch".into(),
                ));
            }
            for (mut key, deferred) in references.into_values().zip(timing) {
                let parent_sql = tables
                    .iter()
                    .find(|(t, _)| t.eq_ignore_ascii_case(&key.parent))
                    .map(|(_, sql)| sql.as_str());
                checks.push(Check {
                    sql: key.check_sql(connection, &table, parent_sql).await?,
                    parent: key.parent,
                    immediate: !deferred,
                    restrict_update: key.restrict_update,
                    restrict_delete: key.restrict_delete,
                    check_update: !deferred || key.restrict_update,
                    check_delete: !deferred || key.restrict_delete,
                });
            }
        }
        Ok(Self(checks.into()))
    }

    // Even serialized parent mutations can miss a child through a rowid
    // alias, partial index, or differing affinity or collation. Scan every
    // declared reference before allowing COMMIT on this connection.
    pub(crate) async fn verify(&self, connection: &Connection) -> Result<()> {
        self.check_restricted_writes(connection).await?;
        for check in self.0.iter() {
            check.verify(connection).await?;
        }
        Ok(())
    }

    fn restricts_delete(&self, name: &str) -> bool {
        self.0
            .iter()
            .any(|c| c.restrict_delete && c.parent.eq_ignore_ascii_case(name))
    }

    fn defers_restrict_update(&self, name: &str) -> bool {
        self.0
            .iter()
            .any(|c| c.restrict_update && !c.immediate && c.parent.eq_ignore_ascii_case(name))
    }

    // Check the session's own triggers too, as a temp trigger can target a
    // main table. RESTRICT applies at statement end even when its key is deferred.
    async fn check_restricted_writes(&self, connection: &Connection) -> Result<()> {
        if !self
            .0
            .iter()
            .any(|c| c.restrict_delete || (c.restrict_update && !c.immediate))
        {
            return Ok(());
        }
        let mut rows = connection
            .query(
                "SELECT type,name,sql FROM main.sqlite_schema WHERE type IN ('table','trigger')
             UNION ALL SELECT type,name,sql FROM temp.sqlite_schema WHERE type='trigger'",
                (),
            )
            .await?;
        while let Some(row) = rows.next().await? {
            if row.get::<String>(0)? == "table" {
                let name = row.get::<String>(1)?;
                if !self.restricts_delete(&name) {
                    continue;
                }
            }
            let sql = row.get::<String>(2)?;
            let unsafe_action = match parse_statement(&sql)? {
                Stmt::CreateTable {
                    body:
                        CreateTableBody::ColumnsAndConstraints {
                            columns,
                            constraints,
                            ..
                        },
                    ..
                } => {
                    columns.iter().flat_map(|col| &col.constraints).any(|item| {
                        matches!(
                            item.constraint,
                            ColumnConstraint::PrimaryKey {
                                conflict_clause: Some(ResolveType::Replace),
                                ..
                            } | ColumnConstraint::Unique(Some(ResolveType::Replace))
                        )
                    }) || constraints.iter().any(|item| {
                        matches!(
                            item.constraint,
                            TableConstraint::PrimaryKey {
                                conflict_clause: Some(ResolveType::Replace),
                                ..
                            } | TableConstraint::Unique {
                                conflict_clause: Some(ResolveType::Replace),
                                ..
                            }
                        )
                    })
                }
                Stmt::CreateTrigger { commands, .. } => {
                    commands.iter().any(|command| match command {
                        TriggerCmd::Delete { tbl_name, .. } => {
                            self.restricts_delete(tbl_name.as_str())
                        }
                        TriggerCmd::Insert {
                            tbl_name,
                            or_conflict,
                            upsert,
                            ..
                        } => {
                            (*or_conflict == Some(ResolveType::Replace)
                                && self.restricts_delete(tbl_name.as_str()))
                                || (upsert_updates(upsert)
                                    && self.defers_restrict_update(tbl_name.as_str()))
                        }
                        TriggerCmd::Update {
                            tbl_name,
                            or_conflict,
                            ..
                        } => {
                            self.defers_restrict_update(tbl_name.as_str())
                                || (*or_conflict == Some(ResolveType::Replace)
                                    && self.restricts_delete(tbl_name.as_str()))
                        }
                        _ => false,
                    })
                }
                _ => false,
            };
            if unsafe_action {
                return Err(Error::Misuse(
                    "ON DELETE or UPDATE RESTRICT does not support parent REPLACE defaults or triggers deleting, replacing or updating the parent".into()
                ));
            }
        }
        Ok(())
    }

    // An outer OR REPLACE overrides even ordinary INSERT and UPDATE commands
    // in triggers. Follow just the events it can fire, including chains and
    // the current connection's TEMP triggers, before any rows are changed.
    async fn check_inherited_replace(
        &self,
        connection: &Connection,
        table: &str,
        write: TriggerWrite,
    ) -> Result<()> {
        let mut rows = connection
            .query(
                "SELECT sql FROM main.sqlite_schema WHERE type='trigger'
                 UNION ALL SELECT sql FROM temp.sqlite_schema WHERE type='trigger'",
                (),
            )
            .await?;
        let mut triggers = BTreeMap::<_, Vec<_>>::new();
        while let Some(row) = rows.next().await? {
            let Stmt::CreateTrigger {
                tbl_name,
                event,
                commands,
                ..
            } = parse_statement(&row.get::<String>(0)?)?
            else {
                return Err(Error::Misuse("trigger definition unavailable".into()));
            };
            let on = match event {
                TriggerEvent::Insert => TriggerWrite::Insert,
                TriggerEvent::Update | TriggerEvent::UpdateOf(_) => TriggerWrite::Update,
                TriggerEvent::Delete => continue,
            };
            let source = (tbl_name.name.as_str().to_ascii_lowercase(), on);
            let writes = triggers.entry(source).or_default();
            for command in commands {
                let (target, action, upsert) = match command {
                    TriggerCmd::Insert {
                        tbl_name, upsert, ..
                    } => (tbl_name, TriggerWrite::Insert, upsert_updates(&upsert)),
                    TriggerCmd::Update { tbl_name, .. } => (tbl_name, TriggerWrite::Update, false),
                    _ => continue,
                };
                writes.push((target.as_str().to_ascii_lowercase(), action));
                if upsert {
                    writes.push((target.as_str().to_ascii_lowercase(), TriggerWrite::Update));
                }
            }
        }

        let mut pending = vec![(table.to_ascii_lowercase(), write)];
        while let Some(source) = pending.pop() {
            // Removing each event once also terminates cyclic trigger paths.
            if let Some(writes) = triggers.remove(&source) {
                if writes.iter().any(|(name, _)| self.restricts_delete(name)) {
                    return Err(Error::Misuse(
                        "REPLACE through a trigger on a parent with ON DELETE RESTRICT is unsupported".into(),
                    ));
                }
                pending.extend(writes);
            }
        }
        Ok(())
    }

    pub(crate) fn has_step_checks(&self) -> bool {
        self.0.iter().any(|c| c.check_update || c.check_delete)
    }

    // A later statement could recreate a removed parent key. Check every
    // ordinary immediate reference after each write, including trigger effects.
    // Deferred RESTRICT constraints need checks only for direct parent mutations.
    async fn restrictions(&self, connection: &Connection, stmt: &Stmt) -> Result<Vec<&Check>> {
        let (target, replace, update, delete) = match stmt {
            Stmt::Delete { tbl_name, .. } => (tbl_name, false, false, true),
            Stmt::Update(u) => (
                &u.tbl_name,
                u.or_conflict == Some(ResolveType::Replace),
                true,
                false,
            ),
            Stmt::Insert {
                tbl_name,
                or_conflict,
                body,
                ..
            } => {
                let replace = *or_conflict == Some(ResolveType::Replace);
                let update = match body {
                    InsertBody::Select(_, upsert) => upsert_updates(upsert),
                    _ => false,
                };
                (tbl_name, replace, update, false)
            }
            _ => return Ok(Vec::new()),
        };
        if replace && self.0.iter().any(|c| c.restrict_delete) {
            let insert = matches!(stmt, Stmt::Insert { .. });
            let event = if insert {
                TriggerWrite::Insert
            } else {
                TriggerWrite::Update
            };
            self.check_inherited_replace(connection, target.name.as_str(), event)
                .await?;
            if insert && update {
                self.check_inherited_replace(
                    connection,
                    target.name.as_str(),
                    TriggerWrite::Update,
                )
                .await?;
            }
        }
        let mut checks: Vec<_> = self.0.iter().filter(|check| check.immediate).collect();
        if target
            .db_name
            .as_ref()
            .is_some_and(|db| !db.as_str().eq_ignore_ascii_case("main"))
        {
            return Ok(checks);
        }
        for check in self
            .0
            .iter()
            .filter(|c| c.parent.eq_ignore_ascii_case(target.name.as_str()))
        {
            // REPLACE can delete and recreate a referenced key within one
            // statement. No subsequent snapshot can observe that deletion.
            if replace && check.restrict_delete {
                return Err(Error::Misuse(
                    "REPLACE on a parent with ON DELETE RESTRICT is unsupported, use UPSERT".into(),
                ));
            }
            if !check.immediate
                && ((update && check.check_update) || ((delete || replace) && check.check_delete))
            {
                checks.push(check);
            }
        }
        Ok(checks)
    }

    pub(crate) async fn write<T>(
        &self,
        connection: &Connection,
        sql: &str,
        action: impl AsyncFnOnce(&Connection) -> Result<T>,
    ) -> Result<T> {
        if !self.has_step_checks() {
            return action(connection).await;
        }
        let checks = self
            .restrictions(connection, &parse_statement(sql)?)
            .await?;
        let value = action(connection).await?;
        verify_step(connection, checks).await?;
        Ok(value)
    }

    pub(crate) async fn script(
        connection: &Connection,
        keys: Option<&Self>,
        sql: &str,
    ) -> Result<()> {
        if keys.is_some_and(|k| !k.has_step_checks()) {
            return connection.execute_batch(sql).await;
        }
        let mut parser = Parser::new(sql.as_bytes());
        let mut start = 0;
        let mut keys = keys.cloned();
        while let Some(cmd) = parser
            .next_cmd()
            .map_err(|e| Error::Misuse(e.to_string()))?
        {
            let mut checks = Vec::new();
            match &cmd {
                Cmd::Stmt(stmt @ (Stmt::Insert { .. } | Stmt::Update(_) | Stmt::Delete { .. })) => {
                    let current = match &keys {
                        Some(current) => current,
                        None => {
                            let current = keys.insert(Self::read(connection).await?);
                            current.check_restricted_writes(connection).await?;
                            current
                        }
                    };
                    checks = current.restrictions(connection, stmt).await?;
                }
                Cmd::Stmt(Stmt::Select(_) | Stmt::Pragma { .. }) => {}
                _ => keys = None, // Schema change in a preflighted script.
            }
            let end = parser.offset();
            connection.execute_batch(&sql[start..end]).await?;
            verify_step(connection, checks).await?;
            start = end;
        }
        Ok(())
    }
}

fn upsert_updates(upsert: &Option<Box<Upsert>>) -> bool {
    let mut current = upsert.as_deref();
    while let Some(clause) = current {
        if matches!(&clause.do_clause, UpsertDo::Set { .. }) {
            return true;
        }
        current = clause.next.as_deref();
    }
    false
}

fn parse_statement(sql: &str) -> Result<Stmt> {
    match Parser::new(sql.as_bytes())
        .next_cmd()
        .map_err(|e| Error::Misuse(e.to_string()))?
    {
        Some(Cmd::Stmt(stmt)) => Ok(stmt),
        _ => Err(Error::Misuse("expected a SQL statement".into())),
    }
}

// foreign_key_list returns the keys in reverse declaration order and
// omits their deferral clauses. Read the stored DDL with the same parser
// as the driver so quoted names and comments cannot change the timing.
fn deferrals(sql: &str) -> Result<Vec<bool>> {
    let Stmt::CreateTable {
        body:
            CreateTableBody::ColumnsAndConstraints {
                columns,
                constraints,
                ..
            },
        ..
    } = parse_statement(sql)?
    else {
        return Err(Error::Misuse("foreign key definition unavailable".into()));
    };
    fn deferred(clause: Option<DeferSubclause>) -> bool {
        clause.is_some_and(|d| {
            d.deferrable && d.init_deferred == Some(InitDeferredPred::InitiallyDeferred)
        })
    }
    let mut timing = Vec::new();
    for column in columns {
        for item in column.constraints {
            if let ColumnConstraint::ForeignKey { defer_clause, .. } = item.constraint {
                timing.push(deferred(defer_clause));
            }
        }
    }
    for item in constraints {
        if let TableConstraint::ForeignKey { defer_clause, .. } = item.constraint {
            timing.push(deferred(defer_clause));
        }
    }
    timing.reverse();
    Ok(timing)
}

// A failed post-statement check has already changed the transaction. Abort
// it even if the caller handles the error and tries to commit the guard.
async fn verify_step(connection: &Connection, checks: Vec<&Check>) -> Result<()> {
    for check in checks {
        if let Err(error) = check.verify(connection).await {
            return match connection.execute("ROLLBACK", ()).await {
                Ok(_) => Err(error),
                Err(rollback_error) => Err(Error::BatchRollbackFailed {
                    error: Box::new(error),
                    rollback_error: Box::new(rollback_error),
                }),
            };
        }
    }
    Ok(())
}

impl Reference {
    async fn check_sql(
        &mut self,
        connection: &Connection,
        child: &str,
        parent_sql: Option<&str>,
    ) -> Result<String> {
        let non_null = self
            .columns
            .iter()
            .map(|(from, _)| format!("c.{} IS NOT NULL", identifier(from)))
            .collect::<Vec<_>>()
            .join(" AND ");
        let scan = format!("SELECT 1 FROM main.{child} AS c NOT INDEXED WHERE {non_null}");
        let Some(parent_sql) = parent_sql else {
            // SQLite permits creating the child first. Until the parent
            // exists, every non-null reference would be an orphan.
            return Ok(format!("{scan} LIMIT 1"));
        };
        let parent_table = identifier(&self.parent);
        if self.columns.iter().any(|(_, parent)| parent.is_empty()) {
            // REFERENCES parent without a column list targets its primary key.
            let primary = primary_key(connection, &parent_table).await?;
            if primary.len() != self.columns.len() {
                return Err(Error::Constraint("foreign key mismatch".into()));
            }
            for ((_, parent), name) in self.columns.iter_mut().zip(primary) {
                *parent = name;
            }
        } else {
            self.check_index_collations(connection, &parent_table, parent_sql)
                .await?;
        }
        let mut matches = Vec::new();
        for (from, to) in &self.columns {
            // Put the parent on the left to use its collation. Unary + removes
            // the child column's affinity for SQLite-style comparisons.
            matches.push(format!("p.{} = +c.{}", identifier(to), identifier(from)));
        }
        Ok(format!(
            "{scan} AND NOT EXISTS (SELECT 1 FROM main.{parent_table} AS p WHERE {}) LIMIT 1",
            matches.join(" AND ")
        ))
    }

    // For an explicit parent key, a UNIQUE index must use the collation
    // declared on each parent column. Comparing the stored values alone
    // cannot catch an invalid index when the strings happen to be identical.
    async fn check_index_collations(
        &self,
        connection: &Connection,
        table: &str,
        parent_sql: &str,
    ) -> Result<()> {
        let declared = column_collations(parent_sql)?;
        let mut expected: Vec<_> = self
            .columns
            .iter()
            .map(|(_, name)| name.to_ascii_lowercase())
            .collect();
        expected.sort_unstable();
        let mut indexes = connection
            .query(format!("PRAGMA main.index_list({table})"), ())
            .await?;
        let mut mismatched = false;
        let mut indexed_primary = false;
        while let Some(index) = indexes.next().await? {
            if index.get::<i64>(2)? == 0 || index.get::<i64>(4)? != 0 {
                continue; // Non-unique and partial indexes cannot qualify.
            }
            indexed_primary |= index.get::<String>(3)? == "pk";
            let name = identifier(&index.get::<String>(1)?);
            let mut terms = connection
                .query(format!("PRAGMA main.index_xinfo({name})"), ())
                .await?;
            let mut names = Vec::new();
            let mut compatible = true;
            while let Some(term) = terms.next().await? {
                if term.get::<i64>(5)? == 0 {
                    continue; // Auxiliary rowid, not part of the key.
                }
                let name = term.get::<String>(2)?.to_ascii_lowercase();
                let collation = declared.get(&name).map_or("BINARY", Name::as_str);
                compatible &= term.get::<String>(4)?.eq_ignore_ascii_case(collation);
                names.push(name);
            }
            // Column order can differ. Compare each collation by column
            // name, then require the whole key to match one unique index.
            names.sort_unstable();
            if names == expected {
                if compatible {
                    return Ok(());
                }
                mismatched = true;
            }
        }
        if !mismatched {
            return Ok(());
        }
        // An INTEGER PRIMARY KEY aliases the rowid and needs no index.
        if !indexed_primary && expected.len() == 1 {
            let primary = primary_key(connection, table).await?;
            if matches!(&primary[..], [name] if name.eq_ignore_ascii_case(&expected[0])) {
                return Ok(());
            }
        }
        Err(Error::Constraint("foreign key mismatch".into()))
    }
}

// table_info omits the column's declared collation. index_xinfo reports
// the effective index collation, including any override on the index term.
fn column_collations(sql: &str) -> Result<BTreeMap<String, Name>> {
    let mut declared = BTreeMap::new();
    if let Stmt::CreateTable {
        body: CreateTableBody::ColumnsAndConstraints { columns, .. },
        ..
    } = parse_statement(sql)?
    {
        for column in columns {
            for item in column.constraints {
                if let ColumnConstraint::Collate { collation_name } = item.constraint {
                    declared.insert(
                        column.col_name.as_str().to_ascii_lowercase(),
                        collation_name,
                    );
                }
            }
        }
    }
    Ok(declared)
}

async fn primary_key(connection: &Connection, table: &str) -> Result<Vec<String>> {
    let mut rows = connection
        .query(format!("PRAGMA main.table_info({table})"), ())
        .await?;
    let mut columns = BTreeMap::new();
    while let Some(row) = rows.next().await? {
        let position = row.get::<i64>(5)?;
        if position > 0 {
            columns.insert(position, row.get(1)?);
        }
    }
    Ok(columns.into_values().collect())
}
