// 领域模型与时间网格运算。
//
// 约定（见 README「领域约定」）：
// - 时间为整数刻度，所有区间一律半开 [start, end)。
// - period 为每点间隔；offset 为窗口相位（时间原点）。
// - 订阅要求的网格瞬间为 t = offset + k * period (k ∈ Z)。
// - 需要原片的订阅，其承诺保留窗为 [offset, offset + horizon)，
//   horizon 即“需要原始数据的保留时长”。
// - 精度方向不可逆：细网格源可以降采样服务粗网格订阅；
//   低频汇总（aggregate）不含原帧，不能逆推出任何一拍。

export const LEVEL = Object.freeze({
  RAW: 'raw', // 原帧证据：某个精确时刻的原始帧
  SUMMARY: 'summary', // 摘要证据：一段区间上的低频统计
  CONFIG: 'config', // 设备实配反馈（active）
  COVERAGE: 'coverage', // 覆盖见证（available / 覆盖声明）
  ACK: 'ack', // configure-ack：配置应答，不是支持代次
  TOMBSTONE: 'tombstone', // 删除范围
});

export const EVIDENCE_STRENGTH = Object.freeze({
  active: 3, // kind === 'active' 的真实配置反馈
  coverage: 2, // records.available 之类的覆盖见证
  inventory: 1, // gateway.points / slots 清单中的在册源
  proposed: 0, // 值班员提出、尚待 active 确认的能力变更
});

export function isPositiveInteger(n) {
  return Number.isInteger(n) && n > 0;
}

export function isInteger(n) {
  return Number.isInteger(n);
}

/** 半开区间是否包含时刻 t。 */
export function contains(span, t) {
  return Array.isArray(span) && span.length === 2 && span[0] <= t && t < span[1];
}

export function spanLength(span) {
  return span[1] - span[0];
}

/** 两个半开区间是否有交（端点相接不算）。 */
export function spansOverlap(a, b) {
  return a[0] < b[1] && b[0] < a[1];
}

export function intersectSpan(a, b) {
  const s = Math.max(a[0], b[0]);
  const e = Math.min(a[1], b[1]);
  return s < e ? [s, e] : null;
}

/**
 * 枚举网格在半开窗口 [start, end) 内的所有瞬间。
 * 全部输入为整数；用 ceil 除法保证负 offset 也正确。
 */
export function gridPoints(period, offset, start, end) {
  if (!isPositiveInteger(period)) throw new Error(`period 必须是正整数: ${period}`);
  if (!isInteger(offset) || !isInteger(start) || !isInteger(end)) {
    throw new Error('offset/start/end 必须是整数刻度');
  }
  if (start > end) throw new Error(`窗口起点大于终点: [${start},${end})`);
  const k0 = Math.ceil((start - offset) / period);
  const kMaxExclusive = Math.ceil((end - offset) / period);
  const points = [];
  for (let k = k0; k < kMaxExclusive; k += 1) {
    points.push(offset + k * period);
  }
  return points;
}

/** 订阅承诺的原片保留窗（相位对齐）。 */
export function subscriptionWindow(sub) {
  return [sub.offset, sub.offset + sub.horizon];
}

/** 订阅网格在其保留窗内的全部拍点。 */
export function subscriptionBeats(sub) {
  const [s, e] = subscriptionWindow(sub);
  return gridPoints(sub.period, sub.offset, s, e);
}

function mod(a, m) {
  return ((a % m) + m) % m;
}

/**
 * 网格相容性：订阅要求的网格是否是源网格的子集。
 * 即源精度不低于订阅（源 period 整除订阅 period）且相位对齐。
 * 这正是“高精度源可以降采样”的数学条件。
 */
export function gridsCompatible(reqPeriod, reqOffset, srcPeriod, srcOffset) {
  if (!isPositiveInteger(reqPeriod) || !isPositiveInteger(srcPeriod)) return false;
  if (reqPeriod % srcPeriod !== 0) return false;
  return mod(reqOffset - srcOffset, srcPeriod) === 0;
}

/** 两个同周期网格是否为同一网格（相位相差 period 的整数倍即同一集合）。 */
export function sameGrid(p1, o1, p2, o2) {
  if (p1 !== p2) return false;
  return mod(o1 - o2, p1) === 0;
}

/**
 * 求能同时覆盖若干网格的最粗公共细网格（period 最小的可行公共源）。
 * 用于“把多条不同相位订阅合并到一份高精度采集”的变更建议。
 * 返回 null 表示在给定搜索范围内找不到（理论上 period=1 总可行）。
 */
export function commonFinerGrid(grids, maxPeriod = 12) {
  const list = grids.filter((g) => isPositiveInteger(g.period));
  if (list.length === 0) return null;
  for (let ps = 1; ps <= maxPeriod; ps += 1) {
    const first = list[0];
    if (first.period % ps !== 0) continue;
    const os = mod(first.offset, ps);
    if (list.every((g) => g.period % ps === 0 && mod(g.offset - os, ps) === 0)) {
      return { period: ps, offset: os };
    }
  }
  // period=1 对任意整数相位都相容，兜底返回。
  return { period: 1, offset: 0 };
}

// ---- 证据令牌 -------------------------------------------------------------

export function frameId(device, point, rev, at) {
  return `frame:${device}:${point}:rev${rev}:at${at}`;
}

/** 与 fixtures/records.json consumers.issued 同款的短令牌 rev<rev>:<at>。 */
export function shortToken(rev, at) {
  return `rev${rev}:${at}`;
}

export function parseShortToken(token) {
  const m = /^rev(\d+):(-?\d+)$/.exec(String(token));
  if (!m) return null;
  return { rev: Number(m[1]), at: Number(m[2]) };
}

export function validateSubscription(sub, index = 0) {
  const where = `subs[${index}]${sub?.id ? `(${sub.id})` : ''}`;
  if (!sub || typeof sub !== 'object') throw new Error(`${where} 不是对象`);
  if (typeof sub.id !== 'string' || !sub.id.trim()) throw new Error(`${where} 缺少 id`);
  if (typeof sub.point !== 'string' || !sub.point.trim()) throw new Error(`订阅 ${sub.id} 缺少 point`);
  if (!isPositiveInteger(sub.period)) throw new Error(`订阅 ${sub.id} 的 period 必须是正整数`);
  if (!isInteger(sub.offset)) throw new Error(`订阅 ${sub.id} 的 offset 必须是整数`);
  if (!isPositiveInteger(sub.horizon)) throw new Error(`订阅 ${sub.id} 的 horizon 必须是正整数`);
  if (typeof sub.raw !== 'boolean') throw new Error(`订阅 ${sub.id} 的 raw 必须是布尔值`);
  if (sub.delay !== undefined && sub.delay !== null && !isPositiveInteger(sub.delay)) {
    throw new Error(`订阅 ${sub.id} 的 delay（允许延时）必须是正整数或省略`);
  }
  return true;
}

/** 把任意变更里的订阅补全为规范形态。 */
export function normalizeSubscription(sub) {
  validateSubscription(sub);
  return {
    id: sub.id,
    point: sub.point,
    period: sub.period,
    offset: sub.offset,
    horizon: sub.horizon,
    raw: sub.raw,
    ...(sub.delay != null ? { delay: sub.delay } : {}),
    ...(sub.note ? { note: sub.note } : {}),
  };
}

export function clampHorizonForBudget(desired, usedOther, budget) {
  // 在同一缓存池内，给本条承诺最多能分到多少保留时长。
  return Math.max(0, Math.min(desired, budget - usedOther));
}
