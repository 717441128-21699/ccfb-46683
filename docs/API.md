# 江城汽车渡口 · 过渡预约后台 接口文档

> 技术栈：TypeScript（Node.js 原生类型擦除直接运行）+ Node.js 内置 `node:http` + SQLite（Node 内置 `node:sqlite`，**零第三方运行时依赖**）。
> 演练数据周：**2026-10-01 ~ 2026-10-07（国庆黄金周）**。

---

## 1. 快速开始

```bash
# 环境要求：Node.js >= 22.6（开发机实测 v24.19），无需 npm install 即可运行
npm run seed      # 重建 data/ferry.db，写入一周天气/水位、时刻表、危化专班、约 780 辆预约
npm start         # 启动 API 服务，默认 http://127.0.0.1:8787 （PORT=9000 npm start 可改端口）
npm run drill     # 一键演练：自动建 data/drill.db、起服务、跑完整剧情并在终端打印每个航次清单
npm run typecheck # 可选：类型检查（需先 npm install 安装 typescript / @types/node）
```

- 数据库路径可用环境变量 `FERRY_DB` 覆盖；服务端口用 `PORT` 覆盖。
- 演练脚本 `src/drill.ts` 全部通过本文档的 HTTP 接口驱动（不是直接调内部函数），因此演练同时是接口的端到端回归。
- 终端输出同时落库到 `data/drill-report.json`（结构化报告）；完整终端日志可自行重定向：
  `node src/drill.ts 2>&1 | tee data/drill.log`（PowerShell：`node src/drill.ts *> data/drill.log`）。

---

## 2. 通用约定

- Base URL：`http://127.0.0.1:8787/api/v1`？——本服务所有接口前缀为 **`/api`**（无版本段，当前为 v1 形态）。
- 请求/响应均为 `application/json; charset=utf-8`；请求体上限 1 MB。
- 统一成功信封：

```json
{ "ok": true, "data": { } }
```

- 统一错误信封（HTTP 状态码与业务错误码）：

```json
{ "ok": false, "error": { "code": "HAZMAT_WRONG_SAILING", "message": "危化品车……必须预约危化品专班……", "details": null } }
```

| HTTP 状态 | 含义 |
|---|---|
| 200 | 成功 |
| 400 | 请求参数/业务规则不合法（如危化车混普通班、时间格式错、JSON 非法） |
| 404 | 航次/预约不存在 |
| 409 | 状态冲突（航次停航/取消、缓冲班不可约、容量不足等） |
| 413 | 请求体过大 |
| 500 | 服务内部错误 |

- 时间：日期 `YYYY-MM-DD`；时刻 `HH:MM`（24 小时制）；接口内部用 `depart_min`（当日 0 点起分钟数）排序与评估。
- 方向枚举：`NS` = 江北→江南，`SN` = 江南→江北。
- 航次 ID 规则：
  - 普通班：`F20261001-NS-1700`（日期-方向-HHMM）
  - 危化专班：`HZ-20261002-NS-1000`
  - 临时加班：`EX-20261001-NS-1830`（重复时刻自动加 `-2` 后缀）
- 预约 ID：`R20261001-0001`（按日期顺序发号）。

---

## 3. 业务规则与阈值（`GET /api/config` 可查）

### 3.1 渡船容量与坡道分流

| 规则 | 取值 |
|---|---|
| 单船有效车道长度 | **60 m** |
| 单船总载重 | **120 t** |
| 低坡跳板端设计 | 跳板水平长 22 m，安全最大坡度 **9.0°** |
| 标准坡跳板端设计 | 跳板水平长 12 m，安全最大坡度 **20.0°** |
| 坡度随水位变化 | `slope = atan((岸侧铰点高程 11.0 − (水位 + 甲板干舷 1.1)) / 跳板水平长度)`（度）。江水回落 → 高差增大 → 坡度变陡 |
| 必须走低坡跳板那一头的车 | **底盘过低的车**（数据中约 16% 轿车标记 `low_chassis=1`）与**拖挂/铰接车**（半挂车、危化罐车、`articulated=1`） |
| 水位管制 | 水位 **< 6.5 m** 时，**重载货车**（总质量 ≥ 20 t 或车型为重货/拖挂/罐车）该航次禁止上船 |
| 低坡坡度管制 | 低坡端坡度 > 9° 时，低底盘车/拖挂车该航次不能上船（自动改配） |
| 标准坡管制 | 标准端坡度 > 20° 时，普通车也不能上船（航次级停航） |

> 演练周 10-04 午后枯水低谷水位 5.9~6.4 m：12:00–15:00 航次同时触发水位线与低坡超坡，演练脚本投放了 10 辆敏感车验证。

### 3.2 能见度与停航档位

| 档位 | 条件 | 处置 |
|---|---|---|
| 全线停航 | 能见度 **< 500 m**（不分昼夜） | 当日所有航次 `suspended`，预约自动顺延并通知 |
| 仅停夜航 | 夜航时段（**20:00–06:00**）且能见度 **< 1000 m**（但 ≥500 m） | 仅 20:00/21:00 等夜航停航，白班正常 |
| 正常 | 其余 | 正常排船 |

演练事件：10-05 06:00–09:00 能见度 180–420 m（8 个航次停航）；10-06 20:00–21:00 能见度 750–900 m（4 个夜航停航，顺延至 10-07 早班）。

### 3.3 危化品专班与海事缓冲

- 危化品车（`vehicleType=hazmat_tanker` 或带 `hazmatClass`）**只能**预约 `kind=hazmat` 专班；混入普通班返回 `400 HAZMAT_WRONG_SAILING`。
- 危化专班开设时，系统自动把**同方向时间上前后相邻的各 1 个普通航次**改为 `kind=buffer`（海事缓冲空班）：不接受预约（`409 BUFFER_CLOSED`）、不装任何车；缓冲航次上已有预约自动改配到其他航次并发送 `HAZMAT_BUFFER_REBOOK` 通知。
- 演练数据含 3 个预置危化专班（10-02 10:00 NS、10-04 09:00 SN、10-06 08:00 NS，各 2 辆罐车）与 6 个缓冲空班；演练中还通过接口临时加开 10-03 14:00 NS 危化专班。

### 3.4 计价（按车型 + 吨位）

`运费 = 起步价 baseFare + round(perTonFare × 总质量t)`，服务端计算并落库，客户端传入价格不被采信。

| 车型 key | 名称 | 车长区间(m) | 总质量区间(t) | 起步价(元) | 吨加收(元/t) | 备注 |
|---|---|---|---|---|---|---|
| `motorcycle` | 摩托车 | 1.8–2.3 | 0.18–0.35 | 8 | 0 | |
| `car` | 小型客车（轿车） | 4.4–4.9 | 1.2–1.8 | 20 | 4 | 约 16% 低底盘 |
| `suv` | SUV/MPV | 4.7–5.2 | 1.7–2.4 | 30 | 4 | |
| `van` | 面包车/轻客 | 4.3–4.8 | 1.4–2.1 | 25 | 4 | |
| `bus` | 大客车 | 9.5–11.0 | 9–14 | 80 | 5 | |
| `tractor` | 拖拉机 | 3.6–4.6 | 1.8–3.0 | 30 | 3 | |
| `light_truck` | 轻型货车 | 5.0–6.2 | 2.5–4.5 | 40 | 4 | |
| `medium_truck` | 中型货车 | 6.8–8.6 | 6–11 | 70 | 4 | |
| `heavy_truck` | 重型货车 | 10.5–12.5 | 22–34 | 120 | 3 | 重载管制对象 |
| `tractor_trailer` | 拖挂车/半挂车 | 14.5–16.5 | 30–46 | 180 | 2.5 | 铰接→走低坡 |
| `hazmat_tanker` | 危化品罐车 | 11.5–13.5 | 26–40 | 260 | 4 | 仅危化专班，附加危化信息 |

示例：1 辆 33.5 t 柴油罐车 = 260 + 4×33.5 = **¥394**；1 辆 1.5 t 低底盘轿车 = 20 + 4×1.5 = **¥26**。

### 3.5 排船与改配算法

1. **准入**：逐车按 3.1/3.2/3.3 检查航次天气、水位、坡度、班种；不满足进入 `rejected` 并带机器码原因。
2. **打包**：合格车辆按车长降序、总质量降序（大件先占位）贪心装入，同时校验 `已用车长 + 车长 ≤ 60` 与 `已用吨位 + 总质量 ≤ 120`；装不下的车标记 `CAPACITY_LENGTH / CAPACITY_WEIGHT`。
3. **坡道分配**：`needsLowRamp` 的车 `ramp=low`，其余 `ramp=std`；`seq` 为装船顺序。
4. **改配/顺延**：未上车车辆在**同方向**、未来 6 天内寻找最早满足「天气准入 + 班种匹配 + 双资源余量」的航次（优先原时刻之后），写入 `assigned_sailing_id`、状态置 `reassigned`，重建目标航次计划，并写一条通知（短信/APP 推送落 `notification` 表）。
5. 天气响应接口把「停航标记 → 全日重排 → 改配 → 通知」做成一个事务性编排；人工停航接口同理。

---

## 4. 数据模型（SQLite 表）

| 表 | 说明 | 关键字段 |
|---|---|---|
| `weather_hour` | 逐小时水位/能见度（演练周 168 行） | `date, hour, water_m, visibility_m`，PK(date,hour) |
| `sailing` | 航次 | `id, date, depart_min, direction(NS/SN), kind(regular/hazmat/extra/buffer), status(scheduled/planned/suspended/completed/cancelled), seq, water_m, visibility_m, slope_low_deg, slope_std_deg, stop_code, stop_reason, capacity_length_m, capacity_weight_t, buffer_for_sailing_id, reason, operator` |
| `reservation` | 预约 | `id, sailing_id`（原始预约）, `assigned_sailing_id`（实际排船）, `date, direction, passenger_name, phone, plate, vehicle_type, length_m, gross_weight_t, low_chassis, articulated, heavy_loaded, hazmat_class/un/material, fare_amount, fare_detail(JSON), status(booked/planned/reassigned/cancelled), source(app/window/operator), created_at, note` |
| `loading_item` | 装船方案明细 | `sailing_id, reservation_id(PK), ramp(low/std), seq, length_m, weight_t` |
| `notification` | 通知记录（模拟短信/推送） | `id, phone, reservation_id, sailing_id, channel(sms/app_push), template, content, status, created_at` |
| `op_event` | 操作事件流 | `id, ts, kind, ref_type, ref_id, message, detail(JSON)` |

---

## 5. 接口明细

### 5.1 健康检查

`GET /api/health`

```json
{ "ok": true, "data": { "service": "jiangbian-ferry-reservation", "status": "ok",
  "time": "2026-12-04T11:00:00.000Z", "node": "v24.19.0" } }
```

### 5.2 规则与车型目录

`GET /api/config` → `data` 包含 `ferry`（容量）、`ramp`（几何与限值）、`waterRules`、`visibilityRules`、`hazmatBufferSlots=1`、`drillWeek`、`directions`、`vehicleTypes[]`（含计价区间）。

### 5.3 天气/水文逐小时数据

`GET /api/weather?date=2026-10-05`

```json
{ "ok": true, "data": { "date": "2026-10-05", "hours": [
  { "date": "2026-10-05", "hour": 6, "water_m": 7.9, "visibility_m": 180 } ] } }
```

不传 `date` 默认 `2026-10-01`。

### 5.4 航次列表

`GET /api/sailings?date=2026-10-01&direction=NS&kind=regular`

所有参数均可选；返回 `{ sailings: SailingRow[] }`，按 `date, depart_min, seq` 排序。`kind` 可取 `regular|hazmat|extra|buffer`。

### 5.5 航次详情 + 装载方案（核心）

`GET /api/sailings/:id`

返回 `SailingDetail`：

```json
{
  "ok": true,
  "data": {
    "sailing": { "id": "EX-20261001-NS-1830", "date": "2026-10-01", "depart_min": 1110,
      "direction": "NS", "kind": "extra", "status": "planned",
      "capacity_length_m": 60, "capacity_weight_t": 120, "reason": "国庆首日……加开加班船疏运" },
    "directionName": "江北→江南",
    "departureTime": "18:30",
    "weather": { "waterM": 9.6, "visibilityM": 12600, "slopeLowDeg": 0.9, "slopeStdDeg": 1.6,
      "isNight": false, "stopCode": null, "stopReason": null, "operable": true },
    "plan": {
      "items": [
        { "id": "R20261001-0151", "plate": "豫C4PZZM", "vehicle_type": "heavy_truck",
          "length_m": 11.0, "gross_weight_t": 33.4, "ramp": "std", "seq": 2,
          "fare_amount": 220, "passenger_name": "赵建国", "status": "reassigned" } ],
      "totals": { "count": 8, "lengthM": 56.1, "weightT": 79.3 },
      "remaining": { "lengthM": 3.9, "weightT": 40.7 },
      "capacity": { "lengthM": 60, "weightT": 120 },
      "rejected": []
    }
  }
}
```

- `plan.items[].ramp`：`low` = 走低坡跳板那一头，`std` = 标准跳板；`seq` 为装船顺序。
- `plan.rejected[]`：`{ reservationId, plate, vehicleType, reason, reasonText }`，`reason` 机器码见附录 A。
- 航次不存在 → `404 SAILING_NOT_FOUND`。

### 5.6 码头临时加开加班航次

`POST /api/sailings/extra`

```json
// request
{ "date": "2026-10-01", "departTime": "18:30", "direction": "NS",
  "reason": "国庆首日江北方向车流积压，17:00 热门航次超载，申请加开", "operator": "码头值班长 周建国" }
// response 200
{ "ok": true, "data": { "sailing": { "id": "EX-20261001-NS-1830", "kind": "extra", "status": "scheduled", ... } } }
```

随后调用 `POST /api/operations/allocate-day` 与 `POST /api/operations/dispatch` 即可把溢出车辆排入加班船。

### 5.7 开设危化品专班（自动划定海事缓冲）

`POST /api/sailings/hazmat`

```json
{
  "date": "2026-10-03", "departTime": "14:00", "direction": "NS",
  "operator": "海事备案调度", "reason": "临时成品油运输计划",
  "tankers": [
    { "passengerName": "孙师傅", "phone": "13500003333", "plate": "皖C危6688",
      "material": "柴油（易燃液体）", "hazmatClass": "3", "un": "UN1202",
      "lengthM": 12.8, "grossWeightT": 33.5 }
  ]
}
```

响应 `data`：`{ sailing, buffers: SailingRow[2], tankers: ReservationRow[], moved: MoveRecord[], notifications: NotificationRow[] }`。
系统动作：建 `HZ-...` 专班并登记罐车（计价、发受理通知）→ 前后相邻普通班改 `buffer` → 缓冲班原有预约自动改配并通知。`tankers` 至少 1 辆，否则 `400 NO_TANKERS`；手机号/车牌格式同预约校验。

### 5.8 人工停航（大风等突发）

`POST /api/sailings/:id/suspend`

```json
{ "reason": "江面阵风达到 9 级，海事要求临时停航" }
```

响应 `data`：`{ sailing, dispatch: { moved, unassigned, notifications } }`。该航次立即标记 `suspended`（`stop_code=MANUAL`），全日重排并把受影响车自动改配、发送 `MANUAL_SUSPEND_REBOOK` 通知。

### 5.9 车主创建预约（手机端核心接口）

`POST /api/reservations`

按 `sailingId` 指定航次，或用 `date + departTime + direction` 定位：

```json
{
  "passengerName": "林晚晴",
  "phone": "13912345678",
  "plate": "苏E8K2M9",
  "vehicleType": "car",
  "grossWeightT": 1.5,
  "lengthM": 4.7,
  "lowChassis": true,
  "date": "2026-10-01", "departTime": "18:30", "direction": "NS"
}
```

危化车示例（只能落到 `kind=hazmat` 航次）：

```json
{ "phone": "13700001111", "plate": "浙B危0001", "vehicleType": "hazmat_tanker",
  "hazmatClass": "3", "hazmatUn": "UN1203", "hazmatMaterial": "汽油",
  "date": "2026-10-02", "departTime": "10:00", "direction": "NS" }
```

响应：

```json
{ "ok": true, "data": {
  "reservation": { "id": "R20261001-0157", "status": "booked", "fare_amount": 26, "plate": "苏E8K2M9", ... },
  "sailing": { "id": "EX-20261001-NS-1830", ... },
  "fare": { "amount": 26, "detail": { "base": 20, "tonnageFee": 6, "perTon": 4, "weightT": 1.5 } } } }
```

服务端立即：校验 → 计价 → 容量预检（按该航次当前有效预约聚合）→ 落库 → 写 `BOOKING_CONFIRMED` 通知 → 重建该航次装载计划。

错误一览：

| code | 状态 | 触发 |
|---|---|---|
| `BAD_PHONE` | 400 | 手机号不是 11 位 `1` 开头 |
| `BAD_PLATE` | 400 | 车牌少于 5 字符 |
| `BAD_VEHICLE_TYPE` | 400 | 车型 key 不在目录 |
| `BAD_REQUEST` | 400 | 既没给 `sailingId` 也没给齐日期/时刻/方向 |
| `BAD_TIME` | 400 | `HH:MM` 格式非法 |
| `SAILING_NOT_FOUND` | 404 | 航次不存在 |
| `SAILING_CANCELLED` / `SAILING_SUSPENDED` | 409 | 航次已取消/停航（停航时提示走顺延） |
| `BUFFER_CLOSED` | 409 | 预约海事缓冲空班 |
| `HAZMAT_WRONG_SAILING` | 400 | 危化车约到普通/加班班 |
| `NON_HAZMAT_ON_HAZMAT` | 400 | 普通车约到危化专班 |
| `CAPACITY_FULL` | 409 | 剩余车道/吨位不足；`details.suggestions` 给出同方向可约航次 |

> 不传 `lengthM/grossWeightT` 时取车型目录区间中值；`source` 默认 `app`（窗口代订可传 `window`，运营录入传 `operator`）。

### 5.10 预约查询

`GET /api/reservations?phone=13912345678&date=2026-10-01&status=reassigned&sailingId=EX-...`

所有参数可选；`sailingId` 按**实际排船航次**（`COALESCE(assigned_sailing_id, sailing_id)`）过滤。返回 `{ reservations: ReservationRow[] }`。

### 5.11 预约详情

`GET /api/reservations/:id` → `{ reservation, sailing }`（`sailing` 为实际排船航次）。不存在 → `404 RESERVATION_NOT_FOUND`。

### 5.12 取消预约

`POST /api/reservations/:id/cancel` → `{ reservation }`（状态置 `cancelled`、删除装载项、重建原航次计划）。

### 5.13 全日排船（码头作业）

`POST /api/operations/allocate-day`

```json
{ "date": "2026-10-01" }
```

对当日全部航次重算装载计划并落 `loading_item`、回写天气快照与状态。返回 `PlanDateReport`：

```json
{ "ok": true, "data": { "date": "2026-10-01", "sailings": [
  { "id": "F20261001-NS-1700", "departureTime": "17:00", "direction": "NS", "kind": "regular",
    "status": "planned", "placed": 6, "rejected": 9,
    "remainingLengthM": 11.2, "remainingWeightT": 0.3 } ],
  "moved": [], "unassigned": [], "notificationsSent": 0 } }
```

### 5.14 调度改配（溢出/管制车辆找船）

`POST /api/operations/dispatch`

```json
{ "date": "2026-10-01" }   // date 可省略，表示处理全部未上车预约
```

把所有无装载项的有效预约按 3.5-④ 规则改配，返回 `DispatchResult`：

```json
{ "moved": [ { "reservationId": "R20261001-0151", "plate": "豫C4PZZM", "vehicleType": "heavy_truck",
    "fromSailingId": "F20261001-NS-1700", "toSailingId": "EX-20261001-NS-1830",
    "toDate": "2026-10-01", "toDeparture": "18:30",
    "reason": "CAPACITY_FULL", "reasonText": "航次舱位（车道/吨位）已满", "notified": true } ],
  "unassigned": [ { "reservationId": "...", "plate": "...", "reason": "NO_CAPACITY", "reasonText": "..." } ],
  "notifications": [ NotificationRow ] }
```

### 5.15 天气响应（停航 + 自动顺延 + 通知，核心剧情接口）

`POST /api/operations/weather-response`

```json
{ "date": "2026-10-05" }
```

编排：评估当日每个航次在出发整点的水位/能见度/坡度 → 触发档位的航次置 `suspended` 并记事件 → `allocate-day` 重排 → `dispatch` 把全部受影响/被管制车辆改配到恢复后的最早航次 → 逐车写通知。返回 `WeatherResponseReport`：

```json
{ "date": "2026-10-05",
  "suspended": [ { "sailingId": "F20261005-NS-0800", "departureTime": "08:00", "direction": "NS",
    "stopCode": "ALL_VIS", "reason": "能见度 300m 低于全线停航标准 500m",
    "visibilityM": 300, "waterM": 8.1, "affected": 5 } ],
  "moved": [ ...MoveRecord ], "unassigned": [],
  "notifications": [ NotificationRow ], "notificationsSent": 24 }
```

通知模板 `template` 取值：`FOG_ALL_STOP_REBOOK`、`NIGHT_FOG_REBOOK`、`LOW_WATER_REBOOK`、`RAMP_SLOPE_REBOOK`、`HAZMAT_BUFFER_REBOOK`、`MANUAL_SUSPEND_REBOOK`、`CAPACITY_DISPATCH`、`BOOKING_CONFIRMED`、`HAZMAT_BOOKED`。

### 5.16 通知记录（车主触达）

`GET /api/notifications?phone=13912345678&limit=100` → `{ notifications: NotificationRow[] }`（按 id 倒序，最多 500）。演练中所有“短信”均落此表，内容为可直接发送的中文文案。

### 5.17 日报

`GET /api/reports/day?date=2026-10-01` → `DayReport`：

```json
{ "date": "2026-10-01", "sailingsTotal": 33,
  "sailingsByKind": { "regular": 32, "extra": 1 },
  "suspended": 0, "reservations": 157, "revenue": 11733,
  "loadedVehicles": 157, "rebooked": 18, "notifications": 100,
  "utilization": { "lengthPct": 50.7, "weightPct": 45.6 } }
```

`revenue` 为当日原始预约（不含取消）运费合计；`loadedVehicles` 为当日航次装载项数（含跨日顺延进入的车）。

### 5.18 周报表

`GET /api/reports/week?startDate=2026-10-01` → `{ startDate, days: DayReport[7] }`。

### 5.19 操作事件流

`GET /api/events?limit=100` → `{ events: OpEventRow[] }`（停航、改配、加班、危化缓冲、预约/取消等审计轨迹，倒序）。

---

## 6. 命令行 curl 走查（与演练同路径）

```bash
BASE=http://127.0.0.1:8787
curl -s $BASE/api/health
curl -s "$BASE/api/config" | head
# 车主预约 10-01 18:30 加班船（先由调度开加班航次）
curl -s -X POST $BASE/api/sailings/extra -H 'content-type: application/json' \
  -d '{"date":"2026-10-01","departTime":"18:30","direction":"NS","reason":"国庆高峰加班"}'
curl -s -X POST $BASE/api/reservations -H 'content-type: application/json' \
  -d '{"phone":"13912345678","plate":"苏E8K2M9","vehicleType":"car","grossWeightT":1.5,"lowChassis":true,"date":"2026-10-01","departTime":"18:30","direction":"NS"}'
# 排船 + 调度
curl -s -X POST $BASE/api/operations/allocate-day -H 'content-type: application/json' -d '{"date":"2026-10-01"}'
curl -s -X POST $BASE/api/operations/dispatch     -H 'content-type: application/json' -d '{"date":"2026-10-01"}'
# 看某航次装了哪些车、剩多少车道/吨位
curl -s $BASE/api/sailings/EX-20261001-NS-1830
# 大雾停航响应（演练周 10-05）
curl -s -X POST $BASE/api/operations/weather-response -H 'content-type: application/json' -d '{"date":"2026-10-05"}'
# 危化混普通班应被拒
curl -s -X POST $BASE/api/reservations -H 'content-type: application/json' \
  -d '{"phone":"13700001111","plate":"浙B危0001","vehicleType":"hazmat_tanker","date":"2026-10-02","departTime":"12:00","direction":"NS"}'
```

---

## 附录 A：拒载/改配原因码

| reason | 中文含义 | 典型后续 |
|---|---|---|
| `WEATHER_ALL_STOP` | 能见度 <500m 全线停航 | 顺延恢复航次 + 通知 |
| `WEATHER_NIGHT_STOP` | 夜航能见度 <1000m 停夜航 | 顺延次日白班 |
| `SLOPE_LIMIT` / `RAMP_STD_TOO_STEEP` | 标准跳板超 20° | 航次停航/改配 |
| `RAMP_LOW_TOO_STEEP` | 低坡跳板 >9°，低底盘/拖挂不能上 | 改配高水位航次 |
| `LOW_WATER_HEAVY_FORBIDDEN` | 水位 <6.5m，重载货车禁航 | 改配水位回升航次 |
| `CAPACITY_LENGTH` / `CAPACITY_WEIGHT` / `CAPACITY_FULL` | 车道长度/吨位不足 | 调度到有余量航次或加班船 |
| `HAZMAT_WRONG_SAILING` | 危化车混入普通班（预约接口直接 400） | 引导约危化专班 |
| `NON_HAZMAT_ON_HAZMAT` | 普通车误入危化班（400） | 引导普通班 |
| `BUFFER_EMPTY` / `BUFFER_CLOSED` | 危化海事缓冲空班 | 自动改配 |
| `SAILING_SUSPENDED` | 航次已停航（含人工大风停航） | 自动改配 + 通知 |
| `NO_CAPACITY` | 未来 6 天无满足条件的航次 | 进 `unassigned`，需人工处理（演练中为 0） |

## 附录 B：演练脚本剧情与终端输出

`npm run drill`（`src/drill.ts`）自包含、可重复（每次重建 `data/drill.db`，数据用固定种子 `20261001` 生成，结果稳定）：

1. **数据编造**：2026-10-01~07 逐小时水位/能见度 168 点（含 10-04 枯水、10-05 大雾、10-06 夜雾三个脚本事件）；每日两方向 06:00–21:00 每小时一班（32 班/天）；约 780 辆预约，车型覆盖小车/SUV/面包/客车/拖拉机/轻中重货/拖挂/危化罐车/摩托；10-01 17:00 NS 热门班额外注入 6 辆超载车；10-04 枯水窗口注入 10 辆管制敏感车。
2. **场景一**：10-01 全日排船 → 总览表暴露超载航次与逐车原因。
3. **场景二**：接口开 18:30 NS 加班船；模拟车主 App 补约 1 辆低底盘轿车；调度把 18 辆溢出车改配到加班船/后续航次并通知；随后**逐航次打印完整清单**（每辆车的坡道去向、车型、尺寸、吨位、运费、车主、预约号，以及已用/剩余车道长度与吨位）。
4. **场景三**：10-02 排船并打印（含 10:00 危化专班 2 辆罐车走低坡端、09:00/11:00 缓冲空班）；演示危化混普通班 `400`、缓冲班预约 `409` 被拦截；接口临时开 10-03 14:00 危化专班，系统自动划定缓冲并改配 7 辆原车。
5. **场景四**：10-04 天气响应，13 辆水位/坡度管制车辆改配到 16:00 后高水位航次，13 条通知全文打印。
6. **场景五**：10-05 大雾 8 航次停航，24 辆自动顺延到 10:00 后恢复航次，24 条通知全文打印。
7. **场景六**：10-06 夜雾 4 个夜航停航，6 辆车顺延至 10-07 早班（另 3 辆晚高峰容量车例行改配）。
8. **场景七**：10-07 返程高峰排船 + 调度 14 辆；打印全日清单。
9. **汇总**：周运营表（航次/种类/停航/预约/装车/改配/收入/利用率）、通知模板计数、最近事件流；写 `data/drill-report.json`。

终端每个航次块格式示例见 `docs/drill-sample-output.txt`（一次真实运行的完整日志）。

---

## 7. 生产化备注

- 当前为内网码头后台形态，未内置鉴权；上线前应在反向代理（Nginx）后加运营账号/角色（车主端与调度端分离）、HTTPS、操作审计。
- SQLite 适合本场景（单渡口、几十航次/天、千级预约）；`data/ferry.db` 建议每日备份（`sqlite3 ferry.db ".backup"`）。如需多实例可平滑换 Postgres（SQL 集中在 `src/db.ts` 与 `engine.ts` 的少量查询）。
- 天气数据当前由种子/`weather_hour` 表提供；对接真实水文/气象接口时，写入 `weather_hour` 后调用 `POST /api/operations/weather-response` 即可触发同一套停航-顺延流程。
- 通知当前落库为模拟短信/推送；接入短信网关时把 `engine.addNotification` 换成「落库 + 网关发送 + 回执更新 status」即可。
