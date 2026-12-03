// 渡口预约系统 · 节假日联合演练脚本
// 剧情：2026 国庆黄金周（10-01 ~ 10-07）
//   ① 几百辆预约生成 → 逐日排船，终端打印每个航次装载车辆/剩余车道长度/吨位
//   ② 10-01 晚高峰热门航次超载 → 码头临时加开 18:30 加班船 + 车主 App 补约
//   ③ 危化品专班单独开班，前后航次划为海事缓冲空班；尝试把罐车塞进普通班被接口拦截
//   ④ 10-04 枯水低水位：重载货车禁航、低坡跳板超坡车辆自动改配
//   ⑤ 10-05 大雾 <500m 全线停航 → 受影响预约自动顺延 + 短信/推送通知
//   ⑥ 10-06 夜雾 500~1000m → 仅停夜航 → 顺延到 10-07 返程早班
// 运行：npm run drill   （自包含，使用 data/drill.db，不影响 data/ferry.db）
import { rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { openDb, type Db } from './db.ts';
import { seedScenario, type SeedStats } from './seed.ts';
import { createApp } from './server.ts';
import {
  banner, section, renderSailingBlock, renderDayTable, renderWeatherReport,
  renderNotification, renderWeekTable,
} from './render.ts';
import type {
  MoveRecord, NotificationRow, PlanDateReport, SailingDetail, WeatherResponseReport,
} from './types.ts';

const DB_PATH = resolve('data/drill.db');
mkdirSync(resolve('data'), { recursive: true });
for (const suffix of ['', '-wal', '-shm']) rmSync(DB_PATH + suffix, { force: true });

const out: string[] = [];
function log(s = ''): void {
  process.stdout.write(s + '\n');
  out.push(s);
}

interface DispatchResultLite { moved: MoveRecord[]; unassigned: unknown[]; notifications: NotificationRow[] }

interface ApiResult<T = unknown> { status: number; body: { ok: boolean; data?: T; error?: { code: string; message: string; details?: unknown } } }

async function main(): Promise<void> {
  // ---- 1. 造数据 ----
  const seedDb = openDb(DB_PATH);
  const stats: SeedStats = seedScenario(seedDb);
  seedDb.close();
  log(banner('江城汽车渡口 · 国庆黄金周预约调度联合演练', 'TypeScript + Node.js + SQLite · 全流程走真实 HTTP API'));
  log(`  演练数据库：${DB_PATH}`);
  log(`  编造数据：逐小时水位/能见度 ${stats.weatherPoints} 点（7 天 × 24h）；航次 ${stats.sailings} 个` +
      `（含危化专班 ${stats.hazmatSailings} 个、海事缓冲空班 ${stats.bufferSailings} 个）；预约 ${stats.reservations} 辆次。`);
  log('  管制规则：车道 60m / 载重 80t；低坡跳板限坡 9°（低底盘车、拖挂车走此端），标准端限坡 20°；');
  log('            水位 < 6.5m 重载货车禁航；能见度 < 500m 全线停航，< 1000m 仅停夜航；危化专班前后各空 1 个航次。');

  // ---- 2. 启动真实 HTTP 服务（随机端口）----
  const db: Db = openDb(DB_PATH);
  const app = createApp(db);
  await new Promise<void>((resolveListen) => app.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = app.address();
  const port = typeof addr === 'object' && addr ? addr.port : 8787;
  const BASE = `http://127.0.0.1:${port}`;
  log(`  后台服务已启动：${BASE} （接口文档见 docs/API.md）`);

  async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<ApiResult<T>> {
    const res = await fetch(BASE + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json() as ApiResult<T>['body'];
    return { status: res.status, body: json };
  }
  async function apiOk<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await api<T>(method, path, body);
    if (!r.body.ok) throw new Error(`${method} ${path} 失败 [${r.status} ${r.body.error?.code}] ${r.body.error?.message}`);
    return r.body.data as T;
  }

  const report: {
    startedAt: string;
    stats: SeedStats;
    stages: Record<string, unknown>;
    notificationTemplates?: Record<string, number>;
    week?: unknown;
  } = { startedAt: new Date().toISOString(), stats, stages: {} };

  const printDayFull = async (date: string): Promise<SailingDetail[]> => {
    const list = await apiOk<{ sailings: Array<{ id: string }> }>('GET', `/api/sailings?date=${date}`);
    const details: SailingDetail[] = [];
    for (const s of list.sailings) {
      const d = await apiOk<SailingDetail>('GET', `/api/sailings/${encodeURIComponent(s.id)}`);
      details.push(d);
      log(renderSailingBlock(d));
    }
    return details;
  };

  // ================= 场景一：10-01 节假日高峰 · 排船 =================
  log(banner('场景一 · 10月1日 国庆首日：几百辆预约排船', '排船引擎按车型/吨位/坡道约束分配，双资源校核剩余车道与吨位'));
  const plan1001a = await apiOk<PlanDateReport>('POST', '/api/operations/allocate-day', { date: '2026-10-01' });
  log(renderDayTable(plan1001a));
  const overloaded = plan1001a.sailings.filter((s) => s.rejected > 0 || s.status === 'suspended');
  if (overloaded.length) {
    log(section('首次排船发现装不下的航次（旧系统“装到一半大货车上不去”的问题在计划阶段暴露）'));
    for (const s of overloaded) {
      const d = await apiOk<SailingDetail>('GET', `/api/sailings/${encodeURIComponent(s.id)}`);
      log(`  ${cRed(s.id)} ${s.departureTime} ${s.kind}：装入 ${s.placed} 辆，未装入 ${s.rejected} 辆，` +
          `剩余车道 ${s.remainingLengthM}m / 剩余吨位 ${s.remainingWeightT}t`);
      for (const rj of d.plan.rejected) log(`    ✗ ${rj.plate}（${rj.vehicleType}）→ ${rj.reasonText}`);
    }
  }

  // ================= 场景二：临时加班 + App 补约 + 调度改配 =================
  log(banner('场景二 · 码头临时加开 18:30 加班航次', '工作人员在后台开加班船；车主同时在手机上补约加班船'));
  const extra = await apiOk<{ sailing: SailingDetail['sailing'] }>('POST', '/api/sailings/extra', {
    date: '2026-10-01', departTime: '18:30', direction: 'NS',
    reason: '国庆首日江北方向车流积压至镇上，17:00 热门航次超载，申请加开加班船疏运',
    operator: '码头值班长 周建国',
  });
  log(`  ${cGreen('✔ 加班航次已开：')} ${extra.sailing.id}  2026-10-01 18:30 江北→江南  容量 60m / 80t`);

  const liveBooking = await apiOk<{ reservation: { id: string; plate: string; fare_amount: number }; sailing: { id: string }; fare: { amount: number } }>(
    'POST', '/api/reservations',
    {
      passengerName: '林晚晴', phone: '13912345678', plate: '苏E8K2M9', vehicleType: 'car',
      grossWeightT: 1.5, lowChassis: true, date: '2026-10-01', departTime: '18:30', direction: 'NS',
    },
  );
  log(`  ${cGreen('✔ 车主 App 补约成功：')} ${liveBooking.reservation.id} ${liveBooking.reservation.plate}（低底盘轿车，将走低坡跳板端）` +
      ` → ${liveBooking.sailing.id}，计价 ¥${liveBooking.fare.amount}`);

  await apiOk('POST', '/api/operations/allocate-day', { date: '2026-10-01' });
  const dispatch1001 = await apiOk<{ moved: MoveRecord[]; unassigned: unknown[]; notifications: NotificationRow[] }>(
    'POST', '/api/operations/dispatch', { date: '2026-10-01' },
  );
  log(section(`高峰溢出调度：${dispatch1001.moved.length} 辆车改配到加班船/后续航次，逐车通知`));
  for (const m of dispatch1001.moved) log(renderMove(m));
  log(`  生成通知 ${dispatch1001.notifications.length} 条（示例）：`);
  for (const n of dispatch1001.notifications.slice(0, 6)) log(renderNotification(n));
  report.stages['2026-10-01'] = { plan: plan1001a, extra: extra.sailing, liveBooking: liveBooking.reservation, dispatch: dispatch1001 };

  log(section('10月1日 全部航次最终装船方案（每航次车辆清单 + 剩余车道长度/吨位）'));
  const details1001 = await printDayFull('2026-10-01');
  (report.stages['2026-10-01'] as Record<string, unknown>).finalSailingCount = details1001.length;

  // ================= 场景三：危化品专班 + 海事缓冲 + 接口拦截 =================
  log(banner('场景三 · 危化品罐车单独开班与海事缓冲', '危化班前后各空一个航次不载车；罐车混入普通班被接口拒绝'));
  const plan1002 = await apiOk<PlanDateReport>('POST', '/api/operations/allocate-day', { date: '2026-10-02' });
  log(renderDayTable(plan1002));
  const dispatch1002 = await apiOk<DispatchResultLite>('POST', '/api/operations/dispatch', { date: '2026-10-02' });
  if (dispatch1002.moved.length) {
    log(section(`10月2日 例行调度：${dispatch1002.moved.length} 辆随机满载航次的车改配到有余量航次并通知`));
    for (const m of dispatch1002.moved) log(renderMove(m));
  }

  const badHazmat = await api<unknown>('POST', '/api/reservations', {
    passengerName: '钱师傅', phone: '13700001111', plate: '浙B危0001', vehicleType: 'hazmat_tanker',
    hazmatClass: '3', hazmatUn: 'UN1203', hazmatMaterial: '汽油',
    date: '2026-10-02', departTime: '12:00', direction: 'NS',
  });
  if (badHazmat.status === 400 && badHazmat.body.error?.code === 'HAZMAT_WRONG_SAILING') {
    log(`  ${cRed('✘ 接口拦截成功（HTTP 400 HAZMAT_WRONG_SAILING）：')} ${badHazmat.body.error.message}`);
  } else {
    log(`  ${cYellow('！ 预期的危化品混班拦截未出现：')} ${JSON.stringify(badHazmat.body)}`);
  }
  const badBuffer = await api<unknown>('POST', '/api/reservations', {
    phone: '13700002222', plate: '苏A12345', vehicleType: 'car',
    date: '2026-10-02', departTime: '09:00', direction: 'NS',
  });
  if (badBuffer.status === 409 && badBuffer.body.error?.code === 'BUFFER_CLOSED') {
    log(`  ${cRed('✘ 缓冲空班拒绝预约（HTTP 409 BUFFER_CLOSED）：')} ${badBuffer.body.error.message}`);
  }

  log(section('10月2日 全部航次装船方案（含 10:00 危化专班 HZ-20261002-NS-1000 与 09:00/11:00 两个缓冲空班）'));
  await printDayFull('2026-10-02');

  log(section('临时加开 10月3日 14:00 危化品专班（运营侧新增罐车运输计划，系统自动划定缓冲并改配缓冲航次原车）'));
  const hz3 = await apiOk<{
    sailing: SailingDetail['sailing']; buffers: SailingDetail['sailing'][];
    tankers: { id: string; plate: string }; moved: MoveRecord[]; notifications: NotificationRow[];
  }>('POST', '/api/sailings/hazmat', {
    date: '2026-10-03', departTime: '14:00', direction: 'NS',
    operator: '海事备案调度', reason: '临时接到成品油运输计划，加开危化专班',
    tankers: [{ passengerName: '孙师傅', phone: '13500003333', plate: '皖C危6688', material: '柴油（易燃液体）', hazmatClass: '3', un: 'UN1202', grossWeightT: 33.5, lengthM: 12.8 }],
  });
  log(`  ${cMagenta('✔ 危化专班已开：')} ${hz3.sailing.id}；缓冲空班：${hz3.buffers.map((b) => `${b.id}(${b.depart_min / 60}:00)`).join('、')}`);
  log(`  缓冲航次上原有的 ${hz3.moved.length} 辆普通车已自动改配并通知：`);
  for (const m of hz3.moved) log(renderMove(m));
  for (const n of hz3.notifications) log(renderNotification(n));
  await apiOk('POST', '/api/operations/allocate-day', { date: '2026-10-03' });
  const dispatch1003 = await apiOk<DispatchResultLite>('POST', '/api/operations/dispatch', { date: '2026-10-03' });
  if (dispatch1003.moved.length) {
    log(section(`10月3日 晚高峰例行调度：${dispatch1003.moved.length} 辆车改配并通知`));
    for (const m of dispatch1003.moved) log(renderMove(m));
  }
  log(section('10月3日 全部航次装船方案（含新增危化专班与缓冲）'));
  await printDayFull('2026-10-03');
  report.stages['2026-10-02'] = { plan: plan1002, dispatch: dispatch1002, badHazmat: badHazmat.body.error?.code };
  report.stages['2026-10-03'] = { hazmat: hz3, dispatch: dispatch1003 };

  // ================= 场景四：10-04 枯水低水位 =================
  log(banner('场景四 · 10月4日 枯水低谷：水位跌破 6.5m 管制线', '重载货车该航次禁航；低坡跳板坡度 >9°，低底盘车/拖挂车同步改配'));
  const wr1004 = await apiOk<WeatherResponseReport>('POST', '/api/operations/weather-response', { date: '2026-10-04' });
  log(renderWeatherReport(wr1004));
  for (const n of wr1004.notifications) log(renderNotification(n));
  log(section('10月4日 全部航次装船方案（被水位/坡度拦下的车已进入下午高水位航次）'));
  await printDayFull('2026-10-04');
  report.stages['2026-10-04'] = wr1004;

  // ================= 场景五：10-05 大雾全线停航 =================
  log(banner('场景五 · 10月5日 凌晨大雾：06:00–09:00 能见度 180–420m（<500m 全线停航）', '停航航次预约自动顺延到恢复航次并逐车通知车主'));
  const wr1005 = await apiOk<WeatherResponseReport>('POST', '/api/operations/weather-response', { date: '2026-10-05' });
  log(renderWeatherReport(wr1005));
  log(section(`大雾停航通知明细（共 ${wr1005.notifications.length} 条短信/APP 推送）`));
  for (const n of wr1005.notifications) log(renderNotification(n));
  log(section('10月5日 全部航次装船方案（06–09 时航次停航无车，受影响车出现在 10 时后恢复航次）'));
  await printDayFull('2026-10-05');
  report.stages['2026-10-05'] = wr1005;

  // ================= 场景六：10-06 夜间雾只停夜航 =================
  log(banner('场景六 · 10月6日 夜间起雾：20:00–21:00 能见度 750–900m（500–1000 档）', '按规定仅停夜航，白班正常；夜航预约顺延至 10月7日早班'));
  const wr1006 = await apiOk<WeatherResponseReport>('POST', '/api/operations/weather-response', { date: '2026-10-06' });
  log(renderWeatherReport(wr1006));
  for (const n of wr1006.notifications) log(renderNotification(n));
  log(section('10月6日 全部航次装船方案（20:00/21:00 夜航停航；08:00 危化专班正常）'));
  await printDayFull('2026-10-06');
  report.stages['2026-10-06'] = wr1006;

  // ================= 场景七：10-07 返程高峰 =================
  log(banner('场景七 · 10月7日 国庆返程高峰', '夜雾顺延车辆已并入早班；排船引擎复核全部容量'));
  const plan1007 = await apiOk<PlanDateReport>('POST', '/api/operations/allocate-day', { date: '2026-10-07' });
  log(renderDayTable(plan1007));
  const dispatch1007 = await apiOk<DispatchResultLite>('POST', '/api/operations/dispatch', { date: '2026-10-07' });
  if (dispatch1007.moved.length) {
    log(section(`10月7日 返程高峰调度：${dispatch1007.moved.length} 辆车改配到当日有余量航次并通知`));
    for (const m of dispatch1007.moved) log(renderMove(m));
  }
  await printDayFull('2026-10-07');
  report.stages['2026-10-07'] = { plan: plan1007, dispatch: dispatch1007 };

  // ================= 汇总 =================
  const week = await apiOk<{ days: Parameters<typeof renderWeekTable>[0] }>('GET', '/api/reports/week?startDate=2026-10-01');
  log(renderWeekTable(week.days));

  const notifs = await apiOk<{ notifications: NotificationRow[] }>('GET', '/api/notifications?limit=500');
  const tplCount = new Map<string, number>();
  for (const n of notifs.notifications) tplCount.set(n.template, (tplCount.get(n.template) ?? 0) + 1);
  log(section('通知发送汇总（短信/APP 推送落库 notification 表）'));
  for (const [tpl, n] of [...tplCount.entries()].sort((a, b) => b[1] - a[1])) log(`  ${pad2(tpl)}：${n} 条`);
  log(`  最近通知总数（接口最多返回 500）：${notifs.notifications.length}`);

  const events = await apiOk<{ events: Array<{ kind: string; message: string }> }>('GET', '/api/events?limit=20');
  log(section('关键操作事件流（op_event，最近 20 条）'));
  for (const e of events.events.slice().reverse()) log(`  [${e.kind}] ${e.message}`);

  report.notificationTemplates = Object.fromEntries(tplCount);
  report.week = week.days;
  writeFileSync(resolve('data/drill-report.json'), JSON.stringify(report, null, 2), 'utf8');

  log(banner('演练完成', 'data/drill-report.json 已写出结构化报告；完整接口见 docs/API.md'));
  log('  复跑方式：npm run drill（自动重建 data/drill.db）');
  log('  启动正式服务：npm run seed && npm start  →  http://127.0.0.1:8787/api/health');
  log('  查看接口文档：docs/API.md');

  await new Promise<void>((resolveClose) => app.close(() => resolveClose()));
  db.close();
}

function cRed(s: string): string { return process.stdout.isTTY ? `\x1b[31m${s}\x1b[0m` : s; }
function cGreen(s: string): string { return process.stdout.isTTY ? `\x1b[32m${s}\x1b[0m` : s; }
function cYellow(s: string): string { return process.stdout.isTTY ? `\x1b[33m${s}\x1b[0m` : s; }
function cMagenta(s: string): string { return process.stdout.isTTY ? `\x1b[35m${s}\x1b[0m` : s; }
function renderMove(m: MoveRecord): string {
  // 复用 render 模块的行格式（避免循环依赖问题，这里内联简化）
  const idTime = (id: string): string => {
    const mm = /-(\d{4})$/.exec(id);
    return mm ? `${mm[1].slice(0, 2)}:${mm[1].slice(2)}` : '';
  };
  return `  ⇄ ${m.plate.padEnd(10)} ${m.vehicleType.padEnd(16)} ${m.fromSailingId}(${idTime(m.fromSailingId)}) → ${m.toDate} ${m.toDeparture} ${m.toSailingId}  [${m.reasonText}]`;
}
function pad2(s: string): string { return s.padEnd(26); }

main().then(() => process.exit(0)).catch((err) => {
  console.error('\n演练脚本异常退出：', err);
  process.exit(1);
});
