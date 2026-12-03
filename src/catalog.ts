// 车辆目录、计价与渡口业务规则常量
import type { VehicleTypeKey } from './types.ts';

export const DIR_NAMES: Record<'NS' | 'SN', string> = {
  NS: '江北→江南',
  SN: '江南→江北',
};

export const DIR_SHORT: Record<'NS' | 'SN', string> = {
  NS: '江北',
  SN: '江南',
};

/** 渡船甲板容量：有效车道长度（米）与总载重（吨） */
export const FERRY_CAPACITY = {
  laneLengthM: 60,
  weightCapacityT: 120,
} as const;

/**
 * 跳板坡度模型（演练用简化几何）：
 * 岸侧跳板铰点高程固定 SHORE_HINGE_M，渡船甲板高程 ≈ 水位 + DECK_FREEBOARD_M，
 * 跳板水平长度低坡端更长（L_LOW）、标准坡端更短（L_STD），
 * slope = atan(岸侧与甲板高差 / 跳板水平长度)。
 * 江水回落 → 高差变大 → 坡度变陡。
 */
export const RAMP_GEOMETRY = {
  shoreHingeM: 11.0,
  deckFreeboardM: 1.1,
  lowRampLengthM: 22, // 低坡跳板那一头（更长、更缓）
  stdRampLengthM: 12, // 标准坡跳板
  lowMaxSlopeDeg: 9.0, // 低底盘车/拖挂车允许的最大低坡坡度
  stdMaxSlopeDeg: 20.0, // 普通车辆允许的最大标准坡坡度
} as const;

/** 水位管制（高程，米，当地航行基准面） */
export const WATER_RULES = {
  heavyTruckMinLevelM: 6.5, // 水位低于此值，重载货车该航次禁止上船
  heavyLoadedMinT: 20, // 总质量 ≥ 20t 的货车视为重载货车
} as const;

/** 能见度管制（米） */
export const VISIBILITY_RULES = {
  allStopBelowM: 500, // 低于 500m：全线停航
  nightStopBelowM: 1000, // 低于 1000m：仅停夜航
  nightStartMin: 20 * 60, // 20:00 起为夜航
  nightEndMin: 6 * 60, // 06:00 前为夜航
} as const;

/** 危化品专班海事缓冲：专班前后各空出的航次数（不载客/车） */
export const HAZMAT_BUFFER_SLOTS = 1;

/** 预约/调度搜索顺延的最大天数 */
export const REBOOK_MAX_DAYS = 6;

export interface VehicleSpec {
  key: VehicleTypeKey;
  label: string;
  short: string;
  lengthM: [number, number]; // 随机车长区间
  weightT: [number, number]; // 随机总质量区间
  baseFare: number; // 起步价（元/车次）
  perTonFare: number; // 每吨加收（元/吨）
  lowChassisChance?: number; // 生成数据时低底盘概率
  articulated?: boolean; // 拖挂/铰接
  heavy?: boolean; // 重载货车
  hazmat?: boolean; // 危化品车
}

export const VEHICLE_CATALOG: Record<VehicleTypeKey, VehicleSpec> = {
  motorcycle: {
    key: 'motorcycle', label: '摩托车', short: '摩托',
    lengthM: [1.8, 2.3], weightT: [0.18, 0.35],
    baseFare: 8, perTonFare: 0,
  },
  car: {
    key: 'car', label: '小型客车（轿车）', short: '小车',
    lengthM: [4.4, 4.9], weightT: [1.2, 1.8],
    baseFare: 20, perTonFare: 4, lowChassisChance: 0.16,
  },
  suv: {
    key: 'suv', label: 'SUV/MPV', short: 'SUV',
    lengthM: [4.7, 5.2], weightT: [1.7, 2.4],
    baseFare: 30, perTonFare: 4,
  },
  van: {
    key: 'van', label: '面包车/轻客', short: '面包',
    lengthM: [4.3, 4.8], weightT: [1.4, 2.1],
    baseFare: 25, perTonFare: 4,
  },
  bus: {
    key: 'bus', label: '大客车', short: '客车',
    lengthM: [9.5, 11.0], weightT: [9, 14],
    baseFare: 80, perTonFare: 5,
  },
  tractor: {
    key: 'tractor', label: '拖拉机', short: '拖拉机',
    lengthM: [3.6, 4.6], weightT: [1.8, 3.0],
    baseFare: 30, perTonFare: 3,
  },
  light_truck: {
    key: 'light_truck', label: '轻型货车', short: '轻货',
    lengthM: [5.0, 6.2], weightT: [2.5, 4.5],
    baseFare: 40, perTonFare: 4,
  },
  medium_truck: {
    key: 'medium_truck', label: '中型货车', short: '中货',
    lengthM: [6.8, 8.6], weightT: [6, 11],
    baseFare: 70, perTonFare: 4,
  },
  heavy_truck: {
    key: 'heavy_truck', label: '重型货车', short: '重货',
    lengthM: [10.5, 12.5], weightT: [22, 34],
    baseFare: 120, perTonFare: 3, heavy: true,
  },
  tractor_trailer: {
    key: 'tractor_trailer', label: '拖挂车/半挂车', short: '拖挂',
    lengthM: [14.5, 16.5], weightT: [30, 46],
    baseFare: 180, perTonFare: 2.5, articulated: true, heavy: true,
  },
  hazmat_tanker: {
    key: 'hazmat_tanker', label: '危化品罐车', short: '危化罐车',
    lengthM: [11.5, 13.5], weightT: [26, 40],
    baseFare: 260, perTonFare: 4, articulated: true, heavy: true, hazmat: true,
  },
};

export const VEHICLE_TYPE_ORDER: VehicleTypeKey[] = [
  'motorcycle', 'car', 'suv', 'van', 'bus', 'tractor',
  'light_truck', 'medium_truck', 'heavy_truck', 'tractor_trailer', 'hazmat_tanker',
];

/** 按车型 + 吨位计价：起步价 + 吨位加收，四舍五入到元 */
export function quoteFare(type: VehicleTypeKey, grossWeightT: number): {
  amount: number;
  detail: { base: number; tonnageFee: number; perTon: number; weightT: number };
} {
  const spec = VEHICLE_CATALOG[type];
  const tonnageFee = Math.round(spec.perTonFare * grossWeightT);
  const amount = spec.baseFare + tonnageFee;
  return {
    amount,
    detail: { base: spec.baseFare, tonnageFee, perTon: spec.perTonFare, weightT: Math.round(grossWeightT * 10) / 10 },
  };
}

/** 该车辆是否必须走低坡跳板那一头：低底盘 或 拖挂/铰接 */
export function needsLowRamp(v: { low_chassis?: number | boolean; articulated?: number | boolean; vehicle_type?: VehicleTypeKey }): boolean {
  if (v.low_chassis || v.articulated) return true;
  if (v.vehicle_type === 'tractor_trailer' || v.vehicle_type === 'hazmat_tanker') return true;
  return false;
}

/** 是否重载货车（水位管制对象） */
export function isHeavyLoaded(v: { heavy_loaded?: number | boolean; gross_weight_t: number; vehicle_type?: VehicleTypeKey }): boolean {
  if (v.heavy_loaded) return true;
  if (v.gross_weight_t >= WATER_RULES.heavyLoadedMinT) return true;
  if (v.vehicle_type === 'heavy_truck' || v.vehicle_type === 'tractor_trailer' || v.vehicle_type === 'hazmat_tanker') return true;
  return false;
}

export const HAZMAT_MATERIALS = [
  { hazmatClass: '3', un: 'UN1203', material: '汽油（易燃液体）' },
  { hazmatClass: '3', un: 'UN1202', material: '柴油（易燃液体）' },
  { hazmatClass: '2.1', un: 'UN1972', material: '液化天然气（易燃气体）' },
  { hazmatClass: '8', un: 'UN1760', material: '腐蚀性液体' },
  { hazmatClass: '5.1', un: 'UN1942', material: '硝酸铵（氧化性物质）' },
];

/** 业务错误码 → HTTP 状态 */
export class ApiError extends Error {
  code: string;
  status: number;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function maskPhone(phone: string): string {
  return phone.length === 11 ? `${phone.slice(0, 3)}****${phone.slice(7)}` : phone;
}
