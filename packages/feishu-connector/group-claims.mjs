import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

/**
 * Opens a WAL-mode SQLite ledger shared across multiple Feishu bot processes
 * to guarantee atomic single-owner claim of each (chat, message_id) pair.
 */
export function openGroupQueue(sqliteFile) {
  mkdirSync(path.dirname(sqliteFile), { recursive: true });
  const db = new DatabaseSync(sqliteFile, { timeout: 5000 });
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        chat TEXT NOT NULL,
        body TEXT,
        noticed INTEGER DEFAULT 0,
        sending INTEGER DEFAULT 0,
        handle TEXT,
        mail TEXT,
        retry TEXT,
        forward_error TEXT,
        retry_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS pending ON messages(chat) WHERE body IS NOT NULL;
      CREATE TABLE IF NOT EXISTS group_claims (
        chat TEXT NOT NULL,
        id TEXT NOT NULL,
        owner TEXT NOT NULL,
        PRIMARY KEY(chat, id)
      )`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Atomically claims (chat, id) for `owner`.
 * If the primary queue already started sending or holds a delivery receipt (`mail`),
 * ownership is permanently pinned to `main` so a late secondary app cannot duplicate delivery.
 */
export function claimGroup(db, chat, id, owner) {
  db.prepare(`INSERT OR IGNORE INTO group_claims(chat, id, owner) VALUES(?, ?,
    CASE WHEN EXISTS (SELECT 1 FROM messages WHERE chat = ? AND id = ? AND (sending > 0 OR mail IS NOT NULL))
    THEN 'main' ELSE ? END)`).run(chat, id, chat, id, owner);
  return db.prepare('SELECT owner FROM group_claims WHERE chat = ? AND id = ?').get(chat, id).owner === owner;
}

/**
 * Secondary-app entry point: attempts to claim (chat, id) inside an IMMEDIATE transaction.
 * Returns 'claimed', 'delivered' (already delivered by main), or 'pending' (in-flight in main).
 */
export function claimSecondary(sqliteFile, chat, id, owner = 'secondary') {
  using db = openGroupQueue(sqliteFile);
  return transaction(db, () => {
    if (claimGroup(db, chat, id, owner)) return 'claimed';
    return db.prepare('SELECT mail FROM messages WHERE chat = ? AND id = ?').get(chat, id)?.mail ? 'delivered' : 'pending';
  });
}
