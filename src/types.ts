// 渡口预约系统 —— 领域类型定义

export type DirCode = 'NS' | 'SN'; // NS：江北→江南；SN：江南→江北

/** 航次种类：普通班 / 危化品专班 / 临时加班 / 海事缓冲空班 */
export type SailingKind = 'regular' | 'hazmat' | 'extra' | 'buffer';

/** 航次状态 */
export type SailingStatus =
  | 'scheduled' // 已排期，可预约
  | 'planned' // 已生成装载方案
  | 'suspended' // 因天气/水位等停航
  | 'completed' // 已完成（演练中可置位）
  | 'cancelled'; // 人工取消

/** 预约状态 */
export type ReservationStatus =
  | 'booked' // 已预约（尚未排船）
  | 'planned' // 已排入某航次装载方案
  | 'reassigned' // 被调度改配到其他航次（含停航顺延）
  | 'cancelled'; // 已取消

export type RampCode = 'low' | 'std'; // 低坡跳板头 / 标准跳板头

export type StopCode = 'ALL_VIS' | 'NIGHT_VIS' | 'SLOPE_LIMIT' | null;

/** 车辆类型枚举键，对应 catalog.VEHICLE_TYPES */
export type VehicleTypeKey =
  | 'motorcycle'
  | 'car'
  | 'suv'
  | 'van'
  | 'bus'
  | 'tractor'
  | 'light_truck'
  | 'medium_truck'
  | 'heavy_truck'
  | 'tractor_trailer'
  | 'hazmat_tanker';

export interface SailingRow {
  id: string;
  date: string; // YYYY-MM-DD
  depart_min: number; // 当日 0 点起的分钟数
  direction: DirCode;
  kind: SailingKind;
  status: SailingStatus;
  seq: number; // 当日同方向时间顺序
  water_m: number | null;
  visibility_m: number | null;
  slope_low_deg: number | null;
  slope_std_deg: number | null;
  stop_code: StopCode;
  stop_reason: string | null;
  capacity_length_m: number;
  capacity_weight_t: number;
  buffer_for_sailing_id: string | null;
  reason: string | null;
  operator: string | null;
  created_at: string;
}

export interface ReservationRow {
  id: string;
  sailing_id: string; // 车主原始预约航次
  assigned_sailing_id: string | null; // 实际排船航次（改配后变化）
  date: string;
  direction: DirCode;
  passenger_name: string;
  phone: string;
  plate: string;
  vehicle_type: VehicleTypeKey;
  length_m: number; // 车长（不含安全间距）
  gross_weight_t: number; // 总质量（车+货）
  low_chassis: number; // 是否低底盘
  articulated: number; // 是否拖挂/铰接
  heavy_loaded: number; // 是否重载货车
  hazmat_class: string | null; // 危化品类别，如 "3"
  hazmat_un: string | null; // UN 编号，如 "UN1203"
  hazmat_material: string | null; // 品名，如 "汽油"
  fare_amount: number;
  fare_detail: string; // JSON 字符串
  status: ReservationStatus;
  source: string;
  created_at: string;
  note: string | null;
}

export interface LoadingItemRow {
  sailing_id: string;
  reservation_id: string;
  ramp: RampCode;
  seq: number; // 装船顺序
  length_m: number;
  weight_t: number;
}

export interface NotificationRow {
  id: number;
  phone: string;
  reservation_id: string | null;
  sailing_id: string | null;
  channel: 'sms' | 'app_push';
  template: string;
  content: string;
  status: 'sent' | 'failed';
  created_at: string;
}

export interface OpEventRow {
  id: number;
  ts: string;
  kind: string;
  ref_type: string | null;
  ref_id: string | null;
  message: string;
  detail: string | null;
}

/** 天气在某一航次时刻的评估结果 */
export interface WeatherEval {
  waterM: number;
  visibilityM: number;
  slopeLowDeg: number;
  slopeStdDeg: number;
  isNight: boolean;
  stopCode: StopCode;
  stopReason: string | null;
  operable: boolean;
}

export interface RejectedVehicle {
  reservationId: string;
  plate: string;
  vehicleType: VehicleTypeKey;
  reason: string; // 机器码
  reasonText: string; // 中文说明
}

export interface PlanTotals {
  count: number;
  lengthM: number;
  weightT: number;
}

export interface PlanItem extends ReservationRow {
  ramp: RampCode;
  seq: number;
}

export interface SailingPlan {
  items: PlanItem[];
  totals: PlanTotals;
  remaining: { lengthM: number; weightT: number };
  capacity: { lengthM: number; weightT: number };
  rejected: RejectedVehicle[];
}

export interface SailingDetail {
  sailing: SailingRow;
  directionName: string;
  departureTime: string;
  weather: WeatherEval;
  plan: SailingPlan;
}

export interface MoveRecord {
  reservationId: string;
  plate: string;
  vehicleType: VehicleTypeKey;
  fromSailingId: string;
  toSailingId: string;
  toDeparture: string;
  toDate: string;
  reason: string;
  reasonText: string;
  notified: boolean;
}

export interface PlanDateReport {
  date: string;
  sailings: Array<{
    id: string;
    departureTime: string;
    direction: DirCode;
    kind: SailingKind;
    status: SailingStatus;
    placed: number;
    rejected: number;
    remainingLengthM: number;
    remainingWeightT: number;
  }>;
  moved: MoveRecord[];
  unassigned: Array<{ reservationId: string; plate: string; reason: string; reasonText: string }>;
  notificationsSent: number;
}

export interface WeatherResponseReport {
  date: string;
  suspended: Array<{
    sailingId: string;
    departureTime: string;
    direction: DirCode;
    stopCode: StopCode;
    reason: string;
    visibilityM: number;
    waterM: number;
    affected: number;
  }>;
  moved: MoveRecord[];
  unassigned: Array<{ reservationId: string; plate: string; reason: string; reasonText: string }>;
  notifications: NotificationRow[];
  notificationsSent: number;
}
