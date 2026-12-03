// SQLite 数据访问层（Node 内置 node:sqlite，零第三方依赖）
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS weather_hour (
  date          TEXT NOT NULL,
  hour          INTEGER NOT NULL,
  water_m       REAL NOT NULL,
  visibility_m  REAL NOT NULL,
  PRIMARY KEY (date, hour)
);

CREATE TABLE IF NOT EXISTS sailing (
  id                    TEXT PRIMARY KEY,
  date                  TEXT NOT NULL,
  depart_min            INTEGER NOT NULL,
  direction             TEXT NOT NULL,
  kind                  TEXT NOT NULL,            -- regular | hazmat | extra | buffer
  status                TEXT NOT NULL DEFAULT 'scheduled', -- scheduled|planned|suspended|completed|cancelled
  seq                   INTEGER NOT NULL,
  water_m               REAL,
  visibility_m          REAL,
  slope_low_deg         REAL,
  slope_std_deg         REAL,
  stop_code             TEXT,
  stop_reason           TEXT,
  capacity_length_m     REAL NOT NULL,
  capacity_weight_t     REAL NOT NULL,
  buffer_for_sailing_id TEXT,
  reason                TEXT,
  operator              TEXT,
  created_at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sailing_date ON sailing(date, direction, depart_min);

CREATE TABLE IF NOT EXISTS reservation (
  id                  TEXT PRIMARY KEY,
  sailing_id          TEXT NOT NULL,             -- 原始预约航次
  assigned_sailing_id TEXT,                      -- 实际排船航次
  date                TEXT NOT NULL,
  direction           TEXT NOT NULL,
  passenger_name      TEXT NOT NULL,
  phone               TEXT NOT NULL,
  plate               TEXT NOT NULL,
  vehicle_type        TEXT NOT NULL,
  length_m            REAL NOT NULL,
  gross_weight_t      REAL NOT NULL,
  low_chassis         INTEGER NOT NULL DEFAULT 0,
  articulated         INTEGER NOT NULL DEFAULT 0,
  heavy_loaded        INTEGER NOT NULL DEFAULT 0,
  hazmat_class        TEXT,
  hazmat_un           TEXT,
  hazmat_material     TEXT,
  fare_amount         REAL NOT NULL,
  fare_detail         TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'booked',
  source              TEXT NOT NULL DEFAULT 'app',
  created_at          TEXT NOT NULL,
  note                TEXT
);
CREATE INDEX IF NOT EXISTS idx_res_sailing  ON reservation(sailing_id);
CREATE INDEX IF NOT EXISTS idx_res_assigned ON reservation(assigned_sailing_id);
CREATE INDEX IF NOT EXISTS idx_res_date     ON reservation(date);
CREATE INDEX IF NOT EXISTS idx_res_phone   ON reservation(phone);

CREATE TABLE IF NOT EXISTS loading_item (
  sailing_id     TEXT NOT NULL,
  reservation_id TEXT NOT NULL PRIMARY KEY,
  ramp           TEXT NOT NULL,                 -- low | std
  seq            INTEGER NOT NULL,
  length_m       REAL NOT NULL,
  weight_t       REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_loading_sailing ON loading_item(sailing_id);

CREATE TABLE IF NOT EXISTS notification (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  phone          TEXT NOT NULL,
  reservation_id TEXT,
  sailing_id     TEXT,
  channel        TEXT NOT NULL DEFAULT 'sms',   -- sms | app_push
  template       TEXT NOT NULL,
  content        TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'sent',
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notif_phone ON notification(phone);

CREATE TABLE IF NOT EXISTS op_event (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts        TEXT NOT NULL,
  kind      TEXT NOT NULL,
  ref_type  TEXT,
  ref_id    TEXT,
  message   TEXT NOT NULL,
  detail    TEXT
);
`;

export type Db = DatabaseSync;

export function openDb(filePath: string): Db {
  if (filePath !== ':memory:') {
    mkdirSync(dirname(filePath), { recursive: true });
  }
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = DELETE;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  return db;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** node:sqlite 返回 null 原型对象，这里统一转成普通对象/行类型 */
export function rows<T = Record<string, unknown>>(res: unknown): T[] {
  return (res as { rows?: T[] }).rows ?? (res as T[]);
}
