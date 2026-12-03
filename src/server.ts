// 渡口过渡预约后台 —— HTTP API（Node 内置 http，零第三方框架）
// 启动：npm start （默认 data/ferry.db，可用 FERRY_DB 环境变量覆盖，PORT 改端口）
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, type Db } from './db.ts';
import * as eng from './engine.ts';
import {
  FERRY_CAPACITY, HAZMAT_BUFFER_SLOTS, RAMP_GEOMETRY, VEHICLE_CATALOG, VEHICLE_TYPE_ORDER,
  VISIBILITY_RULES, WATER_RULES,
} from './catalog.ts';
import { DRILL_DAYS, DRILL_START_DATE, addDays } from './weather.ts';
import { ApiError } from './catalog.ts';

interface JsonResponse extends ServerResponse {
  json: (status: number, body: unknown) => void;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return await new Promise((resolveBody, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1_000_000) { reject(new ApiError(413, 'BODY_TOO_LARGE', '请求体超过 1MB')); req.destroy(); return; }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!raw.trim()) return resolveBody({});
      try { resolveBody(JSON.parse(raw) as Record<string, unknown>); }
      catch { reject(new ApiError(400, 'BAD_JSON', '请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

function qs(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  url.searchParams.forEach((v, k) => { out[k] = v; });
  return out;
}

type Handler = (req: IncomingMessage, res: JsonResponse, ctx: { db: Db; params: Record<string, string>; query: Record<string, string>; body: Record<string, unknown>; url: URL }) => Promise<unknown> | unknown;

interface Route { method: string; pattern: RegExp; keys: string[]; handler: Handler; }

function route(method: string, path: string, handler: Handler): Route {
  const keys: string[] = [];
  const pattern = new RegExp(`^${path.replace(/:[A-Za-z]+/g, (m) => { keys.push(m.slice(1)); return '([^/]+)'; })}$`);
  return { method, pattern, keys, handler };
}

export function createApp(db: Db): Server {
  const routes: Route[] = [
    route('GET', '/api/health', () => ({
      service: 'jiangbian-ferry-reservation',
      status: 'ok',
      time: new Date().toISOString(),
      node: process.version,
    })),

    route('GET', '/api/config', () => ({
      ferry: FERRY_CAPACITY,
      ramp: RAMP_GEOMETRY,
      waterRules: WATER_RULES,
      visibilityRules: VISIBILITY_RULES,
      hazmatBufferSlots: HAZMAT_BUFFER_SLOTS,
      drillWeek: { startDate: DRILL_START_DATE, days: DRILL_DAYS },
      directions: [
        { code: 'NS', name: '江北→江南' },
        { code: 'SN', name: '江南→江北' },
      ],
      vehicleTypes: VEHICLE_TYPE_ORDER.map((k) => ({
        key: k,
        label: VEHICLE_CATALOG[k].label,
        lengthM: VEHICLE_CATALOG[k].lengthM,
        weightT: VEHICLE_CATALOG[k].weightT,
        baseFare: VEHICLE_CATALOG[k].baseFare,
        perTonFare: VEHICLE_CATALOG[k].perTonFare,
        articulated: !!VEHICLE_CATALOG[k].articulated,
        hazmat: !!VEHICLE_CATALOG[k].hazmat,
      })),
    })),

    route('GET', '/api/weather', (_req, _res, { query }) => {
      const date = query.date ?? DRILL_START_DATE;
      const rows = db.prepare('SELECT * FROM weather_hour WHERE date = ? ORDER BY hour').all(date);
      return { date, hours: rows };
    }),

    route('GET', '/api/sailings', (_req, _res, { query }) => ({
      sailings: eng.listSailings(db, { date: query.date, direction: query.direction, kind: query.kind }),
    })),

    route('POST', '/api/sailings/extra', async (_req, _res, { body }) => {
      const s = eng.createExtraSailing(db, {
        date: String(body.date ?? ''),
        departTime: String(body.departTime ?? ''),
        direction: body.direction === 'SN' ? 'SN' : 'NS',
        reason: body.reason ? String(body.reason) : undefined,
        operator: body.operator ? String(body.operator) : undefined,
      });
      return { sailing: s };
    }),

    route('POST', '/api/sailings/hazmat', async (_req, _res, { body }) => {
      const tankers = Array.isArray(body.tankers) ? body.tankers as Record<string, unknown>[] : [];
      if (tankers.length === 0) throw new ApiError(400, 'NO_TANKERS', '危化品专班至少需要 1 辆罐车（tankers 数组）');
      const result = eng.createHazmatSailing(db, {
        date: String(body.date ?? ''),
        departTime: String(body.departTime ?? ''),
        direction: body.direction === 'SN' ? 'SN' : 'NS',
        operator: body.operator ? String(body.operator) : undefined,
        reason: body.reason ? String(body.reason) : undefined,
        tankers: tankers.map((t) => ({
          passengerName: t.passengerName ? String(t.passengerName) : undefined,
          phone: String(t.phone ?? ''),
          plate: String(t.plate ?? ''),
          material: t.material ? String(t.material) : undefined,
          hazmatClass: t.hazmatClass ? String(t.hazmatClass) : undefined,
          un: t.un ? String(t.un) : undefined,
          lengthM: typeof t.lengthM === 'number' ? t.lengthM : undefined,
          grossWeightT: typeof t.grossWeightT === 'number' ? t.grossWeightT : undefined,
        })),
      });
      return {
        sailing: result.sailing,
        buffers: result.buffers,
        tankers: result.tankers,
        moved: result.moved,
        notifications: result.notifications,
      };
    }),

    route('GET', '/api/sailings/:id', (_req, _res, { params }) => eng.getSailingDetail(db, params.id)),

    route('POST', '/api/sailings/:id/suspend', async (_req, _res, { params, body }) => {
      const reason = String(body.reason ?? '人工停航');
      return eng.suspendSailing(db, params.id, reason);
    }),

    route('POST', '/api/reservations', async (_req, _res, { body }) => {
      const result = eng.createReservation(db, {
        passengerName: body.passengerName ? String(body.passengerName) : undefined,
        phone: String(body.phone ?? ''),
        plate: String(body.plate ?? ''),
        vehicleType: String(body.vehicleType ?? ''),
        lengthM: typeof body.lengthM === 'number' ? body.lengthM : undefined,
        grossWeightT: typeof body.grossWeightT === 'number' ? body.grossWeightT : undefined,
        lowChassis: Boolean(body.lowChassis),
        articulated: Boolean(body.articulated),
        hazmatClass: body.hazmatClass ? String(body.hazmatClass) : undefined,
        hazmatUn: body.hazmatUn ? String(body.hazmatUn) : undefined,
        hazmatMaterial: body.hazmatMaterial ? String(body.hazmatMaterial) : undefined,
        date: body.date ? String(body.date) : undefined,
        departTime: body.departTime ? String(body.departTime) : undefined,
        direction: body.direction === 'SN' ? 'SN' : body.direction === 'NS' ? 'NS' : undefined,
        sailingId: body.sailingId ? String(body.sailingId) : undefined,
        source: body.source ? String(body.source) : 'app',
      });
      return { reservation: result.reservation, sailing: result.sailing, fare: result.quote };
    }),

    route('GET', '/api/reservations', (_req, _res, { query }) => ({
      reservations: eng.listReservations(db, {
        phone: query.phone, date: query.date, status: query.status, sailingId: query.sailingId,
      }),
    })),

    route('GET', '/api/reservations/:id', (_req, _res, { params }) => {
      const r = eng.getReservation(db, params.id);
      if (!r) throw new ApiError(404, 'RESERVATION_NOT_FOUND', `预约不存在：${params.id}`);
      const sailing = eng.getSailing(db, eng.effectiveSailingId(r));
      return { reservation: r, sailing };
    }),

    route('POST', '/api/reservations/:id/cancel', (_req, _res, { params }) => ({
      reservation: eng.cancelReservation(db, params.id),
    })),

    route('POST', '/api/operations/allocate-day', async (_req, _res, { body }) => {
      const date = String(body.date ?? '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ApiError(400, 'BAD_DATE', 'date 应为 YYYY-MM-DD');
      return eng.allocateDay(db, date);
    }),

    route('POST', '/api/operations/dispatch', async (_req, _res, { body }) => {
      const date = body.date ? String(body.date) : undefined;
      return eng.dispatchUnplaced(db, { date });
    }),

    route('POST', '/api/operations/weather-response', async (_req, _res, { body }) => {
      const date = String(body.date ?? '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ApiError(400, 'BAD_DATE', 'date 应为 YYYY-MM-DD');
      return eng.weatherResponse(db, date);
    }),

    route('GET', '/api/notifications', (_req, _res, { query }) => ({
      notifications: eng.listNotifications(db, { phone: query.phone, limit: query.limit ? Number(query.limit) : 100 }),
    })),

    route('GET', '/api/reports/day', (_req, _res, { query }) => {
      const date = query.date ?? DRILL_START_DATE;
      return eng.dayReport(db, date);
    }),

    route('GET', '/api/reports/week', (_req, _res, { query }) => {
      const start = query.startDate ?? DRILL_START_DATE;
      const days = Array.from({ length: DRILL_DAYS }, (_, i) => eng.dayReport(db, addDays(start, i)));
      return { startDate: start, days };
    }),

    route('GET', '/api/events', (_req, _res, { query }) => {
      const limit = Math.min(Number(query.limit ?? 100), 500);
      const events = db.prepare('SELECT * FROM op_event ORDER BY id DESC LIMIT ?').all(limit);
      return { events };
    }),
  ];

  const server = createServer(async (req, res) => {
    const jsonRes = res as JsonResponse;
    jsonRes.json = (status, body) => sendJson(res, status, body);
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname.replace(/\/+$/, '') || '/';
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        });
        res.end();
        return;
      }
      const body = req.method === 'POST' ? await readBody(req) : {};
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = path.match(r.pattern);
        if (!m) continue;
        const params: Record<string, string> = {};
        r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
        const result = await r.handler(req, jsonRes, { db, params, query: qs(url), body, url });
        if (!res.writableEnded) sendJson(res, 200, { ok: true, data: result });
        return;
      }
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `无此接口：${req.method} ${path}` } });
    } catch (err) {
      if (err instanceof ApiError) {
        sendJson(res, err.status, { ok: false, error: { code: err.code, message: err.message, details: err.details ?? null } });
      } else {
        console.error('[server error]', err);
        sendJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: err instanceof Error ? err.message : String(err) } });
      }
    }
  });

  return server;
}

// 直接运行：打开默认库并监听
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const dbPath = process.env.FERRY_DB ?? resolve('data/ferry.db');
  const db = openDb(dbPath);
  const server = createApp(db);
  const port = Number(process.env.PORT ?? 8787);
  server.listen(port, '127.0.0.1', () => {
    console.log(`江城渡口过渡预约后台已启动`);
    console.log(`  API:   http://127.0.0.1:${port}/api/health`);
    console.log(`  文档:  docs/API.md`);
    console.log(`  数据库: ${dbPath}`);
    console.log(`  提示:  首次运行请先执行 npm run seed 生成演练数据；npm run drill 可一键跑完整演练。`);
  });
  const shutdown = () => { db.close(); server.close(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
