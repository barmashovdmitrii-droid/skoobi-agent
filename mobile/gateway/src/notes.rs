//! Private on-device notes. The caller supplies its own application directory.
use rusqlite::{Connection, OpenFlags, params};
use std::path::Path;

const DB_ERROR: &str = "Не удалось открыть или обновить заметки на устройстве.";
const LIMIT: usize = 30;

pub struct Matches {
    pub notes: Vec<String>,
    pub more: bool,
}

fn open(dir: &Path) -> Result<Connection, &'static str> {
    let db = Connection::open_with_flags(
        dir.canonicalize()
            .map_err(|_| DB_ERROR)?
            .join("notes.sqlite3"),
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|_| DB_ERROR)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS notes (body TEXT NOT NULL, searchable TEXT NOT NULL)",
    )
    .map_err(|_| DB_ERROR)?;
    Ok(db)
}

fn matches(db: &Connection, query: &str) -> rusqlite::Result<Matches> {
    let mut statement = db.prepare(
        "SELECT body FROM notes WHERE instr(searchable, ?1) > 0 ORDER BY rowid DESC LIMIT ?2",
    )?;
    let mut notes = statement
        .query_map(
            params![query.trim().to_lowercase(), (LIMIT + 1) as i64],
            |r| r.get(0),
        )?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    let more = notes.len() > LIMIT;
    notes.truncate(LIMIT);
    Ok(Matches { notes, more })
}

pub fn search(dir: &Path, query: &str) -> Result<Matches, &'static str> {
    if query.len() > 8192 {
        return Err("Сократите текст запроса.");
    }
    matches(&open(dir)?, query).map_err(|_| DB_ERROR)
}

pub fn save(dir: &Path, text: &str) -> Result<Matches, &'static str> {
    let text = text.trim();
    if text.is_empty() {
        return Err("Введите текст заметки.");
    }
    if text.len() > 8192 {
        return Err("Слишком длинная заметка. Разделите её на несколько записей.");
    }
    let mut db = open(dir)?;
    let tx = db.transaction().map_err(|_| DB_ERROR)?;
    tx.execute(
        "INSERT INTO notes(body, searchable) VALUES (?1, ?2)",
        params![text, text.to_lowercase()],
    )
    .map_err(|_| DB_ERROR)?;
    let results = matches(&tx, "").map_err(|_| DB_ERROR)?;
    tx.commit().map_err(|_| DB_ERROR)?;
    Ok(results)
}
