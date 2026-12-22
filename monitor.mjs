import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { matches, observationTime } from './conditions.mjs';
import { expiryAt, stages, requireValid, marketValue } from './protocol.mjs';
function current(t, now, maxAge) {
  return Number.isSafeInteger(t) && t > 0 && now - t <= maxAge && t <= now + 1500;
}

const validKey = (key) => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key);
function digest(key) {
  requireValid(validKey(key), "Invalid watch key");
  return createHash('sha256').update(key, 'hex').digest('hex');
}
export const databasePath = (data, network) => join(data, 'kit-' + network + '.sqlite');

// Only the local kit opens this database. Do not use the former web server data directory.
export function openMonitor(c, clock = Date.now) {
  mkdirSync(c.data, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(databasePath(c.data, c.network));
  db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS watches (
 id TEXT PRIMARY KEY, generation TEXT NOT NULL DEFAULT '', plan TEXT NOT NULL,
 created INTEGER NOT NULL, expires INTEGER NOT NULL,
 events TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'watching', ended INTEGER
 ) STRICT;
 CREATE INDEX IF NOT EXISTS active ON watches(status,expires);`);
  // Old records keep their original key, timestamps and history. Check under
  // the write lock so two processes upgrading the same file cannot race.
  transaction(() => {
    if (!db.prepare('PRAGMA table_info(watches)').all().some(column => column.name === 'generation'))
      db.exec("ALTER TABLE watches ADD COLUMN generation TEXT NOT NULL DEFAULT ''");
  });
  const select = db.prepare('SELECT * FROM watches WHERE id=?');
  const remove = db.prepare('DELETE FROM watches WHERE id=?');
  const expire = db.prepare(
    "UPDATE watches SET status='expired',ended=expires WHERE status='watching' AND expires<=?",
  );
  const clean = db.prepare('DELETE FROM watches WHERE ended IS NOT NULL AND ended<=?');
  const count = db.prepare('SELECT count(*) AS total, count(ended) AS closed FROM watches');
  const insert = db.prepare('INSERT INTO watches(id,generation,plan,created,expires) VALUES(?,hex(randomblob(16)),?,?,?)');
  const cancel = db.prepare("UPDATE watches SET status='cancelled',ended=? WHERE id=? AND status='watching'");
  const write = db.prepare(
    "UPDATE watches SET status=?,events=?,ended=? WHERE id=? AND status='watching' AND events=?",
  );
  function sweep(now) {
    expire.run(now);
    clean.run(now - c.retention * 86400000);
  }
  function view(row, previous) {
    if (!row || (previous && row.generation !== previous.generation)) return null;
    const { plan, status, created, expires, events } = row;
    // Offline history remains readable even if a market is no longer listed.
    const record = { plan: JSON.parse(plan), status, created, expires, events: JSON.parse(events) };
    // Internal cursor for watchFile. Keep the public history and CLI JSON unchanged.
    return Object.defineProperty(record, 'generation', { value: row.generation });
  }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  function create(key, plan) {
    const id = digest(key);
    stages(plan, c);
    return transaction(() => {
      const now = clock();
      sweep(now);
      const existing = select.get(id);
      if (existing) return existing.plan === JSON.stringify(plan) ? view(existing) : { error: 'conflict' };
      // Opening the price feed can take us past the deadline. Keep v1's millisecond start.
      const expires = plan.version === 1 ? now + plan.duration * 1000 : expiryAt(plan, Math.floor(now / 1000)) * 1000;
      const { total, closed } = count.get();
      if (total - closed >= c.maxWatches || total >= c.maxWatches * 5) return { error: 'full' };
      insert.run(id, JSON.stringify(plan), now, expires);
      return view(select.get(id));
    });
  }
  function read(keys, previous) {
    sweep(clock());
    if (keys == null) return db.prepare('SELECT * FROM watches ORDER BY created DESC').all().map(row => view(row));
    return keys.map((key) => view(select.get(digest(key)), previous));
  }
  function deleteWatch(key) {
    const id = digest(key);
    return transaction(() => {
      sweep(clock());
      return remove.run(id).changes === 1;
    });
  }
  function stop(key, erase = false) {
    if (erase) {
      deleteWatch(key);
      return null;
    }
    const id = digest(key);
    return transaction(() => {
      const now = clock();
      sweep(now);
      cancel.run(now, id);
      return view(select.get(id));
    });
  }
  // Bind a response to the exact run and IF for which the price was requested.
  function observe(frame, key, expected, previousFrameTime = 0) {
    const id = digest(key);
    requireValid(frame.network === c.network, "Network mismatch");
    return transaction(() => {
      const now = clock();
      sweep(now);
      const row = select.get(id);
      if (row?.status !== 'watching' || (expected && row.generation !== expected.generation))
        return { changes: 0 };
      const events = JSON.parse(row.events);
      if (expected && events.length !== expected.events.length) return { changes: 0 };
      requireValid(current(frame.time, now, c.maxAge) && Object.keys(frame.markets).length,
        "Market data is required.");
      const groups = stages(JSON.parse(row.plan), c);
      const stage = groups[events.length];
      const after = Math.max(row.created, events.at(-1)?.time ?? 0, previousFrameTime);
      // Every field used by the IF and its AND checks must be fresh.
      const times = stage.conditions.map(({ block }) => observationTime(frame.markets[block.asset], block.field));
      if (times.some(t => !current(t, now, c.maxAge) || t <= after || t >= row.expires)) return { changes: 0 };
      if (!matches(stage, frame.markets)) return { changes: 0 };
      events.push({
        time: Math.max(...times),
        values: stage.conditions.map(({ block: b }) => marketValue(frame.markets[b.asset], b.field)),
        then: stage.actions.map((a) => a.index),
      });
      const done = events.length === groups.length;
      return write.run(done ? 'matched' : 'watching', JSON.stringify(events), done ? now : null, id, row.events);
    });
  }
  sweep(clock());
  return { create, read, stop, deleteWatch, observe, close: () => db.close() };
}
