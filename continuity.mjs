// 数据接续：以“内容见证”（原帧/摘要/删除）与“覆盖见证”（active/available）
// 判定每条订阅的每个看板窗能否补齐；生成补窗请求与投递记录。
// 已签发的原帧依据只增不改：同一短令牌不得被新依据改写。

import {
  contains,
  gridPoints,
  subscriptionWindow,
  parseShortToken,
  shortToken,
  frameId,
  gridsCompatible,
} from './domain.mjs';

export const BEAT_STATUS = Object.freeze({
  SIGNED: 'signed', // 已有签收令牌（已签原帧依据，不可改写）
  WITNESSED: 'witnessed', // 库内有原帧内容，可立即投递
  BACKFILLABLE: 'backfillable', // 有覆盖/缓存依据，可发补窗请求
  SUMMARY_ONLY: 'summary-only', // 只有低频摘要，原拍不可恢复
  DELETED_LOST: 'deleted-lost', // 删除范围内且无替代网格覆盖 → 找不回的原片窗
  ALT_COVERED: 'alt-covered', // 本网关删除/缺失，但另一网关网格覆盖
  EXPIRED: 'expired', // 超出网关缓存保留深度
  NO_WITNESS: 'no-witness', // 无任何见证，不能声称可补齐
  AWAITING_FEED: 'awaiting-feed', // 摘要订阅尚无任何摘要来报
  SUMMARY_COVERED: 'summary-covered', // 摘要订阅已有摘要覆盖
  FUTURE: 'future', // 尚未到处理水位
});

/**
 * 投递/签收台账。种子来自 fixtures/records.json 的 consumers：
 * acceptedThrough 为已接受水位，issued 为已签发的原帧短令牌（原样保留）。
 */
export class DeliveryLedger {
  constructor(seedConsumers = []) {
    /** @type {Map<string, {acceptedThrough:number|null, issued:string[], records:object[]}>} */
    this.consumers = new Map();
    for (const c of seedConsumers) {
      this.consumers.set(c.sub, {
        acceptedThrough: c.acceptedThrough ?? null,
        issued: [...(c.issued ?? [])],
        records: (c.issued ?? []).map((token) => ({ token, ...(parseShortToken(token) ?? {}), seeded: true })),
      });
    }
  }

  ensure(subId) {
    if (!this.consumers.has(subId)) {
      this.consumers.set(subId, { acceptedThrough: null, issued: [], records: [] });
    }
    return this.consumers.get(subId);
  }

  state(subId) {
    return this.consumers.get(subId) ?? { acceptedThrough: null, issued: [], records: [] };
  }

  isSigned(subId, token) {
    return this.state(subId).issued.includes(token);
  }

  /**
   * 为订阅签收一个原帧依据。
   * - 令牌已存在：幂等返回 duplicate，绝不改写；
   * - 同一 rev:at 已签但传入不同 frameId：抛 SignedBasisConflict（禁止改写）；
   * - 否则追加签发记录并推进 acceptedThrough（单调）。
   */
  acceptFrame(subId, frame, { deliveredAt = null } = {}) {
    const st = this.ensure(subId);
    const token = shortToken(frame.rev, frame.at);
    const id = frame.frameId ?? frameId(frame.device, frame.point, frame.rev, frame.at);
    const existing = st.records.find((r) => r.token === token);
    if (existing) {
      if (existing.frameId && existing.frameId !== id) {
        const err = new Error(`已签原帧依据 ${token} 不得改写：已有 ${existing.frameId}，新依据 ${id}`);
        err.code = 'SIGNED_BASIS_IMMUTABLE';
        throw err;
      }
      return { status: 'duplicate', subId, token, acceptedThrough: st.acceptedThrough };
    }
    st.issued.push(token);
    st.records.push({ token, rev: frame.rev, at: frame.at, frameId: id, seeded: false, deliveredAt });
    if (Number.isInteger(frame.at)) {
      st.acceptedThrough = st.acceptedThrough == null ? frame.at : Math.max(st.acceptedThrough, frame.at);
    }
    return { status: 'issued', subId, token, frameId: id, acceptedThrough: st.acceptedThrough };
  }

  /** 摘要级投递（不产生原帧令牌），只推进摘要水位（若给出 at）。 */
  acceptSummary(subId, span, { deliveredAt = null } = {}) {
    const st = this.ensure(subId);
    const rec = { kind: 'summary-delivery', span: [...span], deliveredAt };
    st.records.push(rec);
    return { status: 'summary-delivered', subId, span };
  }

  toJSON() {
    return Object.fromEntries([...this.consumers.entries()].map(([id, st]) => [
      id,
      { acceptedThrough: st.acceptedThrough, issued: [...st.issued] },
    ]));
  }
}

/** 在全部网关见证中，寻找能覆盖某拍点的替代（跨网关）原帧/覆盖。 */
function findAlternativeCoverage(sub, beat, placement, store, world, now) {
  const alts = [];
  for (const [device, gw] of Object.entries(world.gateways)) {
    if (device === placement.device) continue;
    if (!gw.points.includes(sub.point)) continue;
    const witnesses = store.capabilityWitnesses(device, sub.point);
    for (const w of witnesses) {
      if (!gridsCompatible(sub.period, sub.offset, w.period, w.offset)) continue;
      // 该拍必须落在替代源网格上（相容性已保证订阅网格是其子集）。
      const onGrid = gridPoints(w.period, w.offset, beat, beat + 1).includes(beat)
        || ((beat - w.offset) % w.period === 0);
      if (!onGrid) continue;
      const frame = store.framesAt(device, sub.point, beat)[0];
      const spanOk = !w.span || contains(w.span, beat);
      // 覆盖见证（active/available）或实际原帧内容即构成可补齐依据；
      // 缓存容量是否容得下新承诺由 planner 的 retain 预算核算负责。
      if (frame || spanOk) {
        alts.push({ device, source: w.source, rev: w.rev ?? null, hasFrame: !!frame, frameToken: frame?.frameId ?? null, span: w.span });
      }
    }
  }
  return alts;
}

/**
 * 依据订阅台账解析某拍是否已签收。
 * 已签发记录可能带 frameId（跨网关投递的原帧）；种子令牌只有 rev:at，
 * 则在证据库中按测点+rev+at 反查原帧。
 */
function resolveSignedBeat(ledger, subId, t, store, point) {
  if (!ledger) return null;
  const st = ledger.state(subId);
  for (const rec of st.records) {
    if (!Number.isInteger(rec.at) || rec.at !== t) continue;
    if (rec.frameId) {
      const frame = [...store.frames.values()].find((f) => f.frameId === rec.frameId);
      return {
        status: 'signed',
        token: rec.token,
        frameId: rec.frameId,
        device: frame?.device ?? null,
        rev: rec.rev ?? null,
        seeded: !!rec.seeded,
      };
    }
    const parsed = parseShortToken(rec.token);
    if (parsed && parsed.at === t) {
      const frame = [...store.frames.values()].find(
        (f) => f.point === point && f.rev === parsed.rev && f.at === parsed.at,
      );
      return {
        status: 'signed',
        token: rec.token,
        frameId: frame?.frameId ?? null,
        device: frame?.device ?? null,
        rev: parsed.rev,
        seeded: true,
      };
    }
  }
  return null;
}

/** 查找其他兼容网关在该拍持有的原帧内容（跨网关内容救援）。 */
function findCrossFrames(sub, beat, placement, store) {
  const out = [];
  for (const f of store.frames.values()) {
    if (f.point !== sub.point || f.at !== beat) continue;
    if (placement.device && f.device === placement.device) continue;
    const witnesses = store.capabilityWitnesses(f.device, sub.point);
    const compatible = witnesses.some(
      (w) => gridsCompatible(sub.period, sub.offset, w.period, w.offset)
        && ((beat - w.offset) % w.period === 0),
    );
    // 没有网格见证时，只要该帧存在且订阅网格在该刻命中也可作为内容救援。
    const onSubGrid = ((beat - sub.offset) % sub.period) === 0;
    if (compatible || onSubGrid) out.push(f);
  }
  return out.sort((a, b) => a.rev - b.rev || a.seq - b.seq);
}

/**
 * 计算单条订阅的逐拍接续状态。
 * @param {object} args
 * @param {object} args.sub 规范化订阅
 * @param {object} args.placement planner 中该订阅的 placement
 * @param {EvidenceStore} args.store
 * @param {object} args.world planner world
 * @param {DeliveryLedger} args.ledger
 * @param {number|null} args.now 处理水位（数据刻度）；null 表示不做未来/过期判定
 */
export function analyzeSubscription({ sub, placement, store, world, ledger, now = null }) {
  const window = subscriptionWindow(sub);
  const beats = gridPoints(sub.period, sub.offset, window[0], window[1]);
  const device = placement.device;
  const resultBeats = [];
  const unrecoverable = [];
  const backfillRequests = [];
  const readyDeliveries = [];
  const counts = {};
  const bump = (status) => { counts[status] = (counts[status] ?? 0) + 1; };

  for (const t of beats) {
    const beatInfo = { t, window: [t, t + sub.period], status: null, evidence: null, reasons: [] };

    if (now != null && t > now) {
      beatInfo.status = BEAT_STATUS.FUTURE;
      beatInfo.reasons.push(`拍点 ${t} 晚于处理水位 ${now}`);
      resultBeats.push(beatInfo);
      bump(beatInfo.status);
      continue;
    }

    if (!sub.raw) {
      const pointSummaries = store.aggregates.filter((a) => a.point === sub.point && contains(a.span, t));
      if (pointSummaries.length > 0) {
        beatInfo.status = BEAT_STATUS.SUMMARY_COVERED;
        beatInfo.evidence = pointSummaries.map((a) => ({ kind: 'aggregate', device: a.device, rev: a.rev, span: a.span }));
      } else {
        beatInfo.status = BEAT_STATUS.AWAITING_FEED;
        beatInfo.reasons.push('摘要订阅暂无覆盖该拍的 aggregate 来报');
      }
      resultBeats.push(beatInfo);
      bump(beatInfo.status);
      continue;
    }

    // 1) 已签收令牌优先。签收依据跟着订阅台账走，不随当前放置网关改变，
    //    这样重规划把订阅挪到另一网关时，已签原帧依据依然成立、不可改写。
    const signed = resolveSignedBeat(ledger, sub.id, t, store, sub.point);
    if (signed) {
      beatInfo.status = BEAT_STATUS.SIGNED;
      beatInfo.evidence = signed;
      beatInfo.reasons.push('该拍原帧已签发到看板，依据不可改写');
      resultBeats.push(beatInfo);
      bump(beatInfo.status);
      continue;
    }

    const framesHere = device ? store.framesAt(device, sub.point, t) : [];

    // 2) 放置网关库内已有原帧内容 → 可立即投递。
    if (framesHere.length > 0) {
      const f = framesHere[0];
      beatInfo.status = BEAT_STATUS.WITNESSED;
      beatInfo.evidence = { frameId: f.frameId, token: shortToken(f.rev, f.at), rev: f.rev, device: f.device };
      readyDeliveries.push({ subId: sub.id, frame: f, token: shortToken(f.rev, f.at) });
      resultBeats.push(beatInfo);
      bump(beatInfo.status);
      continue;
    }

    // 其他兼容网关是否持有该拍原帧内容（跨网关内容救援）。
    const crossFrames = findCrossFrames(sub, t, placement, store);

    // 3) 删除范围判定。
    const tombstones = device ? store.deletionCovering(device, sub.point, t) : [];
    if (tombstones.length > 0) {
      const alts = findAlternativeCoverage(sub, t, placement, store, world, now);
      if (alts.length > 0) {
        beatInfo.status = BEAT_STATUS.ALT_COVERED;
        beatInfo.evidence = { tombstones: tombstones.map((d) => ({ rev: d.rev, span: d.span })), alternatives: alts };
        beatInfo.reasons.push(`本网关删除范围 ${tombstones.map((d) => `[${d.span[0]},${d.span[1]})`).join(',')} 覆盖该拍；可借替代网关补齐`);
        const altFrame = crossFrames[0];
        if (altFrame) {
          beatInfo.evidence.deliverableFrame = altFrame.frameId;
          readyDeliveries.push({ subId: sub.id, frame: altFrame, token: shortToken(altFrame.rev, altFrame.at) });
        } else {
          backfillRequests.push({
            subId: sub.id, level: 'raw', device: alts[0].device, point: sub.point,
            beats: [t], span: [t, t + sub.period], via: 'alternative-coverage', alternatives: alts,
          });
        }
      } else {
        beatInfo.status = BEAT_STATUS.DELETED_LOST;
        beatInfo.evidence = { tombstones: tombstones.map((d) => ({ rev: d.rev, span: d.span })) };
        beatInfo.reasons.push('原片在删除范围内，且其他网关无同网格覆盖，永久找不回');
        unrecoverable.push({
          subId: sub.id, window: [t, t + sub.period], beat: t,
          reason: `${device} 删除范围 [${tombstones[0].span[0]},${tombstones[0].span[1]}) 覆盖 t=${t}；其他网关网格不相容或无覆盖`,
          tombstones,
        });
      }
      resultBeats.push(beatInfo);
      bump(beatInfo.status);
      continue;
    }

    // 4) 覆盖/缓存依据 → 可发原片补窗请求（优先于粗摘要：摘要不能冒充原帧）。
    const witnesses = device ? store.capabilityWitnesses(device, sub.point) : [];
    const gridWitness = witnesses.find((w) => gridsCompatible(sub.period, sub.offset, w.period, w.offset));
    const spanOk = !gridWitness?.span || contains(gridWitness.span, t);
    const summaryFallback = store.aggregates
      .filter((a) => a.point === sub.point && contains(a.span, t))
      .map((a) => ({ kind: 'aggregate', device: a.device, rev: a.rev, span: a.span }));

    if (gridWitness && spanOk) {
      beatInfo.status = BEAT_STATUS.BACKFILLABLE;
      beatInfo.evidence = {
        witness: { source: gridWitness.source, period: gridWitness.period, offset: gridWitness.offset, span: gridWitness.span, rev: gridWitness.rev },
        summaryFallback: summaryFallback.length ? summaryFallback : undefined,
        crossContent: crossFrames.map((f) => ({ frameId: f.frameId, device: f.device, token: shortToken(f.rev, f.at) })),
      };
      beatInfo.reasons.push(`覆盖见证 ${gridWitness.source} p${gridWitness.period}o${gridWitness.offset}${gridWitness.span ? ` 跨度[${gridWitness.span[0]},${gridWitness.span[1]})` : '（运行中实配源）'}`);
      if (summaryFallback.length) beatInfo.reasons.push('另有低频摘要可作降级交付，但不能还原该拍原帧');
      if (crossFrames.length > 0) {
        const cf = crossFrames[0];
        beatInfo.reasons.push(`另一网关 ${cf.device} 已持有该拍原帧，可直接跨网关补送`);
        readyDeliveries.push({ subId: sub.id, frame: cf, token: shortToken(cf.rev, cf.at) });
      } else {
        backfillRequests.push({
          subId: sub.id, level: 'raw', device, point: sub.point,
          beats: [t], span: [t, t + sub.period], via: gridWitness.source,
        });
      }
      resultBeats.push(beatInfo);
      bump(beatInfo.status);
      continue;
    }

    // 5) 无原片覆盖，但有摘要 → 只能按摘要窗接续。
    if (summaryFallback.length > 0) {
      beatInfo.status = BEAT_STATUS.SUMMARY_ONLY;
      beatInfo.evidence = summaryFallback;
      beatInfo.reasons.push('仅有低频摘要，不能据此还原逐拍原帧；可降级为摘要窗交付');
      resultBeats.push(beatInfo);
      bump(beatInfo.status);
      continue;
    }

    // 6) 无见证。
    beatInfo.status = BEAT_STATUS.NO_WITNESS;
    beatInfo.reasons.push('无原帧、摘要或覆盖见证，不能承诺补齐');
    resultBeats.push(beatInfo);
    bump(beatInfo.status);
  }

  // 把同设备同 level 的零散补窗请求合并为连续窗。
  const mergedRequests = mergeRequests(backfillRequests);
  return {
    subId: sub.id,
    point: sub.point,
    window,
    beats: resultBeats,
    counts,
    unrecoverable,
    backfillRequests: mergedRequests,
    readyDeliveries,
  };
}

function mergeRequests(requests) {
  const byKey = new Map();
  for (const r of requests) {
    const key = `${r.subId}|${r.level}|${r.device}|${r.point}|${r.via ?? ''}`;
    if (!byKey.has(key)) {
      byKey.set(key, { ...r, beats: [...r.beats], end: r.span?.[1] ?? r.beats[0] + 2 });
    }
    const m = byKey.get(key);
    for (const b of r.beats) if (!m.beats.includes(b)) m.beats.push(b);
    m.beats.sort((a, b) => a - b);
    m.end = Math.max(m.end, r.span?.[1] ?? m.beats[0] + 2);
  }
  return [...byKey.values()].map((m) => {
    const { end, ...rest } = m;
    return { ...rest, span: [m.beats[0], end] };
  });
}

/** 对整组订阅做接续分析。 */
export function analyzeContinuity({ subs, plan, store, world, ledger, now = null }) {
  const placementsById = new Map(plan.placements.map((p) => [p.subId, p]));
  const perSub = subs.map((sub) => {
    const placement = placementsById.get(sub.id) ?? { device: null, groupId: null };
    return analyzeSubscription({ sub, placement, store, world, ledger, now });
  });
  const allUnrecoverable = perSub.flatMap((r) => r.unrecoverable);
  const allRequests = perSub.flatMap((r) => r.backfillRequests);
  const allReady = perSub.flatMap((r) => r.readyDeliveries);
  return { now, perSub, unrecoverable: allUnrecoverable, backfillRequests: allRequests, readyDeliveries: allReady };
}

/**
 * 投递所有“库内已有原帧但该订阅尚未签收”的拍点（补窗送达）。
 * 按拍点升序签收；台账保证幂等与不可改写。
 */
export function deliverReady(analysis, ledger, { deliveredAt = null } = {}) {
  const receipts = [];
  const seen = new Set();
  const ready = [...analysis.readyDeliveries].sort((a, b) => a.frame.at - b.frame.at || a.subId.localeCompare(b.subId));
  for (const item of ready) {
    const key = `${item.subId}|${item.token}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const receipt = ledger.acceptFrame(item.subId, item.frame, { deliveredAt });
    receipts.push(receipt);
  }
  return receipts;
}
