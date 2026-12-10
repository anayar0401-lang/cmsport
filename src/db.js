import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { nowIST } from './logic.js';

export function openDb(path = process.env.DB_PATH || './data/cmsport.db') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS venue (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      name TEXT NOT NULL,
      area TEXT,
      upi_id TEXT,
      owner_phone TEXT,
      open_hour INTEGER NOT NULL DEFAULT 6,
      close_hour INTEGER NOT NULL DEFAULT 24,
      slot_minutes INTEGER NOT NULL DEFAULT 60,
      platforms TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE IF NOT EXISTS courts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      sport TEXT NOT NULL,
      price_per_hour INTEGER NOT NULL,
      peak_price_per_hour INTEGER,
      sort INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      court_id INTEGER NOT NULL REFERENCES courts(id),
      date TEXT NOT NULL,
      start REAL NOT NULL,
      duration REAL NOT NULL,
      customer_name TEXT,
      phone TEXT,
      source TEXT NOT NULL,
      external_ref TEXT,
      amount INTEGER NOT NULL DEFAULT 0,
      paid_amount INTEGER NOT NULL DEFAULT 0,
      paid_via TEXT,
      status TEXT NOT NULL DEFAULT 'confirmed',
      conflict INTEGER NOT NULL DEFAULT 0,
      payment_link TEXT,
      payment_link_id TEXT,
      pay_token TEXT,
      reminded_at TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS bookings_day ON bookings(date, court_id);

    CREATE TABLE IF NOT EXISTS sync_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
      platform TEXT NOT NULL,
      action TEXT NOT NULL,
      done_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER REFERENCES bookings(id) ON DELETE SET NULL,
      to_phone TEXT NOT NULL,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  return db;
}

/** Fill an empty database with a demo Mumbai venue so the prototype has something to show. */
export function seedIfEmpty(db) {
  const has = db.prepare('SELECT COUNT(*) AS n FROM venue').get().n;
  if (has) return false;
  db.prepare(
    `INSERT INTO venue (id, name, area, upi_id, owner_phone, open_hour, close_hour, slot_minutes, platforms)
     VALUES (1, ?, ?, ?, ?, 6, 24, 60, ?)`,
  ).run('Demo Sports Arena', 'Andheri West, Mumbai', 'demoarena@okaxis', '', JSON.stringify(['playo', 'hudle', 'district']));

  const courts = [
    ['Box Cricket 1', 'Box cricket', 1200, 1800],
    ['Box Cricket 2', 'Box cricket', 1200, 1800],
    ['Pickleball 1', 'Pickleball', 800, 1000],
    ['Padel 1', 'Padel', 2000, 2500],
  ];
  const insCourt = db.prepare('INSERT INTO courts (name, sport, price_per_hour, peak_price_per_hour, sort) VALUES (?, ?, ?, ?, ?)');
  courts.forEach((c, i) => insCourt.run(c[0], c[1], c[2], c[3], i));

  const { date } = nowIST();
  const ins = db.prepare(
    `INSERT INTO bookings (court_id, date, start, duration, customer_name, phone, source, external_ref, amount, paid_amount, paid_via)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const demo = [
    [1, 7, 'Morning regulars', '9820012345', 'phone', null, 1200, 1200, 'upi'],
    [1, 19, 'Rahul S', '9819098190', 'playo', 'PLY-88231', 1800, 1800, 'platform'],
    [1, 20, 'Office team', '9930099300', 'walkin', null, 1800, 0, null],
    [2, 20, 'Aman K', '9867098670', 'hudle', 'HDL-44120', 1800, 1800, 'platform'],
    [2, 21, 'Weekend XI', '9004590045', 'phone', null, 1800, 500, 'cash'],
    [3, 18, 'Neha P', '9769097690', 'district', 'DST-10293', 1000, 1000, 'platform'],
    [4, 8, 'Karan M', '9821198211', 'walkin', null, 2000, 2000, 'cash'],
    [4, 21, 'Padel group', '9833398333', 'phone', null, 2500, 0, null],
  ];
  for (const d of demo) ins.run(d[0], date, d[1], d[2], `91${d[3]}`, d[4], d[5], d[6], d[7], d[8]);
  return true;
}
