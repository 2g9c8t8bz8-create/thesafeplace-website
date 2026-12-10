// A small adapter that gives node:sqlite the same interface as Cloudflare D1
// (prepare().bind().first()/all()/run(), db.batch()), so the app runs unchanged on Node.js.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

class Statement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    return new Statement(this.db, this.sql, params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? Number(p) : p)));
  }
  _stmt() {
    return this.db.raw.prepare(this.sql);
  }
  async first(col) {
    const row = this._stmt().get(...this.params);
    if (!row) return null;
    const plain = { ...row };
    return col ? plain[col] : plain;
  }
  async all() {
    return { results: this._stmt().all(...this.params).map((r) => ({ ...r })), success: true };
  }
  async run() {
    const r = this._stmt().run(...this.params);
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  _runSync() {
    const st = this._stmt();
    if (/^\s*(SELECT|WITH\s+RECURSIVE\s+\w+\(\w+\)\s+AS\s+\(SELECT[^)]*\)\s+SELECT)/i.test(this.sql)) return { results: st.all(...this.params) };
    const r = st.run(...this.params);
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
}

export class NodeD1 {
  constructor(path) {
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  }
  prepare(sql) {
    return new Statement(this, sql);
  }
  async batch(statements) {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const out = statements.map((s) => s._runSync());
      this.raw.exec('COMMIT');
      return out;
    } catch (err) {
      this.raw.exec('ROLLBACK');
      throw err;
    }
  }
  async exec(sql) {
    this.raw.exec(sql);
  }
  migrate(dir) {
    this.raw.exec('CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT)');
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      const done = this.raw.prepare('SELECT 1 FROM d1_migrations WHERE name = ?').get(file);
      if (done) continue;
      this.raw.exec('BEGIN');
      try {
        this.raw.exec(readFileSync(join(dir, file), 'utf8'));
        this.raw.prepare('INSERT INTO d1_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
        this.raw.exec('COMMIT');
        console.log(`Applied migration ${file}`);
      } catch (err) {
        this.raw.exec('ROLLBACK');
        throw err;
      }
    }
  }
}
