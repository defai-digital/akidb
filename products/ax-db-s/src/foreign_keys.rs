//! Validate parent/child relations on the same snapshot as the write.
use crate::exchange::identifier;
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use turso::{Connection, Error, Result};
use turso_parser::{
    ast::{
        Cmd, ColumnConstraint, CreateTableBody, DeferSubclause, InitDeferredPred, InsertBody, Name,
        ResolveType, SortOrder, Stmt, TableConstraint, TriggerCmd, TriggerEvent, Upsert, UpsertDo,
    },
    parser::Parser,
};

#[derive(Debug, Clone, Default)]
pub(crate) struct SchemaCache(Arc<Mutex<Option<VersionedKeys>>>);

#[derive(Debug)]
struct VersionedKeys {
    version: i64,
    checks: Arc<[Check]>,
}

impl SchemaCache {
    // Cache only immutable metadata. A validation result belongs to one
    // transaction, even when another connection uses this same schema.
    pub(crate) async fn current(&self, connection: &Connection) -> Result<ForeignKeys> {
        let version = connection
            .prepare_cached("PRAGMA main.schema_version")
            .await?
            .query_row(())
            .await?
            .get::<i64>(0)?;
        if let Some(entry) = self.0.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            if entry.version == version {
                return Ok(ForeignKeys::new(entry.checks.clone()));
            }
        }
        let keys = ForeignKeys::read(connection).await?;
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(VersionedKeys {
            version,
            checks: keys.checks.clone(),
        });
        Ok(keys)
    }
}

#[derive(Debug)]
pub(crate) struct ForeignKeys {
    checks: Arc<[Check]>,
    // Session access serializes statements. Atomic storage keeps &Session
    // Sync without carrying a separate lock across async driver calls.
    immediate_valid: AtomicBool,
}

#[derive(Debug)]
struct Check {
    #[cfg(test)]
    scans: std::sync::atomic::AtomicUsize,
    sql: String,
    child: String,
    parent: String,
    immediate: bool,
    restrict_update: bool,
    restrict_delete: bool,
    modifies_child: bool,
    check_update: bool,
    check_delete: bool,
}

impl Check {
    fn touches(&self, table: &str) -> bool {
        self.child.eq_ignore_ascii_case(table) || self.parent.eq_ignore_ascii_case(table)
    }

    async fn verify(&self, connection: &Connection) -> Result<()> {
        #[cfg(test)]
        self.scans.fetch_add(1, Ordering::Relaxed);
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
    modifies_child: bool,
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum TriggerWrite {
    Insert,
    Update,
}

impl ForeignKeys {
    fn new(checks: Arc<[Check]>) -> Self {
        Self {
            checks,
            immediate_valid: AtomicBool::new(false),
        }
    }

    pub(crate) fn present(&self) -> bool {
        !self.checks.is_empty()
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
                let update = row.get::<String>(5)?;
                let delete = row.get::<String>(6)?;
                key.restrict_update = update == "RESTRICT";
                key.restrict_delete = delete == "RESTRICT";
                key.modifies_child = !matches!(update.as_str(), "NO ACTION" | "RESTRICT")
                    || !matches!(delete.as_str(), "NO ACTION" | "RESTRICT");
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
                    #[cfg(test)]
                    scans: Default::default(),
                    sql: key.check_sql(connection, &table, parent_sql).await?,
                    child: name.clone(),
                    parent: key.parent,
                    immediate: !deferred,
                    restrict_update: key.restrict_update,
                    restrict_delete: key.restrict_delete,
                    modifies_child: key.modifies_child,
                    check_update: !deferred || key.restrict_update,
                    check_delete: !deferred || key.restrict_delete,
                });
            }
        }
        Ok(Self::new(checks.into()))
    }

    // Deferred references always need a final scan. An immediate check
    // can cover COMMIT only on the same reserved writer, with no unchecked
    // writes since it ran. A fresh schema or an error forces a full scan.
    pub(crate) async fn verify(&self, connection: &Connection) -> Result<()> {
        self.check_restricted_writes(connection).await?;
        let valid = self.immediate_valid.load(Ordering::Relaxed);
        for check in self.checks.iter() {
            if !valid || !check.immediate {
                check.verify(connection).await?;
            }
        }
        Ok(())
    }

    fn restricts_delete(&self, name: &str) -> bool {
        self.checks
            .iter()
            .any(|c| c.restrict_delete && c.parent.eq_ignore_ascii_case(name))
    }

    fn defers_restrict_update(&self, name: &str) -> bool {
        self.checks
            .iter()
            .any(|c| c.restrict_update && !c.immediate && c.parent.eq_ignore_ascii_case(name))
    }

    // Check the session's own triggers too, as a temp trigger can target a
    // main table. RESTRICT applies at statement end even when its key is deferred.
    async fn check_restricted_writes(&self, connection: &Connection) -> Result<()> {
        if !self
            .checks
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
        self.checks.iter().any(|c| c.check_update || c.check_delete)
    }

    async fn has_triggers(connection: &Connection) -> Result<bool> {
        let mut triggers = connection
            .prepare_cached(
                "SELECT 1 FROM main.sqlite_schema WHERE type='trigger'
                 UNION ALL SELECT 1 FROM temp.sqlite_schema WHERE type='trigger' LIMIT 1",
            )
            .await?
            .query(())
            .await?;
        Ok(triggers.next().await?.is_some())
    }

    async fn restrictions(
        &self,
        connection: &Connection,
        stmt: &Stmt,
        valid: bool,
    ) -> Result<Vec<&Check>> {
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
            _ => return Err(Error::Misuse("expected a write statement".into())),
        };
        let main = target
            .db_name
            .as_ref()
            .is_none_or(|db| db.as_str().eq_ignore_ascii_case("main"));
        let table = target.name.as_str();
        // A transient REPLACE deletion is invisible to row checks. Always
        // enforce the restrictions, even after a successful earlier write.
        if replace && self.checks.iter().any(|c| c.restrict_delete) {
            if main && self.restricts_delete(table) {
                return Err(Error::Misuse(
                    "REPLACE on a parent with ON DELETE RESTRICT is unsupported, use UPSERT".into(),
                ));
            }
            let insert = matches!(stmt, Stmt::Insert { .. });
            let event = if insert {
                TriggerWrite::Insert
            } else {
                TriggerWrite::Update
            };
            self.check_inherited_replace(connection, table, event)
                .await?;
            if insert && update {
                self.check_inherited_replace(connection, table, TriggerWrite::Update)
                    .await?;
            }
        }
        // After validating the whole snapshot, a write can only affect
        // references touching its target unless a trigger or FK action can
        // write to another table. A table outside all relations cannot start
        // such an FK action. Inspect TEMP triggers as well as persistent ones.
        let related_only = if valid && main {
            let touches_key = self.checks.iter().any(|check| check.touches(table));
            (!touches_key || self.checks.iter().all(|check| !check.modifies_child))
                && !Self::has_triggers(connection).await?
        } else {
            false
        };
        let mut checks: Vec<_> = self
            .checks
            .iter()
            .filter(|check| check.immediate && (!related_only || check.touches(table)))
            .collect();
        if !main {
            return Ok(checks);
        }
        for check in self
            .checks
            .iter()
            .filter(|c| c.parent.eq_ignore_ascii_case(table))
        {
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
        self.write_step(connection, &parse_statement(sql)?, action)
            .await
    }

    async fn write_step<T>(
        &self,
        connection: &Connection,
        stmt: &Stmt,
        action: impl AsyncFnOnce(&Connection) -> Result<T>,
    ) -> Result<T> {
        // Clear before the first await. A failed or cancelled statement
        // may have applied some changes even if its caller catches the error.
        let valid = self.immediate_valid.swap(false, Ordering::Relaxed);
        let checks = self.restrictions(connection, stmt, valid).await?;
        let value = action(connection).await?;
        verify_step(connection, checks).await?;
        self.immediate_valid.store(true, Ordering::Relaxed);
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
        let mut local_keys = None;
        while let Some(cmd) = parser
            .next_cmd()
            .map_err(|e| Error::Misuse(e.to_string()))?
        {
            let end = parser.offset();
            let step = &sql[start..end];
            match &cmd {
                Cmd::Stmt(stmt @ (Stmt::Insert { .. } | Stmt::Update(_) | Stmt::Delete { .. })) => {
                    let current = match keys.or(local_keys.as_ref()) {
                        Some(current) => current,
                        None => {
                            let current = local_keys.insert(Self::read(connection).await?);
                            current.check_restricted_writes(connection).await?;
                            current
                        }
                    };
                    current
                        .write_step(connection, stmt, async |c| c.execute_batch(step).await)
                        .await?;
                }
                _ => {
                    // Schema scripts start without cached keys. Every DDL
                    // statement invalidates their private schema and results.
                    if !matches!(cmd, Cmd::Stmt(Stmt::Select(_) | Stmt::Pragma { .. })) {
                        local_keys = None;
                    }
                    connection.execute_batch(step).await?;
                }
            }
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
        let rowid_alias = if self.columns.iter().any(|(_, parent)| parent.is_empty()) {
            // REFERENCES parent without a column list targets its primary key.
            let primary = primary_key(connection, &parent_table).await?;
            if primary.len() != self.columns.len() {
                return Err(Error::Constraint("foreign key mismatch".into()));
            }
            for ((_, parent), name) in self.columns.iter_mut().zip(primary) {
                *parent = name;
            }
            None
        } else {
            let parent = ParentDefinition::read(parent_sql)?;
            self.check_index_collations(connection, &parent_table, &parent.collations)
                .await?;
            parent.rowid_alias
        };
        let mut matches = Vec::new();
        for (from, to) in &self.columns {
            // Put the parent on the left to use its collation. Unary + removes
            // the child column's affinity for SQLite-style comparisons.
            matches.push(format!("p.{} = +c.{}", identifier(to), identifier(from)));
        }
        let matches = matches.join(" AND ");
        if let Some(rowid) = rowid_alias.filter(
            |name| matches!(&self.columns[..], [(_, to)] if to.eq_ignore_ascii_case(name.as_str())),
        ) {
            // A matching parent row always has a rowid. The left join avoids
            // running a correlated subquery over each child row.
            let rowid = identifier(rowid.as_str());
            return Ok(format!(
                "SELECT 1 FROM main.{child} AS c NOT INDEXED
                 LEFT JOIN main.{parent_table} AS p ON {matches}
                 WHERE {non_null} AND p.{rowid} IS NULL LIMIT 1"
            ));
        }
        Ok(format!(
            "{scan} AND NOT EXISTS (SELECT 1 FROM main.{parent_table} AS p WHERE {matches}) LIMIT 1"
        ))
    }

    // For an explicit parent key, a UNIQUE index must use the collation
    // declared on each parent column. Comparing the stored values alone
    // cannot catch an invalid index when the strings happen to be identical.
    async fn check_index_collations(
        &self,
        connection: &Connection,
        table: &str,
        declared: &BTreeMap<String, Name>,
    ) -> Result<()> {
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

#[derive(Default)]
struct ParentDefinition {
    collations: BTreeMap<String, Name>,
    rowid_alias: Option<Name>,
}

impl ParentDefinition {
    // table_info omits declared collations. Parse the table once to compare
    // them to index_xinfo and recognize inline INTEGER PRIMARY KEY aliases.
    fn read(sql: &str) -> Result<Self> {
        let mut definition = Self::default();
        if let Stmt::CreateTable {
            body:
                CreateTableBody::ColumnsAndConstraints {
                    columns,
                    constraints,
                    options,
                },
            ..
        } = parse_statement(sql)?
        {
            let inline_rowid = !options.contains_without_rowid()
                && !constraints
                    .iter()
                    .any(|item| matches!(item.constraint, TableConstraint::PrimaryKey { .. }));
            for column in columns {
                let integer = inline_rowid
                    && column.col_type.is_some_and(|ty| {
                        ty.name.eq_ignore_ascii_case("INTEGER")
                            && ty.size.is_none()
                            && !ty.is_array()
                    });
                for item in column.constraints {
                    match item.constraint {
                        ColumnConstraint::Collate { collation_name } => {
                            definition.collations.insert(
                                column.col_name.as_str().to_ascii_lowercase(),
                                collation_name,
                            );
                        }
                        ColumnConstraint::PrimaryKey {
                            order: None | Some(SortOrder::Asc),
                            ..
                        } if integer => definition.rowid_alias = Some(column.col_name.clone()),
                        _ => {}
                    }
                }
            }
        }
        Ok(definition)
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Database;
    use futures_executor::block_on;

    const INCREMENT: &str = "UPDATE ticks SET v=v+1";
    const SCHEMA: &str = "CREATE TABLE parent(id INTEGER PRIMARY KEY);
         CREATE TABLE child(id INTEGER REFERENCES parent(id));
         CREATE TABLE ticks(v INTEGER);
         INSERT INTO ticks VALUES(0);
         INSERT INTO parent VALUES(1);
         INSERT INTO child VALUES(1);";

    #[test]
    fn only_inline_integer_primary_keys_qualify_as_rowid_aliases() -> Result<()> {
        for (columns, tail, expected) in [
            ("[Row Key] integer PRIMARY KEY", "", Some("Row Key")),
            ("id INTEGER PRIMARY KEY ASC, v TEXT", "STRICT", Some("id")),
            ("id INTEGER PRIMARY KEY DESC", "", None),
            ("id INT PRIMARY KEY", "", None),
            ("id INTEGER(8) PRIMARY KEY", "", None),
            ("id INTEGER PRIMARY KEY", "WITHOUT ROWID", None),
            ("id INTEGER, PRIMARY KEY(id)", "", None),
            ("id INTEGER, v TEXT, PRIMARY KEY(id,v)", "", None),
        ] {
            let sql = format!("CREATE TABLE p({columns}) {tail}");
            let definition = ParentDefinition::read(&sql)?;
            assert_eq!(
                definition.rowid_alias.as_ref().map(Name::as_str),
                expected,
                "{sql}"
            );
        }
        Ok(())
    }

    fn scans(keys: &ForeignKeys, child: &str) -> usize {
        keys.checks
            .iter()
            .find(|c| c.child == child)
            .unwrap()
            .scans
            .load(Ordering::Relaxed)
    }

    #[test]
    fn unrelated_writes_scan_once_and_deferred_keys_scan_at_commit() -> anyhow::Result<()> {
        block_on(async {
            let dir = tempfile::tempdir()?;
            let db = Database::open(dir.path().join("scans.db")).await?;
            let c = db.connect_native().await?;
            c.execute_batch(SCHEMA).await?;
            c.execute_batch(
                "CREATE TABLE later(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)",
            )
            .await?;
            let cache = SchemaCache::default();
            for transaction in 1..=2 {
                let keys = cache.current(&c).await?;
                c.execute("BEGIN IMMEDIATE", ()).await?;
                for _ in 0..10 {
                    keys.write(&c, INCREMENT, async |c| c.execute(INCREMENT, ()).await)
                        .await?;
                }
                ForeignKeys::script(
                    &c,
                    Some(&keys),
                    "UPDATE main.ticks SET v=v+1; UPDATE ticks SET v=v+1;",
                )
                .await?;
                assert_eq!(scans(&keys, "child"), transaction);
                assert_eq!(scans(&keys, "later"), transaction - 1);
                keys.verify(&c).await?;
                assert_eq!(scans(&keys, "child"), transaction);
                assert_eq!(scans(&keys, "later"), transaction);
                c.execute("COMMIT", ()).await?;
            }
            let keys = cache.current(&c).await?;
            c.execute("BEGIN IMMEDIATE", ()).await?;
            ForeignKeys::script(
                &c,
                Some(&keys),
                "UPDATE ticks SET v=0; UPDATE main.[PaReNt] SET id=id; DELETE FROM \"ChIlD\";",
            )
            .await?;
            assert_eq!(scans(&keys, "child"), 5);
            c.execute("ROLLBACK", ()).await?;
            Ok(())
        })
    }

    #[test]
    fn related_writes_reuse_other_checks_only_without_indirect_writes() -> anyhow::Result<()> {
        block_on(async {
            for extra_schema in [
                "",
                "CREATE TRIGGER relay AFTER UPDATE ON parent BEGIN
                     UPDATE other_parent SET id=id; END;",
                "CREATE TEMP TRIGGER relay AFTER UPDATE ON main.parent BEGIN
                     UPDATE other_parent SET id=id; END;",
                "CREATE TABLE detail(id INTEGER REFERENCES child(row_key) ON UPDATE CASCADE);",
            ] {
                let dir = tempfile::tempdir()?;
                let db = Database::open(dir.path().join("related.db")).await?;
                let c = db.connect_native().await?;
                c.execute_batch(
                    "CREATE TABLE parent(id INTEGER PRIMARY KEY);
                     CREATE TABLE child(row_key INTEGER PRIMARY KEY, id INTEGER REFERENCES parent(id));
                     CREATE TABLE other_parent(id INTEGER PRIMARY KEY);
                     CREATE TABLE other_child(id INTEGER REFERENCES other_parent(id));
                     INSERT INTO parent VALUES(1);
                     INSERT INTO child VALUES(1, 1);
                     INSERT INTO other_parent VALUES(1);
                     INSERT INTO other_child VALUES(1);",
                )
                .await?;
                if !extra_schema.is_empty() {
                    c.execute_batch(extra_schema).await?;
                }
                let keys = ForeignKeys::read(&c).await?;
                c.execute("BEGIN IMMEDIATE", ()).await?;
                let update = "UPDATE main.[PaReNt] SET id=id";
                for _ in 0..3 {
                    keys.write(&c, update, async |c| c.execute(update, ()).await)
                        .await?;
                }
                keys.verify(&c).await?;
                assert_eq!(scans(&keys, "child"), 3, "{extra_schema}");
                let expected = if extra_schema.is_empty() { 1 } else { 3 };
                assert_eq!(scans(&keys, "other_child"), expected, "{extra_schema}");
                c.execute("COMMIT", ()).await?;
            }
            Ok(())
        })
    }

    #[test]
    fn failed_or_cancelled_write_forces_revalidation() -> anyhow::Result<()> {
        block_on(async {
            let dir = tempfile::tempdir()?;
            let db = Database::open(dir.path().join("interrupted.db")).await?;
            let c = db.connect_native().await?;
            c.execute_batch(SCHEMA).await?;
            // Model an engine error after changing rows. The driver cannot
            // enforce the constraint for us in this test.
            c.execute("PRAGMA foreign_keys=OFF", ()).await?;
            for cancel in [false, true] {
                let keys = ForeignKeys::read(&c).await?;
                c.execute("BEGIN IMMEDIATE", ()).await?;
                keys.write(&c, INCREMENT, async |c| c.execute(INCREMENT, ()).await)
                    .await?;
                assert_eq!(scans(&keys, "child"), 1);
                let delete = "DELETE FROM parent";
                {
                    let changed = AtomicBool::new(false);
                    let mut write = std::pin::pin!(keys.write(&c, delete, async |c| {
                        c.execute(delete, ()).await?;
                        changed.store(true, Ordering::Relaxed);
                        if cancel {
                            std::future::pending::<()>().await;
                        }
                        Err::<(), _>(Error::Misuse("interrupted write".into()))
                    }));
                    std::future::poll_fn(|cx| {
                        use std::{future::Future, task::Poll};
                        match write.as_mut().poll(cx) {
                            Poll::Pending if cancel && changed.load(Ordering::Relaxed) => {
                                Poll::Ready(())
                            }
                            Poll::Pending => Poll::Pending,
                            Poll::Ready(result) => {
                                assert!(!cancel && result.is_err());
                                Poll::Ready(())
                            }
                        }
                    })
                    .await;
                    assert!(changed.load(Ordering::Relaxed));
                }
                assert!(matches!(keys.verify(&c).await, Err(Error::Constraint(_))));
                assert_eq!(scans(&keys, "child"), 2);
                c.execute("ROLLBACK", ()).await?;
            }
            Ok(())
        })
    }
}
