// 演练终端渲染：航次装载清单、剩余车道长度/吨位、事件报告
import { DIR_NAMES, VEHICLE_CATALOG, maskPhone } from './catalog.ts';
import { hhmm } from './weather.ts';
import type {
  MoveRecord, NotificationRow, PlanDateReport, SailingDetail, WeatherResponseReport,
} from './types.ts';

const USE_COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const c = {
  bold: (s: string) => (USE_COLOR ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s: string) => (USE_COLOR ? `\x1b[2m${s}\x1b[0m` : s),
  red: (s: string) => (USE_COLOR ? `\x1b[31m${s}\x1b[0m` : s),
  green: (s: string) => (USE_COLOR ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s: string) => (USE_COLOR ? `\x1b[33m${s}\x1b[0m` : s),
  cyan: (s: string) => (USE_COLOR ? `\x1b[36m${s}\x1b[0m` : s),
  magenta: (s: string) => (USE_COLOR ? `\x1b[35m${s}\x1b[0m` : s),
};

/** 去掉 ANSI 颜色码后计算显示宽度（中文/全角按 2） */
function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}
function dw(s: string): number {
  const plain = stripAnsi(s);
  let w = 0;
  for (const ch of plain) {
    const code = ch.codePointAt(0) ?? 0;
    w += code > 0x2E7F ? 2 : 1;
  }
  return w;
}
function pad(s: string, width: number): string {
  const gap = width - dw(s);
  return gap > 0 ? s + ' '.repeat(gap) : s;
}

export function banner(title: string, sub = ''): string {
  const line = '═'.repeat(78);
  return `\n${c.cyan(line)}\n${c.bold(c.cyan(`  ${title}`))}${sub ? c.dim(`   ${sub}`) : ''}\n${c.cyan(line)}`;
}

export function section(title: string): string {
  return `\n${c.bold(c.yellow(`▌ ${title}`))}\n${c.dim('─'.repeat(78))}`;
}

const KIND_LABEL: Record<string, string> = {
  regular: '普通班',
  hazmat: '危化品专班',
  extra: '临时加班',
  buffer: '海事缓冲空班',
};

const STATUS_LABEL: Record<string, string> = {
  scheduled: '已排期',
  planned: '已排船',
  suspended: '已停航',
  completed: '已完成',
  cancelled: '已取消',
};

/** 渲染单个航次的完整装载清单（含每辆车、坡道去向、剩余车道长度与吨位） */
export function renderSailingBlock(d: SailingDetail): string {
  const s = d.sailing;
  const ev = d.weather;
  const out: string[] = [];
  const kindTag = s.kind === 'hazmat'
    ? c.magenta(`[${KIND_LABEL[s.kind]}]`)
    : s.kind === 'extra'
      ? c.green(`[${KIND_LABEL[s.kind]}]`)
      : s.kind === 'buffer'
        ? c.yellow(`[${KIND_LABEL[s.kind]}]`)
        : c.dim(`[${KIND_LABEL[s.kind]}]`);
  const statusTag = s.status === 'suspended' ? c.red(STATUS_LABEL[s.status]) : c.green(STATUS_LABEL[s.status]);

  out.push(c.bold(`┌─ 航次 ${s.id}  ${s.date} ${d.departureTime}  ${DIR_NAMES[s.direction]}  ${kindTag}  状态:${statusTag}`));
  out.push(`│  水文/气象：水位 ${ev.waterM.toFixed(1)}m ｜ 能见度 ${ev.visibilityM >= 1000 ? `${(ev.visibilityM / 1000).toFixed(1)}km` : `${ev.visibilityM}m`} ｜ 跳板坡度 低坡端 ${ev.slopeLowDeg.toFixed(1)}° / 标准端 ${ev.slopeStdDeg.toFixed(1)}°${ev.isNight ? ' ｜ 夜航' : ''}`);
  if (s.reason) out.push(`│  备注：${c.yellow(s.reason)}`);
  if (ev.stopCode) out.push(`│  ${c.red(`停航管制：${ev.stopReason ?? ev.stopCode}`)}`);

  const lowCount = d.plan.items.filter((it) => it.ramp === 'low').length;
  const stdCount = d.plan.items.length - lowCount;
  out.push(`│  装船 ${c.bold(String(d.plan.totals.count))} 辆（走低坡跳板 ${lowCount} 辆 / 标准跳板 ${stdCount} 辆）`);
  out.push(`│  车道长度：已用 ${d.plan.totals.lengthM.toFixed(1)} / ${d.plan.capacity.lengthM} m　${c.bold(c.green(`剩余 ${d.plan.remaining.lengthM.toFixed(1)} m`))}`);
  out.push(`│  载重吨位：已用 ${d.plan.totals.weightT.toFixed(1)} / ${d.plan.capacity.weightT} t　${c.bold(c.green(`剩余 ${d.plan.remaining.weightT.toFixed(1)} t`))}`);

  if (d.plan.items.length === 0) {
    if (s.kind === 'buffer') {
      out.push(`│  ${c.yellow('  ⚠ 海事规定：危化品专班前后各空出一个航次，本航次不载客、不载车（空航运行）。')}`);
    } else if (s.status === 'suspended') {
      out.push(`│  ${c.red('  ✗ 本航次停航，无装载车辆；受影响预约已自动顺延（见调度报告）。')}`);
    } else {
      out.push(`│  ${c.dim('  （本航次暂无预约车辆）')}`);
    }
  } else {
    out.push(`│  ${pad('序号', 4)}${pad('跳板', 8)}${pad('车牌', 10)}${pad('车型', 16)}${pad('车长m', 7)}${pad('总质量t', 8)}${pad('运费', 7)} 车主 / 预约号`);
    d.plan.items.forEach((it, idx) => {
      const r = it as unknown as import('./types.ts').ReservationRow;
      const spec = VEHICLE_CATALOG[r.vehicle_type];
      const rampTag = it.ramp === 'low' ? c.magenta('低坡端') : c.dim('标准端');
      const fare = r.fare_amount != null ? `¥${r.fare_amount}` : '-';
      const line = `${pad(String(idx + 1).padStart(2), 4)}${pad(rampTag, 8)}${pad(r.plate, 10)}${pad(spec?.short ?? r.vehicle_type, 14)}${pad(r.length_m.toFixed(1), 7)}${pad(r.gross_weight_t.toFixed(1), 8)}${pad(fare, 7)} ${r.passenger_name} ${r.id}${r.status === 'reassigned' ? c.cyan(' [改配]') : ''}`;
      out.push(`│  ${line}`);
    });
  }

  if (d.plan.rejected.length > 0) {
    out.push(`│  ${c.red(`未装入（${d.plan.rejected.length}）：`)}`);
    for (const rej of d.plan.rejected) {
      out.push(`│    - ${rej.plate}（${VEHICLE_CATALOG[rej.vehicleType]?.short ?? rej.vehicleType}）：${c.red(rej.reasonText)}`);
    }
  }
  out.push(c.bold('└' + '─'.repeat(76)));
  return out.join('\n');
}

/** 某日全部航次的紧凑总览表 */
export function renderDayTable(report: PlanDateReport): string {
  const out: string[] = [];
  out.push(c.bold(`\n  ${report.date} 航次总览（共 ${report.sailings.length} 个航次）`));
  out.push(`  ${pad('航次ID', 22)}${pad('时间', 7)}${pad('方向', 10)}${pad('种类', 12)}${pad('状态', 8)}${pad('装车', 5)}${pad('余车道m', 9)}${pad('余吨位t', 9)}异常`);
  for (const s of report.sailings) {
    const abnormal = s.rejected > 0 ? c.red(`${s.rejected}辆待改配`) : s.status === 'suspended' ? c.red('停航') : '';
    const id = s.id.length > 20 ? `${s.id.slice(0, 19)}…` : s.id;
    out.push(`  ${pad(id, 22)}${pad(s.departureTime, 7)}${pad(DIR_NAMES[s.direction], 10)}${pad(KIND_LABEL[s.kind], 12)}${pad(STATUS_LABEL[s.status] ?? s.status, 8)}${pad(String(s.placed), 5)}${pad(s.remainingLengthM.toFixed(1), 9)}${pad(s.remainingWeightT.toFixed(1), 9)}${abnormal}`);
  }
  return out.join('\n');
}

export function renderMoveLine(m: MoveRecord): string {
  return `  ${c.cyan('⇄')} ${pad(m.plate, 10)} ${pad(m.vehicleType, 16)} ${m.fromSailingId}(${hhmmFromId(m.fromSailingId)}) → ${c.green(`${m.toDate} ${m.toDeparture} ${m.toSailingId}`)}  ${c.yellow(`[${m.reasonText}]`)}`;
}

function hhmmFromId(id: string): string {
  const m = /-(\d{4})$/.exec(id);
  return m ? `${m[1].slice(0, 2)}:${m[1].slice(2)}` : '';
}

export function renderNotification(n: NotificationRow): string {
  return `  ${c.dim(n.created_at.slice(11, 19))} ${c.green('📱')} → ${pad(maskPhone(n.phone), 13)} ${c.dim(n.template)}  ${n.content}`;
}

export function renderWeatherReport(r: WeatherResponseReport): string {
  const out: string[] = [];
  out.push(section(`天气响应报告 ${r.date}`));
  if (r.suspended.length === 0) {
    out.push(`  ${c.green('当日无航次因能见度/坡度停航。')}`);
  } else {
    out.push(c.red(`  停航航次 ${r.suspended.length} 个：`));
    for (const s of r.suspended) {
      out.push(`    ✗ ${s.sailingId} ${s.departureTime} ${DIR_NAMES[s.direction]} 能见度${s.visibilityM}m/水位${s.waterM.toFixed(1)}m —— ${c.red(s.reason)}（原预约 ${s.affected} 辆）`);
    }
  }
  out.push(`  自动改配/顺延 ${c.bold(String(r.moved.length))} 辆，生成通知 ${c.bold(String(r.notificationsSent))} 条；未解决 ${r.unassigned.length} 辆。`);
  if (r.moved.length > 0) {
    out.push(c.bold('  改配明细：'));
    for (const m of r.moved) out.push(renderMoveLine(m));
  }
  if (r.unassigned.length > 0) {
    out.push(c.red('  需人工处理：'));
    for (const u of r.unassigned) out.push(`    ! ${u.plate}：${u.reasonText}`);
  }
  return out.join('\n');
}

export function renderWeekTable(days: Array<{
  date: string; sailingsTotal: number; sailingsByKind: Record<string, number>;
  suspended: number; reservations: number; revenue: number; loadedVehicles: number;
  rebooked: number; utilization: { lengthPct: number; weightPct: number };
}>): string {
  const out: string[] = [section('演练周运营汇总（2026-10-01 ~ 10-07）')];
  out.push(`  ${pad('日期', 12)}${pad('航次', 5)}${pad('普通', 5)}${pad('危化', 5)}${pad('加班', 5)}${pad('缓冲', 5)}${pad('停航', 5)}${pad('预约', 5)}${pad('装车', 5)}${pad('改配', 5)}${pad('收入¥', 9)}${pad('车道利用', 9)}${pad('吨位利用', 9)}`);
  for (const d of days) {
    out.push(`  ${pad(d.date, 12)}${pad(String(d.sailingsTotal), 5)}${pad(String(d.sailingsByKind.regular ?? 0), 5)}${pad(String(d.sailingsByKind.hazmat ?? 0), 5)}${pad(String(d.sailingsByKind.extra ?? 0), 5)}${pad(String(d.sailingsByKind.buffer ?? 0), 5)}${pad(String(d.suspended), 5)}${pad(String(d.reservations), 5)}${pad(String(d.loadedVehicles), 5)}${pad(String(d.rebooked), 5)}${pad(String(d.revenue), 9)}${pad(`${d.utilization.lengthPct}%`, 9)}${pad(`${d.utilization.weightPct}%`, 9)}`);
  }
  return out.join('\n');
}
