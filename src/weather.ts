// 一周江水水位与能见度数据的构造（确定性随机 + 脚本化事件），以及航次天气/跳板评估
import {
  RAMP_GEOMETRY, VISIBILITY_RULES, WATER_RULES,
} from './catalog.ts';
import type { WeatherEval } from './types.ts';

/** 确定性伪随机（mulberry32），保证演练数据每次一致 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const DRILL_START_DATE = '2026-10-01';
export const DRILL_DAYS = 7;

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function hhmm(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function parseHHMM(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) throw new Error(`时间格式应为 HH:MM，收到：${s}`);
  const h = Number(m[1]);
  const mm = Number(m[2]);
  if (h > 23 || mm > 59) throw new Error(`非法时间：${s}`);
  return h * 60 + mm;
}

export interface WeatherPoint {
  date: string;
  hour: number; // 0..23
  waterM: number;
  visibilityM: number;
}

/**
 * 构造演练周（2026-10-01 ~ 10-07）逐小时水位与能见度。
 * 剧情事件：
 *  - 10-04 午后枯水低谷：12:00-15:00 水位跌至 5.9~6.4m（低于重载货车 6.5m 管制线，
 *    低坡跳板坡度超过 9°，低底盘车/拖挂车同时候场）；
 *  - 10-05 凌晨至上午大雾：06:00-09:00 能见度 180~420m（<500m 全线停航）；
 *  - 10-06 夜间雾：20:00-21:00 能见度 750~900m（500~1000 档，仅停夜航）。
 */
export function generateWeatherWeek(seed = 20261001): WeatherPoint[] {
  const rnd = mulberry32(seed);
  const points: WeatherPoint[] = [];

  // 脚本化事件覆盖值（date -> hour -> [water, visibility]）
  const overrides: Record<string, Record<number, [number, number]>> = {
    '2026-10-04': {
      11: [6.6, 16000], 12: [6.2, 15000], 13: [5.9, 14000],
      14: [6.0, 13000], 15: [6.4, 12000], 16: [7.0, 12000],
    },
    '2026-10-05': {
      0: [8.1, 320], 1: [8.0, 280], 2: [7.9, 240], 3: [7.8, 200],
      4: [7.7, 260], 5: [7.8, 220], 6: [7.9, 180], 7: [8.0, 210],
      8: [8.1, 300], 9: [8.2, 420], 10: [8.4, 700], 11: [8.6, 1500],
      12: [8.8, 9000],
    },
    '2026-10-06': {
      20: [8.6, 900], 21: [8.5, 750], 22: [8.4, 600], 23: [8.3, 520],
    },
  };

  for (let d = 0; d < DRILL_DAYS; d++) {
    const date = addDays(DRILL_START_DATE, d);
    for (let h = 0; h < 24; h++) {
      // 半日潮近似：周期 12.4h，振幅 1.25m，基准 8.3m，加小幅随机
      const tide = 1.25 * Math.sin((2 * Math.PI * (h - 3)) / 12.4);
      const water = Math.round((8.3 + tide + (rnd() - 0.5) * 0.25) * 100) / 100;
      // 能见度：白天好、夜间略差，偶发轻雾
      const dayFactor = h >= 7 && h <= 18 ? 1 : 0.55;
      let vis = Math.round((9000 + rnd() * 11000) * dayFactor + rnd() * 2000);
      if (rnd() < 0.06) vis = Math.round(1500 + rnd() * 2500); // 零星轻雾
      let point: WeatherPoint = { date, hour: h, waterM: water, visibilityM: vis };
      const ov = overrides[date]?.[h];
      if (ov) point = { date, hour: h, waterM: ov[0], visibilityM: ov[1] };
      points.push(point);
    }
  }
  return points;
}

/** 由水位计算某一类跳板的坡度（度） */
export function rampSlopeDeg(waterM: number, ramp: 'low' | 'std'): number {
  const g = RAMP_GEOMETRY;
  const deckElev = waterM + g.deckFreeboardM;
  const dh = Math.max(0.2, g.shoreHingeM - deckElev);
  const len = ramp === 'low' ? g.lowRampLengthM : g.stdRampLengthM;
  return Math.round((Math.atan(dh / len) * 180 / Math.PI) * 100) / 100;
}

export function isNightDeparture(departMin: number): boolean {
  return departMin >= VISIBILITY_RULES.nightStartMin || departMin < VISIBILITY_RULES.nightEndMin;
}

/**
 * 评估某个航次在其出发时刻天气/水位下的通航状态。
 * 管制优先级：能见度全线停航 > 夜间能见度停夜航 > 跳板极限。
 * 车辆级的水位/坡度限制在 engine 的 eligibility 中按车型判定。
 */
export function evaluateWeather(
  waterM: number,
  visibilityM: number,
  departMin: number,
): WeatherEval {
  const slopeLowDeg = rampSlopeDeg(waterM, 'low');
  const slopeStdDeg = rampSlopeDeg(waterM, 'std');
  const night = isNightDeparture(departMin);

  let stopCode: WeatherEval['stopCode'] = null;
  let stopReason: string | null = null;

  if (visibilityM < VISIBILITY_RULES.allStopBelowM) {
    stopCode = 'ALL_VIS';
    stopReason = `能见度 ${visibilityM}m 低于全线停航标准 ${VISIBILITY_RULES.allStopBelowM}m`;
  } else if (night && visibilityM < VISIBILITY_RULES.nightStopBelowM) {
    stopCode = 'NIGHT_VIS';
    stopReason = `夜间能见度 ${visibilityM}m 低于夜航停航标准 ${VISIBILITY_RULES.nightStopBelowM}m`;
  } else if (slopeStdDeg > RAMP_GEOMETRY.stdMaxSlopeDeg) {
    stopCode = 'SLOPE_LIMIT';
    stopReason = `标准跳板坡度 ${slopeStdDeg}° 超过安全极限 ${RAMP_GEOMETRY.stdMaxSlopeDeg}°`;
  }

  return {
    waterM,
    visibilityM,
    slopeLowDeg,
    slopeStdDeg,
    isNight: night,
    stopCode,
    stopReason,
    operable: stopCode === null,
  };
}

/** 车辆在某航次天气下的具体禁载原因（返回 null 表示可装） */
export function vehicleBlockReason(
  v: {
    vehicle_type: string;
    gross_weight_t: number;
    low_chassis?: number | boolean;
    articulated?: number | boolean;
    heavy_loaded?: number | boolean;
    hazmat_class?: string | null;
  },
  ev: WeatherEval,
  sailingKind: string,
): string | null {
  const hazmat = v.vehicle_type === 'hazmat_tanker' || !!v.hazmat_class;

  // 航次级停航
  if (ev.stopCode === 'ALL_VIS') return 'WEATHER_ALL_STOP';
  if (ev.stopCode === 'NIGHT_VIS') return 'WEATHER_NIGHT_STOP';
  if (ev.stopCode === 'SLOPE_LIMIT') return 'RAMP_STD_TOO_STEEP';

  // 危化品只能走专班；专班也只装危化品
  if (hazmat && sailingKind !== 'hazmat') return 'HAZMAT_WRONG_SAILING';
  if (!hazmat && sailingKind === 'hazmat') return 'NON_HAZMAT_ON_HAZMAT';
  if (sailingKind === 'buffer') return 'BUFFER_EMPTY';

  // 重载货车水位管制
  const heavy =
    !!v.heavy_loaded ||
    v.gross_weight_t >= WATER_RULES.heavyLoadedMinT ||
    v.vehicle_type === 'heavy_truck' ||
    v.vehicle_type === 'tractor_trailer' ||
    v.vehicle_type === 'hazmat_tanker';
  if (heavy && ev.waterM < WATER_RULES.heavyTruckMinLevelM) {
    return 'LOW_WATER_HEAVY_FORBIDDEN';
  }

  // 低底盘车 / 拖挂车走低坡端，受低坡坡度限制
  const needLow =
    !!v.low_chassis || !!v.articulated ||
    v.vehicle_type === 'tractor_trailer' || v.vehicle_type === 'hazmat_tanker';
  if (needLow && ev.slopeLowDeg > RAMP_GEOMETRY.lowMaxSlopeDeg) {
    return 'RAMP_LOW_TOO_STEEP';
  }
  if (!needLow && ev.slopeStdDeg > RAMP_GEOMETRY.stdMaxSlopeDeg) {
    return 'RAMP_STD_TOO_STEEP';
  }
  return null;
}

export const REASON_TEXT: Record<string, string> = {
  WEATHER_ALL_STOP: '大雾能见度低于 500 米，全线停航',
  WEATHER_NIGHT_STOP: '夜间能见度低于 1000 米，夜航停航',
  SLOPE_LIMIT: '跳板坡度过大，航次停航',
  RAMP_LOW_TOO_STEEP: '水位过低导致低坡跳板超坡，低底盘车/拖挂车不能上船',
  RAMP_STD_TOO_STEEP: '标准跳板坡度过大，车辆不能上船',
  LOW_WATER_HEAVY_FORBIDDEN: '水位低于 6.5 米管制线，重载货车该航次禁止上船',
  CAPACITY_LENGTH: '甲板车道长度不足',
  CAPACITY_WEIGHT: '渡船载重吨位不足',
  CAPACITY_FULL: '航次舱位（车道/吨位）已满',
  HAZMAT_WRONG_SAILING: '危化品车必须走危化品专班，不得混入普通班次',
  NON_HAZMAT_ON_HAZMAT: '危化品专班只允许危化品车辆',
  BUFFER_EMPTY: '海事规定的危化品缓冲空班，不载车',
  SAILING_SUSPENDED: '航次已停航',
  SAILING_CANCELLED: '航次已取消',
};
