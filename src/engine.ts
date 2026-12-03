// 渡口调度核心：天气评估、装载计划（车道/吨位双约束 + 跳板分流）、改配顺延、通知
import { ApiError, FERRY_CAPACITY, VEHICLE_CATALOG, maskPhone, needsLowRamp, quoteFare } from './catalog.ts';
import {
  REASON_TEXT, evaluateWeather, vehicleBlockReason, addDays, hhmm,
  type WeatherPoint,
} from './weather.ts';
import { nowIso, type Db } from './db.ts';
import type {
  MoveRecord, NotificationRow, PlanDateReport, RejectedVehicle,
  ReservationRow, SailingDetail, SailingPlan, SailingRow, WeatherEval,
  WeatherResponseReport,
} from './types.ts';

const ACTIVE_RES = `status != 'cancelled'`;

export function dateCompact(date: string): string {
  return date.replace(/-/g, '');
}

// ---------------------------------------------------------------- 基础查询

export function getSailing(db: Db, id: string): SailingRow | null {
  const row = db.prepare('SELECT * FROM sailing WHERE id = ?').get(id) as unknown as SailingRow | undefined;
  return row ?? null;
}

export function getReservation(db: Db, id: string): ReservationRow | null {
  const row = db.prepare('SELECT * FROM reservation WHERE id = ?').get(id) as unknown as ReservationRow | undefined;
  return row ?? null;
}

export function listSailings(db: Db, filter: { date?: string; direction?: string; kind?: string } = {}): SailingRow[] {
  const where: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const params: any[] = [];
  if (filter.date) { where.push('date = ?'); params.push(filter.date); }
  if (filter.direction) { where.push('direction = ?'); params.push(filter.direction); }
  if (filter.kind) { where.push('kind = ?'); params.push(filter.kind); }
  const sql = `SELECT * FROM sailing ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
               ORDER BY date, depart_min, seq`;
  return db.prepare(sql).all(...params) as unknown as SailingRow[];
}

export function listReservations(db: Db, filter: { phone?: string; date?: string; status?: string; sailingId?: string } = {}): ReservationRow[] {
  const where: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const params: any[] = [];
  if (filter.phone) { where.push('phone = ?'); params.push(filter.phone); }
  if (filter.date) { where.push('date = ?'); params.push(filter.date); }
  if (filter.status) { where.push('status = ?'); params.push(filter.status); }
  if (filter.sailingId) { where.push(`COALESCE(assigned_sailing_id, sailing_id) = ?`); params.push(filter.sailingId); }
  const sql = `SELECT * FROM reservation ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
               ORDER BY created_at, id`;
  return db.prepare(sql).all(...params) as unknown as ReservationRow[];
}

export function getWeatherMap(db: Db, date: string): Map<number, WeatherPoint> {
  const rows = db.prepare('SELECT * FROM weather_hour WHERE date = ?').all(date) as unknown as Array<{
    date: string; hour: number; water_m: number; visibility_m: number;
  }>;
  return new Map(rows.map((r) => [r.hour, { date: r.date, hour: r.hour, waterM: r.water_m, visibilityM: r.visibility_m }]));
}

/** 取航次出发整点的天气（缺测时用相邻小时兜底） */
export function sailingWeather(db: Db, s: SailingRow): WeatherEval & { point: WeatherPoint | null } {
  const map = getWeatherMap(db, s.date);
  const hour = Math.floor(s.depart_min / 60);
  let p = map.get(hour) ?? map.get((hour + 1) % 24) ?? map.get((hour - 1 + 24) % 24) ?? null;
  if (!p) {
    // 没有任何观测时给正常天气（不应发生，种子已构造整周）
    p = { date: s.date, hour, waterM: 8.3, visibilityM: 20000 };
  }
  return { ...evaluateWeather(p.waterM, p.visibilityM, s.depart_min), point: p };
}

export function effectiveSailingId(r: ReservationRow): string {
  return r.assigned_sailing_id ?? r.sailing_id;
}

export function logEvent(db: Db, kind: string, refType: string | null, refId: string | null, message: string, detail: unknown = null): void {
  db.prepare(`INSERT INTO op_event (ts, kind, ref_type, ref_id, message, detail) VALUES (?,?,?,?,?,?)`)
    .run(nowIso(), kind, refType, refId, message, detail === null ? null : JSON.stringify(detail));
}

export function addNotification(
  db: Db,
  n: { phone: string; reservationId?: string | null; sailingId?: string | null; template: string; content: string; channel?: 'sms' | 'app_push' },
): NotificationRow {
  const res = db.prepare(`INSERT INTO notification (phone, reservation_id, sailing_id, channel, template, content, status, created_at)
                         VALUES (?,?,?,?,?,?,'sent',?)`)
    .run(n.phone, n.reservationId ?? null, n.sailingId ?? null, n.channel ?? 'sms', n.template, n.content, nowIso());
  const row = db.prepare('SELECT * FROM notification WHERE id = ?').get(Number(res.lastInsertRowid)) as unknown as NotificationRow;
  return row;
}

export function listNotifications(db: Db, filter: { phone?: string; limit?: number } = {}): NotificationRow[] {
  const limit = Math.min(filter.limit ?? 100, 500);
  if (filter.phone) {
    return db.prepare('SELECT * FROM notification WHERE phone = ? ORDER BY id DESC LIMIT ?').all(filter.phone, limit) as unknown as NotificationRow[];
  }
  return db.prepare('SELECT * FROM notification ORDER BY id DESC LIMIT ?').all(limit) as unknown as NotificationRow[];
}

// ---------------------------------------------------------------- 装载计划

interface PackedItem {
  reservation: ReservationRow;
  ramp: 'low' | 'std';
  seq: number;
}

/** 纯计算：把一个航次的有效预约按双资源（车道长度/吨位） greedy 打包，并做天气/坡度/水位准入 */
export function computePlan(db: Db, s: SailingRow): SailingPlan & { ev: WeatherEval } {
  const ev = sailingWeather(db, s);
  const reservations = db.prepare(
    `SELECT * FROM reservation WHERE ${ACTIVE_RES} AND COALESCE(assigned_sailing_id, sailing_id) = ? ORDER BY id`,
  ).all(s.id) as unknown as ReservationRow[];

  const rejected: RejectedVehicle[] = [];
  const eligible: ReservationRow[] = [];
  const hardSuspended = s.status === 'suspended'; // 人工停航（如大风）或天气停航：一律不装

  for (const r of reservations) {
    const reason = hardSuspended ? 'SAILING_SUSPENDED' : vehicleBlockReason(r, ev, s.kind);
    if (reason) {
      rejected.push({ reservationId: r.id, plate: r.plate, vehicleType: r.vehicle_type, reason, reasonText: REASON_TEXT[reason] ?? reason });
    } else {
      eligible.push(r);
    }
  }

  // 装车顺序：长车/重车优先占位（大件先装、靠甲板前部），同尺寸按预约号
  eligible.sort((a, b) => (b.length_m - a.length_m) || (b.gross_weight_t - a.gross_weight_t) || a.id.localeCompare(b.id));

  const items: PackedItem[] = [];
  let usedLen = 0;
  let usedW = 0;
  for (const r of eligible) {
    if (usedLen + r.length_m > s.capacity_length_m + 1e-9) {
      rejected.push({ reservationId: r.id, plate: r.plate, vehicleType: r.vehicle_type, reason: 'CAPACITY_LENGTH', reasonText: REASON_TEXT.CAPACITY_LENGTH });
      continue;
    }
    if (usedW + r.gross_weight_t > s.capacity_weight_t + 1e-9) {
      rejected.push({ reservationId: r.id, plate: r.plate, vehicleType: r.vehicle_type, reason: 'CAPACITY_WEIGHT', reasonText: REASON_TEXT.CAPACITY_WEIGHT });
      continue;
    }
    usedLen += r.length_m;
    usedW += r.gross_weight_t;
    items.push({ reservation: r, ramp: needsLowRamp(r) ? 'low' : 'std', seq: items.length + 1 });
  }

  return {
    ev,
    items: items.map((it) => ({ ...it.reservation, ramp: it.ramp, seq: it.seq, length_m: it.reservation.length_m, weight_t: it.reservation.gross_weight_t })),
    totals: { count: items.length, lengthM: round1(usedLen), weightT: round1(usedW) },
    remaining: { lengthM: round1(s.capacity_length_m - usedLen), weightT: round1(s.capacity_weight_t - usedW) },
    capacity: { lengthM: s.capacity_length_m, weightT: s.capacity_weight_t },
    rejected,
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** 把计划落库到 loading_item，并回写航次天气快照 */
export function persistPlan(db: Db, s: SailingRow): SailingPlan {
  const plan = computePlan(db, s);
  db.prepare('DELETE FROM loading_item WHERE sailing_id = ?').run(s.id);
  const ins = db.prepare('INSERT INTO loading_item (sailing_id, reservation_id, ramp, seq, length_m, weight_t) VALUES (?,?,?,?,?,?)');
  for (const it of plan.items as Array<ReservationRow & { ramp: 'low' | 'std'; seq: number }>) {
    ins.run(s.id, it.id, it.ramp, it.seq, it.length_m, it.gross_weight_t);
  }
  // 已停航航次保留其停航码/原因（人工停航为 MANUAL，天气停航与评估值一致），不被天气快照覆盖
  const keepStopCode = s.status === 'suspended' ? (s.stop_code ?? plan.ev.stopCode) : plan.ev.stopCode;
  const keepStopReason = s.status === 'suspended' ? (s.stop_reason ?? plan.ev.stopReason) : plan.ev.stopReason;
  db.prepare(
    `UPDATE sailing SET water_m=?, visibility_m=?, slope_low_deg=?, slope_std_deg=?, stop_code=?, stop_reason=?,
       status = CASE WHEN status='suspended' THEN 'suspended' WHEN kind='cancelled' THEN 'cancelled' ELSE 'planned' END
     WHERE id=?`,
  ).run(plan.ev.waterM, plan.ev.visibilityM, plan.ev.slopeLowDeg, plan.ev.slopeStdDeg, keepStopCode, keepStopReason, s.id);
  return plan;
}

export function allocateDay(db: Db, date: string): PlanDateReport {
  const sailings = listSailings(db, { date });
  const report: PlanDateReport = { date, sailings: [], moved: [], unassigned: [], notificationsSent: 0 };
  for (const s of sailings) {
    const plan = persistPlan(db, s);
    report.sailings.push({
      id: s.id,
      departureTime: hhmm(s.depart_min),
      direction: s.direction,
      kind: s.kind,
      status: (db.prepare('SELECT status FROM sailing WHERE id=?').get(s.id) as unknown as SailingRow).status,
      placed: plan.totals.count,
      rejected: plan.rejected.length,
      remainingLengthM: plan.remaining.lengthM,
      remainingWeightT: plan.remaining.weightT,
    });
  }
  return report;
}

export function getSailingDetail(db: Db, id: string): SailingDetail {
  const s = getSailing(db, id);
  if (!s) throw new ApiError(404, 'SAILING_NOT_FOUND', `航次不存在：${id}`);
  const plan = computePlan(db, s);
  const fresh = getSailing(db, id)!;
  return {
    sailing: fresh,
    directionName: s.direction === 'NS' ? '江北→江南' : '江南→江北',
    departureTime: hhmm(s.depart_min),
    weather: plan.ev,
    plan: {
      items: plan.items as SailingPlan['items'],
      totals: plan.totals,
      remaining: plan.remaining,
      capacity: plan.capacity,
      rejected: plan.rejected,
    },
  };
}

// ---------------------------------------------------------------- 改配与通知

function datetimeOf(date: string, departMin: number): number {
  return new Date(`${date}T00:00:00`).getTime() + departMin * 60000;
}

/** 候选航次当前有效预约的聚合占用（含已改配进来的车） */
function effectiveLoad(db: Db, sailingId: string): { lengthM: number; weightT: number; count: number } {
  const row = db.prepare(
    `SELECT COALESCE(SUM(length_m),0) AS l, COALESCE(SUM(gross_weight_t),0) AS w, COUNT(*) AS c
     FROM reservation WHERE ${ACTIVE_RES} AND COALESCE(assigned_sailing_id, sailing_id)=?`,
  ).get(sailingId) as { l: number; w: number; c: number };
  return { lengthM: row.l, weightT: row.w, count: row.c };
}

interface Candidate { sailing: SailingRow; ev: WeatherEval; }

/** 为一辆未排上车的预约寻找最早可顺延的航次（同方向、车型种类匹配、天气准入、容量够） */
export function findCandidate(db: Db, r: ReservationRow, origin: SailingRow): Candidate | null {
  const hazmat = r.vehicle_type === 'hazmat_tanker' || !!r.hazmat_class;
  const start = origin.date;
  const end = addDays(start, 6);
  const candidates = listSailings(db, { direction: r.direction })
    .filter((s) => s.date >= start && s.date <= end)
    .filter((s) => s.id !== origin.id)
    .filter((s) => s.status !== 'suspended' && s.status !== 'cancelled')
    .filter((s) => (hazmat ? s.kind === 'hazmat' : s.kind === 'regular' || s.kind === 'extra'));

  const originDt = datetimeOf(origin.date, origin.depart_min);
  const scored: Candidate[] = [];
  for (const s of candidates) {
    const ev = sailingWeather(db, s);
    if (vehicleBlockReason(r, ev, s.kind)) continue;
    const load = effectiveLoad(db, s.id);
    if (load.lengthM + r.length_m > s.capacity_length_m + 1e-9) continue;
    if (load.weightT + r.gross_weight_t > s.capacity_weight_t + 1e-9) continue;
    scored.push({ sailing: s, ev });
  }
  scored.sort((a, b) => {
    const da = datetimeOf(a.sailing.date, a.sailing.depart_min);
    const db2 = datetimeOf(b.sailing.date, b.sailing.depart_min);
    // 优先顺延到原出发时刻之后的最早航次；之前的作为兜底
    const pa = da < originDt ? 1 : 0;
    const pb = db2 < originDt ? 1 : 0;
    return pa - pb || da - db2;
  });
  return scored[0] ?? null;
}

function reasonForMove(db: Db, r: ReservationRow, origin: SailingRow, forced?: string): string {
  if (forced) return forced;
  const ev = sailingWeather(db, origin);
  if (origin.status === 'suspended') {
    return vehicleBlockReason(r, ev, origin.kind) ?? 'SAILING_SUSPENDED';
  }
  return vehicleBlockReason(r, ev, origin.kind) ?? 'CAPACITY_FULL';
}

function buildMoveNotification(r: ReservationRow, origin: SailingRow, target: SailingRow, reason: string): { template: string; content: string } {
  const originTime = `${origin.date} ${hhmm(origin.depart_min)}`;
  const targetTime = `${target.date} ${hhmm(target.depart_min)}`;
  const dir = r.direction === 'NS' ? '江北→江南' : '江南→江北';
  const plate = r.plate;
  const common = `您预约的 ${originTime} ${dir} 航次 ${origin.id}（车牌 ${plate}）`;
  const rebook = `已为您改配至 ${targetTime} 航次 ${target.id}，请按新航次时间提前 30 分钟到港。`;
  switch (reason) {
    case 'WEATHER_ALL_STOP':
      return {
        template: 'FOG_ALL_STOP_REBOOK',
        content: `【江城渡口】${common} 因大雾能见度低于 500 米全线停航，${rebook} 退票免费，客服 0571-8888XXXX。`,
      };
    case 'WEATHER_NIGHT_STOP':
      return {
        template: 'NIGHT_FOG_REBOOK',
        content: `【江城渡口】${common} 因夜间能见度低于 1000 米夜航停航，${rebook} 退票免费。`,
      };
    case 'LOW_WATER_HEAVY_FORBIDDEN':
      return {
        template: 'LOW_WATER_REBOOK',
        content: `【江城渡口】${common} 因江水水位低于 6.5 米管制线，重载货车原航次不能上船，${rebook}`,
      };
    case 'RAMP_LOW_TOO_STEEP':
      return {
        template: 'RAMP_SLOPE_REBOOK',
        content: `【江城渡口】${common} 因水位涨落致低坡跳板坡度超 9° 安全限值，您的低底盘/拖挂车辆原航次不能上船，${rebook}`,
      };
    case 'HAZMAT_BUFFER':
      return {
        template: 'HAZMAT_BUFFER_REBOOK',
        content: `【江城渡口】${common} 因危化品专班海事安全规定，该航次作为缓冲空班不载车，${rebook}`,
      };
    case 'SAILING_SUSPENDED':
      return {
        template: 'MANUAL_SUSPEND_REBOOK',
        content: `【江城渡口】${common} 因大风等突发原因临时停航，${rebook} 退票免费，客服 0571-8888XXXX。`,
      };
    case 'CAPACITY_FULL':
    default:
      return {
        template: 'CAPACITY_DISPATCH',
        content: `【江城渡口】${common} 节假日高峰原航次车道/吨位已满，码头调度${target.kind === 'extra' ? '加开航次' : '改配'}，${rebook}`,
      };
  }
}

/** 列出当前没有装载项的有效预约（即未排上船的车） */
export function listUnplaced(db: Db, date?: string): ReservationRow[] {
  const sql = `
    SELECT r.* FROM reservation r
    WHERE ${ACTIVE_RES}
      AND NOT EXISTS (SELECT 1 FROM loading_item li WHERE li.reservation_id = r.id)
      ${date ? `AND (r.date = ? OR EXISTS (SELECT 1 FROM sailing s WHERE s.id = COALESCE(r.assigned_sailing_id, r.sailing_id) AND s.date = ?))` : ''}
    ORDER BY r.created_at, r.id`;
  return (date ? db.prepare(sql).all(date, date) : db.prepare(sql).all()) as unknown as ReservationRow[];
}

export interface DispatchResult {
  moved: MoveRecord[];
  unassigned: WeatherResponseReport['unassigned'];
  notifications: NotificationRow[];
}

/** 把所有未排上车的预约改配到候选航次并通知车主 */
export function dispatchUnplaced(db: Db, opts: { date?: string; forcedReason?: string } = {}): DispatchResult {
  const unplaced = listUnplaced(db, opts.date);
  const moved: MoveRecord[] = [];
  const unassigned: DispatchResult['unassigned'] = [];
  const notifications: NotificationRow[] = [];

  for (const r of unplaced) {
    const origin = getSailing(db, effectiveSailingId(r));
    if (!origin) continue;
    const target = findCandidate(db, r, origin);
    if (!target) {
      unassigned.push({ reservationId: r.id, plate: r.plate, reason: 'NO_CAPACITY', reasonText: '一周内未找到满足管制与容量的航次，需人工处理' });
      logEvent(db, 'dispatch_failed', 'reservation', r.id, `无可用航次：${r.plate}`);
      continue;
    }
    const reason = reasonForMove(db, r, origin, opts.forcedReason);
    db.prepare('UPDATE reservation SET assigned_sailing_id = ?, status = ? WHERE id = ?')
      .run(target.sailing.id, 'reassigned', r.id);
    db.prepare('DELETE FROM loading_item WHERE reservation_id = ?').run(r.id);
    persistPlan(db, target.sailing);
    const item = db.prepare('SELECT 1 AS x FROM loading_item WHERE reservation_id = ?').get(r.id);
    if (!item) {
      unassigned.push({ reservationId: r.id, plate: r.plate, reason, reasonText: REASON_TEXT[reason] ?? reason });
      continue;
    }
    const { template, content } = buildMoveNotification(r, origin, target.sailing, reason);
    const notif = addNotification(db, { phone: r.phone, reservationId: r.id, sailingId: target.sailing.id, template, content });
    notifications.push(notif);
    logEvent(db, 'reassign', 'reservation', r.id,
      `${r.plate} ${origin.id}(${hhmm(origin.depart_min)}) → ${target.sailing.id}(${target.sailing.date} ${hhmm(target.sailing.depart_min)}) [${reason}]`);
    moved.push({
      reservationId: r.id, plate: r.plate, vehicleType: r.vehicle_type,
      fromSailingId: origin.id, toSailingId: target.sailing.id,
      toDate: target.sailing.date, toDeparture: hhmm(target.sailing.depart_min),
      reason, reasonText: REASON_TEXT[reason] ?? reason, notified: true,
    });
  }
  return { moved, unassigned, notifications };
}

/** 天气响应：评估当日全部航次 → 停航标记 → 重排 → 自动顺延改配 → 通知 */
export function weatherResponse(db: Db, date: string): WeatherResponseReport {
  const sailings = listSailings(db, { date });
  const suspended: WeatherResponseReport['suspended'] = [];

  for (const s of sailings) {
    const ev = sailingWeather(db, s);
    db.prepare(`UPDATE sailing SET water_m=?, visibility_m=?, slope_low_deg=?, slope_std_deg=?, stop_code=?, stop_reason=? WHERE id=?`)
      .run(ev.waterM, ev.visibilityM, ev.slopeLowDeg, ev.slopeStdDeg, ev.stopCode, ev.stopReason, s.id);
    if (ev.stopCode && s.status !== 'cancelled') {
      db.prepare(`UPDATE sailing SET status='suspended' WHERE id=?`).run(s.id);
      const affected = (db.prepare(
        `SELECT COUNT(*) AS c FROM reservation WHERE ${ACTIVE_RES} AND COALESCE(assigned_sailing_id, sailing_id)=?`,
      ).get(s.id) as { c: number }).c;
      suspended.push({
        sailingId: s.id, departureTime: hhmm(s.depart_min), direction: s.direction,
        stopCode: ev.stopCode, reason: ev.stopReason ?? ev.stopCode,
        visibilityM: ev.visibilityM, waterM: ev.waterM, affected,
      });
      logEvent(db, 'weather_suspend', 'sailing', s.id, `${s.id} 停航：${ev.stopReason}（影响预约 ${affected} 辆）`, ev);
    }
  }

  allocateDay(db, date);
  const dispatch = dispatchUnplaced(db, { date });

  return {
    date, suspended, moved: dispatch.moved, unassigned: dispatch.unassigned,
    notifications: dispatch.notifications, notificationsSent: dispatch.notifications.length,
  };
}

// ---------------------------------------------------------------- 航次创建（加班 / 危化专班）

/** 人工停航（如大风、海事管制）：标记停航并把当日未上车预约自动改配通知 */
export function suspendSailing(db: Db, id: string, reason: string): { sailing: SailingRow; dispatch: DispatchResult } {
  const s = getSailing(db, id);
  if (!s) throw new ApiError(404, 'SAILING_NOT_FOUND', `航次不存在：${id}`);
  if (s.status === 'cancelled') throw new ApiError(409, 'SAILING_CANCELLED', `航次 ${id} 已取消`);
  db.prepare(`UPDATE sailing SET status='suspended', stop_code='MANUAL', stop_reason=? WHERE id=?`).run(reason || '人工停航', id);
  logEvent(db, 'manual_suspend', 'sailing', id, `人工停航：${reason || '未填写原因'}`);
  allocateDay(db, s.date);
  const dispatch = dispatchUnplaced(db, { date: s.date });
  return { sailing: getSailing(db, id)!, dispatch };
}

export function nextSailingId(db: Db, date: string, dir: string, time: string, prefix: string): string {
  const base = `${prefix}-${dateCompact(date)}-${dir}-${time.replace(':', '')}`;
  let id = base;
  let n = 2;
  while (getSailing(db, id)) {
    id = `${base}-${n}`;
    n++;
  }
  return id;
}

export function createExtraSailing(db: Db, input: { date: string; departTime: string; direction: 'NS' | 'SN'; reason?: string; operator?: string }): SailingRow {
  const departMin = parseTime(input.departTime);
  const id = nextSailingId(db, input.date, input.direction, input.departTime, 'EX');
  const seq = (db.prepare('SELECT COUNT(*) AS c FROM sailing WHERE date=? AND direction=?').get(input.date, input.direction) as { c: number }).c + 1;
  db.prepare(
    `INSERT INTO sailing (id, date, depart_min, direction, kind, status, seq, capacity_length_m, capacity_weight_t, reason, operator, created_at)
     VALUES (?,?,?,?, 'extra','scheduled', ?,?,?,?,?,?)`,
  ).run(id, input.date, departMin, input.direction, seq,
    FERRY_CAPACITY.laneLengthM, FERRY_CAPACITY.weightCapacityT,
    input.reason ?? '码头临时加开', input.operator ?? '码头调度员', nowIso());
  logEvent(db, 'create_extra', 'sailing', id, `临时加班航次 ${id} ${input.date} ${input.departTime} ${input.direction}：${input.reason ?? ''}`);
  return getSailing(db, id)!;
}

function parseTime(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) throw new ApiError(400, 'BAD_TIME', `时间格式应为 HH:MM：${s}`);
  const h = Number(m[1]); const mm = Number(m[2]);
  if (h > 23 || mm > 59) throw new ApiError(400, 'BAD_TIME', `非法时间：${s}`);
  return h * 60 + mm;
}

export interface HazmatTankerInput {
  passengerName?: string;
  phone: string;
  plate: string;
  material?: string;
  hazmatClass?: string;
  un?: string;
  lengthM?: number;
  grossWeightT?: number;
}

export interface CreateHazmatResult {
  sailing: SailingRow;
  buffers: SailingRow[];
  tankers: ReservationRow[];
  moved: MoveRecord[];
  notifications: NotificationRow[];
}

/**
 * 开设危化品专班：
 *  - 新建 hazmat 航次并登记罐车预约；
 *  - 按海事规定把同方向前后各 1 个普通航次划为 buffer（空班不载车）；
 *  - 原缓冲航次上已有预约自动改配并通知。
 */
export function createHazmatSailing(db: Db, input: {
  date: string; departTime: string; direction: 'NS' | 'SN';
  operator?: string; reason?: string; tankers: HazmatTankerInput[];
}): CreateHazmatResult {
  const departMin = parseTime(input.departTime);
  const id = nextSailingId(db, input.date, input.direction, input.departTime, 'HZ');
  const seq = (db.prepare('SELECT COUNT(*) AS c FROM sailing WHERE date=? AND direction=?').get(input.date, input.direction) as { c: number }).c + 1;
  db.prepare(
    `INSERT INTO sailing (id, date, depart_min, direction, kind, status, seq, capacity_length_m, capacity_weight_t, reason, operator, created_at)
     VALUES (?,?,?,?, 'hazmat','scheduled', ?,?,?,?,?,?)`,
  ).run(id, input.date, departMin, input.direction, seq,
    FERRY_CAPACITY.laneLengthM, FERRY_CAPACITY.weightCapacityT,
    input.reason ?? '危化品运输专班', input.operator ?? '海事/码头调度', nowIso());
  const hz = getSailing(db, id)!;

  // 找前后相邻普通航次作为缓冲
  const sameDir = listSailings(db, { date: input.date, direction: input.direction })
    .filter((s) => s.kind === 'regular' && s.id !== id)
    .sort((a, b) => a.depart_min - b.depart_min);
  const before = [...sameDir].reverse().find((s) => s.depart_min < departMin) ?? null;
  const after = sameDir.find((s) => s.depart_min > departMin) ?? null;
  const buffers: SailingRow[] = [];
  for (const b of [before, after]) {
    if (!b) continue;
    db.prepare(`UPDATE sailing SET kind='buffer', buffer_for_sailing_id=?, reason=? WHERE id=?`)
      .run(id, `危化品专班 ${id} 海事规定前后缓冲航次，空班不载车`, b.id);
    buffers.push(getSailing(db, b.id)!);
    logEvent(db, 'hazmat_buffer', 'sailing', b.id, `航次 ${b.id} 划为危化专班 ${id} 的海事缓冲空班`);
  }

  // 登记罐车
  const tankers: ReservationRow[] = [];
  for (const t of input.tankers) {
    const w = t.grossWeightT ?? 32;
    const len = t.lengthM ?? 12.5;
    const quote = quoteFare('hazmat_tanker', w);
    const material = t.material ?? HAZMAT_DEFAULT_MATERIAL;
    const rId = nextReservationId(db, input.date);
    const r: ReservationRow = {
      id: rId, sailing_id: id, assigned_sailing_id: null, date: input.date, direction: input.direction,
      passenger_name: t.passengerName ?? '危化运输员', phone: t.phone, plate: t.plate,
      vehicle_type: 'hazmat_tanker', length_m: len, gross_weight_t: w,
      low_chassis: 0, articulated: 1, heavy_loaded: 1,
      hazmat_class: t.hazmatClass ?? '3', hazmat_un: t.un ?? 'UN1203', hazmat_material: material,
      fare_amount: quote.amount, fare_detail: JSON.stringify(quote.detail),
      status: 'booked', source: 'operator', created_at: nowIso(), note: '危化品专班',
    };
    insertReservationRow(db, r);
    addNotification(db, {
      phone: r.phone, reservationId: r.id, sailingId: id, template: 'HAZMAT_BOOKED',
      content: `【江城渡口】危化品预约 ${rId} 已受理：${input.date} ${input.departTime} ${input.direction === 'NS' ? '江北→江南' : '江南→江北'} 危化品专班 ${id}，${material}（${r.hazmat_un}），请携带运单与从业资格证提前 60 分钟到港。`,
    });
    tankers.push(r);
  }
  persistPlan(db, hz);

  // 把缓冲航次上已有的普通预约改配出去
  const moved: MoveRecord[] = [];
  const notifications: NotificationRow[] = [];
  for (const b of buffers) {
    const occupants = db.prepare(
      `SELECT * FROM reservation WHERE ${ACTIVE_RES} AND COALESCE(assigned_sailing_id, sailing_id)=?`,
    ).all(b.id) as unknown as ReservationRow[];
    for (const r of occupants) {
      const target = findCandidate(db, r, b);
      if (!target) continue;
      db.prepare('UPDATE reservation SET assigned_sailing_id=?, status=? WHERE id=?').run(target.sailing.id, 'reassigned', r.id);
      db.prepare('DELETE FROM loading_item WHERE reservation_id=?').run(r.id);
      persistPlan(db, target.sailing);
      const { template, content } = buildMoveNotification(r, b, target.sailing, 'HAZMAT_BUFFER');
      const n = addNotification(db, { phone: r.phone, reservationId: r.id, sailingId: target.sailing.id, template, content });
      notifications.push(n);
      moved.push({
        reservationId: r.id, plate: r.plate, vehicleType: r.vehicle_type,
        fromSailingId: b.id, toSailingId: target.sailing.id, toDate: target.sailing.date,
        toDeparture: hhmm(target.sailing.depart_min), reason: 'HAZMAT_BUFFER',
        reasonText: REASON_TEXT.HAZMAT_BUFFER, notified: true,
      });
    }
    persistPlan(db, b);
  }

  return { sailing: getSailing(db, id)!, buffers, tankers, moved, notifications };
}

const HAZMAT_DEFAULT_MATERIAL = '汽油（易燃液体）';

// ---------------------------------------------------------------- 车主预约

export function nextReservationId(db: Db, date: string): string {
  const prefix = `R${dateCompact(date)}-`;
  const row = db.prepare(`SELECT id FROM reservation WHERE id LIKE ? ORDER BY id DESC LIMIT 1`).get(`${prefix}%`) as { id?: string } | undefined;
  let seq = 1;
  if (row?.id) {
    const n = Number(row.id.slice(prefix.length));
    if (Number.isFinite(n)) seq = n + 1;
  }
  return `${prefix}${String(seq).padStart(4, '0')}`;
}

export function insertReservationRow(db: Db, r: ReservationRow): void {
  db.prepare(
    `INSERT INTO reservation (id, sailing_id, assigned_sailing_id, date, direction, passenger_name, phone, plate,
       vehicle_type, length_m, gross_weight_t, low_chassis, articulated, heavy_loaded,
       hazmat_class, hazmat_un, hazmat_material, fare_amount, fare_detail, status, source, created_at, note)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    r.id, r.sailing_id, r.assigned_sailing_id, r.date, r.direction, r.passenger_name, r.phone, r.plate,
    r.vehicle_type, r.length_m, r.gross_weight_t, r.low_chassis, r.articulated, r.heavy_loaded,
    r.hazmat_class, r.hazmat_un, r.hazmat_material, r.fare_amount, r.fare_detail, r.status, r.source, r.created_at, r.note,
  );
}

export interface CreateReservationInput {
  passengerName?: string;
  phone: string;
  plate: string;
  vehicleType: string;
  lengthM?: number;
  grossWeightT?: number;
  lowChassis?: boolean;
  articulated?: boolean;
  hazmatClass?: string;
  hazmatUn?: string;
  hazmatMaterial?: string;
  date?: string;
  departTime?: string;
  direction?: 'NS' | 'SN';
  sailingId?: string;
  source?: string;
}

export function createReservation(db: Db, input: CreateReservationInput): { reservation: ReservationRow; sailing: SailingRow; quote: ReturnType<typeof quoteFare> } {
  if (!input.phone || !/^1\d{10}$/.test(input.phone)) throw new ApiError(400, 'BAD_PHONE', '手机号应为 11 位大陆手机号');
  if (!input.plate || input.plate.trim().length < 5) throw new ApiError(400, 'BAD_PLATE', '车牌号不能为空');
  const type = input.vehicleType as ReservationRow['vehicle_type'];
  const spec = VEHICLE_CATALOG[type];
  if (!spec) throw new ApiError(400, 'BAD_VEHICLE_TYPE', `未知车型：${input.vehicleType}`, { allowed: Object.keys(VEHICLE_CATALOG) });

  let sailing: SailingRow | null = null;
  if (input.sailingId) {
    sailing = getSailing(db, input.sailingId);
    if (!sailing) throw new ApiError(404, 'SAILING_NOT_FOUND', `航次不存在：${input.sailingId}`);
  } else {
    if (!input.date || !input.departTime || !input.direction) {
      throw new ApiError(400, 'BAD_REQUEST', '需提供 sailingId，或同时提供 date + departTime + direction');
    }
    const min = parseTime(input.departTime);
    sailing = listSailings(db, { date: input.date, direction: input.direction })
      .find((s) => s.depart_min === min) ?? null;
    if (!sailing) throw new ApiError(404, 'SAILING_NOT_FOUND', `未找到 ${input.date} ${input.departTime} ${input.direction} 航次`);
  }

  if (sailing.status === 'cancelled') throw new ApiError(409, 'SAILING_CANCELLED', `航次 ${sailing.id} 已取消`);
  if (sailing.status === 'suspended') {
    throw new ApiError(409, 'SAILING_SUSPENDED', `航次 ${sailing.id} 已停航（${sailing.stop_reason ?? '天气管制'}），请选择其他航次或等待自动顺延`);
  }
  if (sailing.kind === 'buffer') throw new ApiError(409, 'BUFFER_CLOSED', `航次 ${sailing.id} 是危化品海事缓冲空班，不接受预约`);

  const hazmat = spec.hazmat === true || !!input.hazmatClass;
  if (hazmat && sailing.kind !== 'hazmat') {
    throw new ApiError(400, 'HAZMAT_WRONG_SAILING',
      `危化品车（${input.hazmatMaterial ?? spec.label}）必须预约危化品专班，不能混入 ${sailing.id} 普通班次；请选择 kind=hazmat 的航次`);
  }
  if (!hazmat && sailing.kind === 'hazmat') {
    throw new ApiError(400, 'NON_HAZMAT_ON_HAZMAT', '危化品专班只接受危化品车辆');
  }

  const weight = input.grossWeightT ?? midpoint(spec.weightT);
  const length = input.lengthM ?? midpoint(spec.lengthM);
  const lowChassis = input.lowChassis === true;
  const articulated = input.articulated === true || !!spec.articulated;
  const heavyLoaded = weight >= 20 || !!spec.heavy;

  // 预约时容量预检（按当前有效预约聚合）
  const load = effectiveLoad(db, sailing.id);
  if (load.lengthM + length > sailing.capacity_length_m + 1e-9 || load.weightT + weight > sailing.capacity_weight_t + 1e-9) {
    const suggestions = listSailings(db, { date: sailing.date, direction: sailing.direction })
      .filter((s) => (hazmat ? s.kind === 'hazmat' : s.kind === 'regular' || s.kind === 'extra'))
      .filter((s) => s.status === 'scheduled' || s.status === 'planned')
      .map((s) => ({ id: s.id, time: hhmm(s.depart_min), remainingLengthM: round1(s.capacity_length_m - effectiveLoad(db, s.id).lengthM) }))
      .filter((x) => x.remainingLengthM >= length)
      .slice(0, 5);
    throw new ApiError(409, 'CAPACITY_FULL', `航次 ${sailing.id} 剩余车道/吨位不足以接纳该车`, { suggestions });
  }

  const quote = quoteFare(type, weight);
  const id = nextReservationId(db, sailing.date);
  const r: ReservationRow = {
    id,
    sailing_id: sailing.id,
    assigned_sailing_id: null,
    date: sailing.date,
    direction: sailing.direction,
    passenger_name: input.passengerName ?? '车主',
    phone: input.phone,
    plate: input.plate.toUpperCase(),
    vehicle_type: type,
    length_m: Math.round(length * 10) / 10,
    gross_weight_t: Math.round(weight * 10) / 10,
    low_chassis: lowChassis ? 1 : 0,
    articulated: articulated ? 1 : 0,
    heavy_loaded: heavyLoaded ? 1 : 0,
    hazmat_class: hazmat ? (input.hazmatClass ?? '3') : null,
    hazmat_un: hazmat ? (input.hazmatUn ?? 'UN1203') : null,
    hazmat_material: hazmat ? (input.hazmatMaterial ?? HAZMAT_DEFAULT_MATERIAL) : null,
    fare_amount: quote.amount,
    fare_detail: JSON.stringify(quote.detail),
    status: 'booked',
    source: input.source ?? 'app',
    created_at: nowIso(),
    note: null,
  };
  insertReservationRow(db, r);
  addNotification(db, {
    phone: r.phone, reservationId: r.id, sailingId: sailing.id, template: 'BOOKING_CONFIRMED',
    content: `【江城渡口】预约成功 ${r.id}：${sailing.date} ${hhmm(sailing.depart_min)} ${r.direction === 'NS' ? '江北→江南' : '江南→江北'} ${sailing.id}，${spec.label} ${r.plate}，费用 ¥${quote.amount}，请提前 30 分钟到港。`,
  });
  logEvent(db, 'create_reservation', 'reservation', r.id, `新预约 ${r.id} ${r.plate} → ${sailing.id} ¥${quote.amount}`);
  persistPlan(db, sailing);
  return { reservation: r, sailing, quote };
}

function midpoint(range: [number, number]): number {
  return Math.round(((range[0] + range[1]) / 2) * 10) / 10;
}

export function cancelReservation(db: Db, id: string): ReservationRow {
  const r = getReservation(db, id);
  if (!r) throw new ApiError(404, 'RESERVATION_NOT_FOUND', `预约不存在：${id}`);
  db.prepare(`UPDATE reservation SET status='cancelled' WHERE id=?`).run(id);
  db.prepare('DELETE FROM loading_item WHERE reservation_id=?').run(id);
  logEvent(db, 'cancel_reservation', 'reservation', id, `预约 ${id}（${r.plate}）已取消`);
  const eff = getSailing(db, effectiveSailingId(r));
  if (eff) persistPlan(db, eff);
  return getReservation(db, id)!;
}

// ---------------------------------------------------------------- 报表

export interface DayReport {
  date: string;
  sailingsTotal: number;
  sailingsByKind: Record<string, number>;
  suspended: number;
  reservations: number;
  revenue: number;
  loadedVehicles: number;
  rebooked: number;
  notifications: number;
  utilization: { lengthPct: number; weightPct: number };
}

export function dayReport(db: Db, date: string): DayReport {
  const sailings = listSailings(db, { date });
  const byKind: Record<string, number> = {};
  let suspended = 0;
  for (const s of sailings) {
    byKind[s.kind] = (byKind[s.kind] ?? 0) + 1;
    if (s.status === 'suspended') suspended++;
  }
  const resRow = db.prepare(
    `SELECT COUNT(*) AS c, COALESCE(SUM(fare_amount),0) AS revenue FROM reservation WHERE date=? AND status!='cancelled'`,
  ).get(date) as { c: number; revenue: number };
  const loadedRow = db.prepare(
    `SELECT COUNT(*) AS c, COALESCE(SUM(li.length_m),0) AS len, COALESCE(SUM(li.weight_t),0) AS w
     FROM loading_item li JOIN sailing s ON s.id=li.sailing_id WHERE s.date=?`,
  ).get(date) as { c: number; len: number; w: number };
  const rebookedRow = db.prepare(
    `SELECT COUNT(*) AS c FROM reservation WHERE date=? AND status='reassigned'`,
  ).get(date) as { c: number };
  const notifRow = db.prepare(`SELECT COUNT(*) AS c FROM notification`).get() as { c: number };
  const capLen = sailings.reduce((a, s) => a + s.capacity_length_m, 0);
  const capW = sailings.reduce((a, s) => a + s.capacity_weight_t, 0);
  return {
    date,
    sailingsTotal: sailings.length,
    sailingsByKind: byKind,
    suspended,
    reservations: resRow.c,
    revenue: Math.round(resRow.revenue),
    loadedVehicles: loadedRow.c,
    rebooked: rebookedRow.c,
    notifications: notifRow.c,
    utilization: {
      lengthPct: capLen ? Math.round((loadedRow.len / capLen) * 1000) / 10 : 0,
      weightPct: capW ? Math.round((loadedRow.w / capW) * 1000) / 10 : 0,
    },
  };
}

export { maskPhone, FERRY_CAPACITY, VEHICLE_CATALOG };
