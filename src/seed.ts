// 演练/演示数据种子：一周水位与能见度、每日时刻表、危化专班+海事缓冲、节假日几百辆预约
// 用法：node src/seed.ts   （重置并写入 data/ferry.db；演练脚本 drill.ts 会调用 seedScenario）
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, type Db } from './db.ts';
import {
  DRILL_START_DATE, DRILL_DAYS, addDays, generateWeatherWeek, hhmm, mulberry32,
} from './weather.ts';
import {
  HAZMAT_MATERIALS, VEHICLE_CATALOG, FERRY_CAPACITY, quoteFare,
} from './catalog.ts';
import { createHazmatSailing, insertReservationRow, nextReservationId } from './engine.ts';
import type { DirCode, ReservationRow, VehicleTypeKey } from './types.ts';

// 每日需求权重（国庆首日与返程末日最高）
const DAY_WEIGHT = [1.18, 0.78, 0.72, 0.66, 0.72, 0.72, 1.12];
// 小时需求曲线（06:00..21:00，下标 = hour-6）：NS 上午出城峰，SN 傍晚返程峰
const CURVE_NS = [0.35, 0.60, 1.00, 1.10, 0.95, 0.70, 0.50, 0.50, 0.60, 0.75, 0.90, 1.00, 0.90, 0.65, 0.45, 0.30];
const CURVE_SN = [0.30, 0.45, 0.60, 0.70, 0.65, 0.55, 0.50, 0.55, 0.70, 0.90, 1.10, 1.15, 1.05, 0.85, 0.60, 0.35];
const CURVE_MAX = 1.15;
const SLOT_BASE = 9.5; // 峰值航次期望车数基数（配合指数集中曲线，峰值约 10~12 辆）
const CURVE_EXP = 1.9;

const TYPE_WEIGHTS: Array<[VehicleTypeKey, number]> = [
  ['motorcycle', 0.07],
  ['car', 0.30],
  ['suv', 0.15],
  ['van', 0.08],
  ['bus', 0.02],
  ['tractor', 0.05],
  ['light_truck', 0.12],
  ['medium_truck', 0.08],
  ['heavy_truck', 0.07],
  ['tractor_trailer', 0.06],
];

const SURNAMES = ['王', '李', '张', '刘', '陈', '杨', '赵', '黄', '周', '吴', '徐', '孙', '胡', '朱', '高', '林', '何', '郭', '马', '罗'];
const GIVEN = ['建国', '秀英', '志强', '桂兰', '海涛', '晓燕', '伟', '芳', '军', '丽', '永刚', '敏', '磊', '洋', '艳', '杰', '娟', '涛', '明', '霞'];
const PLATE_PROV = ['苏', '浙', '皖', '沪', '赣', '鄂', '鲁', '豫'];
const PLATE_CHARS = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function pickType(rnd: () => number): VehicleTypeKey {
  let x = rnd();
  for (const [key, w] of TYPE_WEIGHTS) {
    if (x < w) return key;
    x -= w;
  }
  return 'car';
}

function makePlate(rnd: () => number): string {
  const prov = PLATE_PROV[Math.floor(rnd() * PLATE_PROV.length)];
  const letter = String.fromCharCode(65 + Math.floor(rnd() * 26));
  let tail = '';
  for (let i = 0; i < 5; i++) tail += PLATE_CHARS[Math.floor(rnd() * PLATE_CHARS.length)];
  return `${prov}${letter}${tail}`;
}

function makePhone(rnd: () => number): string {
  const prefixes = ['138', '139', '136', '150', '158', '186', '188', '137'];
  const p = prefixes[Math.floor(rnd() * prefixes.length)];
  let tail = '';
  for (let i = 0; i < 8; i++) tail += Math.floor(rnd() * 10);
  return p + tail;
}

function randRange(rnd: () => number, [lo, hi]: [number, number]): number {
  return Math.round((lo + rnd() * (hi - lo)) * 10) / 10;
}

export interface SeedStats {
  weatherPoints: number;
  sailings: number;
  reservations: number;
  hazmatSailings: number;
  bufferSailings: number;
  byDate: Record<string, { sailings: number; reservations: number }>;
}

export function seedScenario(db: Db, seed = 20261001): SeedStats {
  const rnd = mulberry32(seed);
  const byDate: SeedStats['byDate'] = {};

  // 1) 天气与水文（整周逐小时）
  const weather = generateWeatherWeek(seed + 1);
  const wIns = db.prepare('INSERT OR REPLACE INTO weather_hour (date, hour, water_m, visibility_m) VALUES (?,?,?,?)');
  for (const p of weather) wIns.run(p.date, p.hour, p.waterM, p.visibilityM);

  // 2) 每日时刻表：两个方向 06:00–21:00 每小时一班（16 班/方向，32 班/天）
  const sIns = db.prepare(
    `INSERT INTO sailing (id, date, depart_min, direction, kind, status, seq, capacity_length_m, capacity_weight_t, created_at)
     VALUES (?,?,?,?, 'regular','scheduled', ?, ?, ?, ?)`,
  );
  let sailingCount = 0;
  for (let d = 0; d < DRILL_DAYS; d++) {
    const date = addDays(DRILL_START_DATE, d);
    let seq = 0;
    for (const dir of ['NS', 'SN'] as DirCode[]) {
      for (let h = 6; h <= 21; h++) {
        const min = h * 60;
        const id = `F${date.replace(/-/g, '')}-${dir}-${String(h).padStart(2, '0')}00`;
        sIns.run(id, date, min, dir, ++seq,
          FERRY_CAPACITY.laneLengthM, FERRY_CAPACITY.weightCapacityT, '2026-09-20T00:00:00.000Z');
        sailingCount++;
      }
    }
    byDate[date] = { sailings: 32, reservations: 0 };
  }

  // 3) 预置危化品专班（含罐车预约），createHazmatSailing 会自动划定前后缓冲空班
  const hazmatPlan: Array<{ date: string; time: string; dir: DirCode; mats: number[] }> = [
    { date: '2026-10-02', time: '10:00', dir: 'NS', mats: [0, 1] },
    { date: '2026-10-04', time: '09:00', dir: 'SN', mats: [2, 3] },
    { date: '2026-10-06', time: '08:00', dir: 'NS', mats: [4, 0] },
  ];
  let hazmatSailings = 0;
  for (const hz of hazmatPlan) {
    const tankers = hz.mats.map((mi, i) => {
      const m = HAZMAT_MATERIALS[mi];
      return {
        passengerName: `${SURNAMES[Math.floor(rnd() * SURNAMES.length)]}师傅`,
        phone: makePhone(rnd),
        plate: makePlate(rnd),
        material: m.material, hazmatClass: m.hazmatClass, un: m.un,
        grossWeightT: randRange(rnd, [28, 38]), lengthM: randRange(rnd, [11.8, 13.2]),
      };
    });
    createHazmatSailing(db, {
      date: hz.date, departTime: hz.time, direction: hz.dir,
      operator: '海事备案调度', reason: '危化品运输专班（海事指定时段）', tankers,
    });
    hazmatSailings++;
  }

  // 4) 节假日普通预约（按需求曲线生成到各普通航次；缓冲班/危化班不生成普通车）
  let reservationCount = 0;
  const rIns = db.prepare(
    `INSERT INTO reservation (id, sailing_id, assigned_sailing_id, date, direction, passenger_name, phone, plate,
       vehicle_type, length_m, gross_weight_t, low_chassis, articulated, heavy_loaded,
       hazmat_class, hazmat_un, hazmat_material, fare_amount, fare_detail, status, source, created_at, note)
     VALUES (?,?,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'booked', ?, ?, NULL)`,
  );

  const existingSailing = (date: string, dir: DirCode, h: number): string =>
    `F${date.replace(/-/g, '')}-${dir}-${String(h).padStart(2, '0')}00`;

  for (let d = 0; d < DRILL_DAYS; d++) {
    const date = addDays(DRILL_START_DATE, d);
    for (const dir of ['NS', 'SN'] as DirCode[]) {
      const curve = dir === 'NS' ? CURVE_NS : CURVE_SN;
      for (let h = 6; h <= 21; h++) {
        const sid = existingSailing(date, dir, h);
        const sRow = db.prepare('SELECT kind FROM sailing WHERE id=?').get(sid) as { kind: string } | undefined;
        if (!sRow || sRow.kind !== 'regular') continue; // 缓冲班/危化班不排普通预约
        const norm = curve[h - 6] / CURVE_MAX;
        const mean = SLOT_BASE * Math.pow(norm, CURVE_EXP) * DAY_WEIGHT[d];
        let count = Math.max(0, Math.round(mean + (rnd() - 0.5) * 2.2));
        if (rnd() < 0.12) count += Math.floor(rnd() * 2); // 随机加塞
        for (let i = 0; i < count; i++) {
          const type = pickType(rnd);
          const spec = VEHICLE_CATALOG[type];
          const lengthM = randRange(rnd, spec.lengthM);
          const weightT = randRange(rnd, spec.weightT);
          const lowChassis = type === 'car' && rnd() < (spec.lowChassisChance ?? 0) ? 1 : 0;
          const articulated = spec.articulated ? 1 : 0;
          const heavyLoaded = weightT >= 20 || spec.heavy ? 1 : 0;
          const quote = quoteFare(type, weightT);
          const id = nextReservationId(db, date);
          const name = `${SURNAMES[Math.floor(rnd() * SURNAMES.length)]}${GIVEN[Math.floor(rnd() * GIVEN.length)]}`;
          const createdAt = new Date(new Date(`${date}T00:00:00Z`).getTime() - (1 + rnd() * 6) * 86400000 - rnd() * 8 * 3600000).toISOString();
          const source = rnd() < 0.18 ? 'window' : 'app';
          const r: ReservationRow = {
            id, sailing_id: sid, assigned_sailing_id: null, date, direction: dir,
            passenger_name: name, phone: makePhone(rnd), plate: makePlate(rnd),
            vehicle_type: type, length_m: lengthM, gross_weight_t: weightT,
            low_chassis: lowChassis, articulated, heavy_loaded: heavyLoaded,
            hazmat_class: null, hazmat_un: null, hazmat_material: null,
            fare_amount: quote.amount, fare_detail: JSON.stringify(quote.detail),
            status: 'booked', source, created_at: createdAt, note: null,
          };
          insertReservationRow(db, r);
          reservationCount++;
          byDate[date].reservations++;
        }
      }
    }
  }

  // 5) 人为制造节假日峰值溢出：10-01 17:00 江北→江南 是最热门时段，
  //    旧系统靠目测塞车，该航次预约已超过渡船车道/吨位——演练中由排船引擎识别并触发加班+改配。
  const peakSid = 'F20261001-NS-1700';
  const overflowMix: VehicleTypeKey[] = ['heavy_truck', 'tractor_trailer', 'car', 'suv', 'heavy_truck', 'light_truck'];
  for (const type of overflowMix) {
    const spec = VEHICLE_CATALOG[type];
    const lengthM = randRange(rnd, spec.lengthM);
    const weightT = randRange(rnd, spec.weightT);
    const quote = quoteFare(type, weightT);
    const id = nextReservationId(db, '2026-10-01');
    const r: ReservationRow = {
      id, sailing_id: peakSid, assigned_sailing_id: null, date: '2026-10-01', direction: 'NS',
      passenger_name: `${SURNAMES[Math.floor(rnd() * SURNAMES.length)]}${GIVEN[Math.floor(rnd() * GIVEN.length)]}`,
      phone: makePhone(rnd), plate: makePlate(rnd), vehicle_type: type,
      length_m: lengthM, gross_weight_t: weightT,
      low_chassis: type === 'car' && rnd() < 0.3 ? 1 : 0,
      articulated: spec.articulated ? 1 : 0,
      heavy_loaded: weightT >= 20 || spec.heavy ? 1 : 0,
      hazmat_class: null, hazmat_un: null, hazmat_material: null,
      fare_amount: quote.amount, fare_detail: JSON.stringify(quote.detail),
      status: 'booked', source: 'app',
      created_at: '2026-09-30T20:14:00.000Z', note: '节假日峰值热门航次',
    };
    insertReservationRow(db, r);
    reservationCount++;
    byDate['2026-10-01'].reservations++;
  }

  // 6) 10-04 枯水低谷窗口（12:00-15:00 水位 5.9~6.4m）脚本化投放对管制敏感的车辆，
  //    演练场景四要能看到：重载货车被 6.5m 水位线拦下、拖挂/低底盘车因低坡跳板超 9° 改配。
  const lowWaterBatch: Array<{ sid: string; type: VehicleTypeKey; lowChassis?: boolean }> = [
    { sid: 'F20261004-NS-1200', type: 'heavy_truck' },       // 水位 6.2：重载禁航
    { sid: 'F20261004-NS-1300', type: 'heavy_truck' },       // 5.9：重载禁航 + 低坡超坡
    { sid: 'F20261004-SN-1300', type: 'tractor_trailer' },   // 5.9：拖挂走低坡，超坡
    { sid: 'F20261004-NS-1400', type: 'tractor_trailer' },   // 6.0：同上
    { sid: 'F20261004-SN-1400', type: 'heavy_truck' },       // 6.0：重载禁航
    { sid: 'F20261004-NS-1500', type: 'heavy_truck' },       // 6.4：仍低于 6.5
    { sid: 'F20261004-SN-1500', type: 'tractor_trailer' },   // 6.4：低坡约 9.04° 超限
    { sid: 'F20261004-NS-1200', type: 'car', lowChassis: true }, // 6.2：低底盘走低坡→超坡
    { sid: 'F20261004-SN-1300', type: 'car', lowChassis: true }, // 5.9：同上
    { sid: 'F20261004-NS-1400', type: 'suv' },              // 普通车走标准端（约18°<20°）可装
  ];
  for (const b of lowWaterBatch) {
    const spec = VEHICLE_CATALOG[b.type];
    const lengthM = randRange(rnd, spec.lengthM);
    const weightT = randRange(rnd, spec.weightT);
    const quote = quoteFare(b.type, weightT);
    const date = '2026-10-04';
    const id = nextReservationId(db, date);
    const r: ReservationRow = {
      id, sailing_id: b.sid, assigned_sailing_id: null, date,
      direction: b.sid.includes('-NS-') ? 'NS' : 'SN',
      passenger_name: `${SURNAMES[Math.floor(rnd() * SURNAMES.length)]}${GIVEN[Math.floor(rnd() * GIVEN.length)]}`,
      phone: makePhone(rnd), plate: makePlate(rnd), vehicle_type: b.type,
      length_m: lengthM, gross_weight_t: weightT,
      low_chassis: b.lowChassis ? 1 : 0,
      articulated: spec.articulated ? 1 : 0,
      heavy_loaded: weightT >= 20 || spec.heavy ? 1 : 0,
      hazmat_class: null, hazmat_un: null, hazmat_material: null,
      fare_amount: quote.amount, fare_detail: JSON.stringify(quote.detail),
      status: 'booked', source: 'app', created_at: '2026-10-03T18:20:00.000Z',
      note: '枯水窗口管制敏感车辆',
    };
    insertReservationRow(db, r);
    reservationCount++;
    byDate[date].reservations++;
  }

  const bufferCount = (db.prepare(`SELECT COUNT(*) AS c FROM sailing WHERE kind='buffer'`).get() as { c: number }).c;
  const totalSailings = (db.prepare(`SELECT COUNT(*) AS c FROM sailing`).get() as { c: number }).c;
  const totalReservations = (db.prepare(`SELECT COUNT(*) AS c FROM reservation`).get() as { c: number }).c;

  return {
    weatherPoints: weather.length,
    sailings: totalSailings,
    reservations: totalReservations,
    hazmatSailings,
    bufferSailings: bufferCount,
    byDate,
  };
}

// 直接运行：重建 data/ferry.db
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const dbPath = process.env.FERRY_DB ?? resolve('data/ferry.db');
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
  const db = openDb(dbPath);
  const stats = seedScenario(db);
  db.close();
  console.log('种子数据已写入', dbPath);
  console.log(JSON.stringify(stats, null, 2));
}

export { hhmm };
