// 订阅分配规划：决定哪些订阅共用一份采集、哪些必须分开，
// 在网关 slots（可设置源）与 retain（原片缓存量）约束下放置，
// 并为冲突生成台席可执行的处置选项（降级 / 借覆盖 / 能力升级 / 拒绝）。

import {
  gridsCompatible,
  commonFinerGrid,
  sameGrid,
  subscriptionWindow,
  validateSubscription,
  EVIDENCE_STRENGTH,
} from './domain.mjs';

/**
 * 由业务资料 + 证据库构造规划世界。
 * world = {
 *   gateways: { [id]: { slots, retain, points: string[] } },
 *   groups: [ { groupId, device, point, period|null, offset|null,
 *               status: 'active'|'coverage'|'inventory'|'proposed', rev, span } ]
 * }
 * 每个 group 是一个已占用槽位的采集源作业；grid 为 null 表示在册但能力未见证。
 */
export function buildWorld(records, store, capabilityOverrides = []) {
  const gateways = {};
  for (const [id, gw] of Object.entries(records.gateway ?? {})) {
    gateways[id] = { slots: gw.slots, retain: gw.retain, points: [...(gw.points ?? [])] };
  }
  const groups = [];
  const overridden = new Set();
  for (const ov of capabilityOverrides) {
    overridden.add(`${ov.device}|${ov.point}`);
    groups.push({
      groupId: ov.groupId ?? `${ov.device}/${ov.point}#${ov.gridTag ?? 'override'}`,
      device: ov.device,
      point: ov.point,
      period: ov.period ?? null,
      offset: ov.offset ?? null,
      status: ov.status ?? 'proposed',
      rev: ov.rev ?? null,
      span: ov.span ?? null,
    });
  }
  for (const [device, gw] of Object.entries(gateways)) {
    for (const point of gw.points ?? []) {
      if (overridden.has(`${device}|${point}`)) continue; // 变更覆盖以显式组为准
      const witnesses = store ? store.capabilityWitnesses(device, point) : [];
      witnesses.sort((a, b) => EVIDENCE_STRENGTH[b.source] - EVIDENCE_STRENGTH[a.source]);
      const best = witnesses[0];
      if (best) {
        groups.push({
          groupId: `${device}/${point}`,
          device,
          point,
          period: best.period,
          offset: best.offset,
          status: best.source,
          rev: best.rev ?? null,
          span: best.span ?? null,
        });
      } else {
        groups.push({
          groupId: `${device}/${point}`,
          device,
          point,
          period: null,
          offset: null,
          status: 'inventory',
          rev: null,
          span: null,
        });
      }
    }
  }
  return { gateways, groups };
}

function subPriority(sub) {
  // 原片订阅优先占位；承诺窗口越长越先；最后按 id 保证确定性。
  return [sub.raw ? 0 : 1, -sub.horizon, sub.id];
}

function comparePriority(a, b) {
  const pa = subPriority(a);
  const pb = subPriority(b);
  for (let i = 0; i < pa.length; i += 1) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}

function cloneSubs(subs) {
  return subs.map((s) => ({ ...s }));
}

/**
 * 主规划入口。
 * 返回 { ok, placements, gateways, groups, issues, advisories }。
 * ok 仅表示没有阻断性冲突（warning 仍可能存在）。
 */
export function planSubscriptions(world, rawSubs, options = {}) {
  const computeAdvisories = options.advisories !== false;
  const subs = cloneSubs(rawSubs);
  subs.forEach((s, i) => validateSubscription(s, i));

  const gateways = Object.fromEntries(
    Object.entries(world.gateways).map(([id, gw]) => [id, { ...gw, points: [...(gw.points ?? [])] }]),
  );
  // 规划期内的源组副本：允许 inventory 组被首个订阅“设定”网格。
  const groups = world.groups.map((g) => ({ ...g, rawSubs: [], summarySubs: [], commit: 0, plannedGrid: false }));
  const slotUsed = {};
  for (const g of groups) slotUsed[g.device] = (slotUsed[g.device] ?? 0) + 1;
  const cacheUsed = {};
  for (const g of groups) cacheUsed[g.device] = cacheUsed[g.device] ?? 0;

  const placements = [];
  const issues = [];
  /** 缓存越界的“触发订阅”事件：把越界归因到真正抬高承诺的那条观测。 */
  const overflowEvents = [];

  const ordered = [...subs].sort(comparePriority);
  for (const sub of ordered) {
    const decision = placeOne(sub, gateways, groups, slotUsed, cacheUsed);
    placements.push(decision.placement);
    for (const issue of decision.issues) issues.push(issue);
    if (decision.changedGroup) {
      const g = decision.changedGroup;
      if (sub.raw) {
        g.rawSubs.push(sub.id);
        const usedBefore = cacheUsed[g.device] ?? 0;
        const before = g.commit;
        g.commit = Math.max(g.commit, sub.horizon);
        cacheUsed[g.device] = usedBefore + (g.commit - before);
        if (usedBefore <= gateways[g.device].retain && cacheUsed[g.device] > gateways[g.device].retain) {
          overflowEvents.push({
            device: g.device, subId: sub.id, groupId: g.groupId,
            before: usedBefore, after: cacheUsed[g.device], limit: gateways[g.device].retain,
          });
        }
      } else {
        g.summarySubs.push(sub.id);
      }
    }
  }

  // 汇总网关用量与全局缓存越界（每个越界网关一条 issue，带触发订阅）。
  const gatewayUsage = {};
  for (const [id, gw] of Object.entries(gateways)) {
    const deviceGroups = groups.filter((g) => g.device === id);
    const used = cacheUsed[id] ?? 0;
    gatewayUsage[id] = {
      slotsTotal: gw.slots,
      slotsUsed: slotUsed[id] ?? 0,
      slotsFree: gw.slots - (slotUsed[id] ?? 0),
      cacheTotal: gw.retain,
      cacheUsed: used,
      cacheHeadroom: gw.retain - used,
      groups: deviceGroups.map((g) => ({
        groupId: g.groupId,
        point: g.point,
        period: g.period,
        offset: g.offset,
        status: g.status,
        rev: g.rev ?? null,
        plannedGrid: g.plannedGrid,
        rawSubs: [...g.rawSubs],
        summarySubs: [...g.summarySubs],
        rawCommit: g.commit,
        shared: g.rawSubs.length + g.summarySubs.length > 1,
      })),
    };
    const drivers = overflowEvents.filter((e) => e.device === id).map((e) => e.subId);
    if (used > gw.retain) {
      issues.push({
        code: 'cache-overflow',
        severity: 'blocker',
        device: id,
        subId: drivers[drivers.length - 1] ?? null,
        drivers,
        overflowEvents: overflowEvents.filter((e) => e.device === id),
        message: `网关 ${id} 原片保留承诺合计 ${used} 超过缓存量 ${gw.retain}，新观测会挤掉已承诺的原片保留期`,
        facts: { cacheUsed: used, cacheTotal: gw.retain, excess: used - gw.retain },
      });
    }
    if ((slotUsed[id] ?? 0) > gw.slots) {
      issues.push({
        code: 'slot-exhausted',
        severity: 'blocker',
        device: id,
        message: `网关 ${id} 可设置源 ${slotUsed[id]} 个超过槽位 ${gw.slots}`,
        facts: { slotsUsed: slotUsed[id], slotsTotal: gw.slots },
      });
    }
  }

  // 未确认能力提醒。
  for (const p of placements) {
    if (p.capabilityStatus === 'proposed') {
      issues.push({
        code: 'capability-unconfirmed',
        severity: 'warning',
        subId: p.subId,
        device: p.device,
        message: `订阅 ${p.subId} 依赖 ${p.device}/${p.point} 的拟议网格 p${p.period}o${p.offset}；configure-ack 不算数，需设备 active 实配反馈确认`,
      });
    }
  }

  // 每个放置的共享信息回填。
  for (const p of placements) {
    const g = groups.find((x) => x.groupId === p.groupId);
    if (g) {
      p.groupSubs = [...g.rawSubs, ...g.summarySubs];
      p.shared = p.groupSubs.length > 1;
      p.groupRawCommit = g.commit;
    }
  }

  const ok = !issues.some((i) => i.severity === 'blocker');
  const plan = {
    ok,
    placements: placements.sort((a, b) => subs.findIndex((s) => s.id === a.subId) - subs.findIndex((s) => s.id === b.subId)),
    gateways: gatewayUsage,
    issues,
    advisories: [],
  };
  if (computeAdvisories) plan.advisories = buildAdvisories(plan, world, subs, gateways, groups);
  return plan;
}

/** 为单个订阅枚举候选并选出当前最优放置。 */
function placeOne(sub, gateways, groups, slotUsed, cacheUsed) {
  const candidates = [];
  const myWindow = subscriptionWindow(sub);

  for (const g of groups) {
    if (g.point !== sub.point) continue;
    const gw = gateways[g.device];
    if (!gw) continue;

    // inventory 组网格未知：首个订阅可把该源设定为订阅网格（规划期动作）。
    const gridKnown = Number.isInteger(g.period) && Number.isInteger(g.offset);
    let compatible = false;
    let gridNote = null;
    if (!gridKnown) {
      compatible = true; // 可配置成订阅所需网格
      gridNote = '在册源能力未见证，规划按订阅网格设定，需 active 确认';
    } else {
      compatible = gridsCompatible(sub.period, sub.offset, g.period, g.offset);
      if (!compatible) continue;
    }

    const newCommit = sub.raw ? Math.max(g.commit, sub.horizon) : g.commit;
    const cacheAfter = cacheUsed[g.device] - g.commit + newCommit;
    const cacheFeasible = cacheAfter <= gw.retain;
    const slotCost = 0;
    const strength = gridKnown ? EVIDENCE_STRENGTH[g.status] ?? 0 : EVIDENCE_STRENGTH.inventory;

    candidates.push({
      kind: gridKnown ? 'existing-group' : 'inventory-group',
      group: g,
      device: g.device,
      grid: gridKnown ? { period: g.period, offset: g.offset } : { period: sub.period, offset: sub.offset },
      slotCost,
      cacheAfter,
      cacheFeasible,
      slotFeasible: true,
      score: scoreCandidate({ sub, g, strength, cacheAfter, gw, alreadyShared: g.rawSubs.length + g.summarySubs.length > 0 }),
      gridNote,
    });
  }

  // 新建源组：网关测点清单包含该点且有空闲槽。
  for (const [device, gw] of Object.entries(gateways)) {
    if (!gw.points.includes(sub.point)) continue;
    const usedSlots = slotUsed[device] ?? 0;
    if (usedSlots >= gw.slots) continue;
    const newCommit = sub.raw ? sub.horizon : 0;
    const cacheAfter = (cacheUsed[device] ?? 0) + newCommit;
    const cacheFeasible = cacheAfter <= gw.retain;
    candidates.push({
      kind: 'new-source',
      group: null,
      device,
      grid: { period: sub.period, offset: sub.offset },
      slotCost: 1,
      cacheAfter,
      cacheFeasible,
      slotFeasible: true,
      score: scoreCandidate({ sub, g: { status: 'new' }, strength: 0, cacheAfter, gw, alreadyShared: false }),
    });
  }

  if (candidates.length === 0) {
    const wired = Object.entries(gateways).filter(([, gw]) => gw.points.includes(sub.point)).map(([id]) => id);
    const placement = {
      subId: sub.id,
      point: sub.point,
      requested: { period: sub.period, offset: sub.offset, horizon: sub.horizon, raw: sub.raw, window: myWindow },
      feasible: false,
      device: null,
      groupId: null,
      kind: 'none',
      shared: false,
      reasons: [
        wired.length === 0
          ? `没有任何网关接入测点 ${sub.point}`
          : `测点 ${sub.point} 所在网关 ${wired.join(',')} 槽位已满且无相容网格源`,
      ],
    };
    return {
      placement,
      issues: [{
        code: 'no-capable-gateway',
        severity: 'blocker',
        subId: sub.id,
        message: `订阅 ${sub.id}（${sub.point} p${sub.period}o${sub.offset}${sub.raw ? ' 原片' : ' 摘要'}）当前无可放置采集`,
        facts: { wiredGateways: wired },
      }],
      changedGroup: null,
    };
  }

  const feasibleCandidates = candidates.filter((c) => c.cacheFeasible);
  const pool = feasibleCandidates.length > 0 ? feasibleCandidates : candidates;
  pool.sort((a, b) => b.score - a.score);
  const best = pool[0];

  const g = best.group;
  const violations = [];
  if (!best.cacheFeasible) {
    violations.push({ type: 'cache-overflow', detail: `放置后缓存占用 ${best.cacheAfter} > ${gateways[best.device].retain}` });
  }
  const feasible = best.cacheFeasible;

  // 若选中的是 inventory 组且网格未知，规划期把它设定为订阅网格。
  let changedGroup = g;
  if (g && !Number.isInteger(g.period)) {
    g.period = sub.period;
    g.offset = sub.offset;
    g.plannedGrid = true;
  }

  const placement = {
    subId: sub.id,
    point: sub.point,
    requested: { period: sub.period, offset: sub.offset, horizon: sub.horizon, raw: sub.raw, window: myWindow },
    feasible,
    device: best.device,
    groupId: g ? g.groupId : `NEW:${best.device}/${sub.point}#${sub.id}`,
    kind: best.kind === 'new-source' ? 'new-source' : best.kind === 'inventory-group' ? 'attach-inventory' : 'share-existing',
    capabilityStatus: g ? g.status : 'new',
    capabilityRev: g?.rev ?? null,
    grid: best.grid,
    crossGatewayBorrow: false, // 由报告层结合覆盖冗余标注
    violations,
    reasons: [],
  };
  if (best.gridNote) placement.reasons.push(best.gridNote);
  if (best.kind === 'new-source') {
    slotUsed[best.device] = (slotUsed[best.device] ?? 0) + 1;
    // 新建组加入 groups，便于后续订阅共享。
    const ng = {
      groupId: placement.groupId,
      device: best.device,
      point: sub.point,
      period: sub.period,
      offset: sub.offset,
      status: 'planned-new',
      rev: null,
      span: null,
      rawSubs: [],
      summarySubs: [],
      commit: 0,
      plannedGrid: true,
    };
    groups.push(ng);
    changedGroup = ng;
  }

  // 缓存越界由主流程汇总为网关级 issue 并归因到触发订阅；
  // 这里只在 placement 上保留违规明细供展示。
  return { placement, issues: [], changedGroup };
}

function scoreCandidate({ sub, g, strength, cacheAfter, gw, alreadyShared }) {
  let score = 0;
  if (alreadyShared) score += 100; // 优先共用已有采集
  score += strength * 10; // 实配/覆盖见证优先于清单/拟议
  if (g?.status === 'active') score += 20;
  if (g?.status === 'coverage') score += 12;
  if (g?.status === 'planned-new') score -= 5;
  score += Math.min(cacheAfter, gw.retain) / Math.max(1, gw.retain) * 4; // 缓存占用尽量低
  score -= sub.horizon * 0.001; // 微差 tiebreak：短承诺略优先
  return score;
}

// ---- 台席处置建议 ---------------------------------------------------------

function variantPlan(world, currentSubs, mutator) {
  const subs = cloneSubs(currentSubs);
  const mutated = mutator(subs);
  return planSubscriptions(world, mutated ?? subs, { advisories: false });
}

function buildAdvisories(plan, world, allSubs, gateways) {
  const advisories = [];
  const seen = new Set();
  const push = (a) => {
    const key = `${a.kind}|${a.target ?? ''}|${a.device ?? ''}|${a.detail ?? a.description ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      advisories.push(a);
    }
  };

  for (const issue of plan.issues) {
    if (issue.code === 'no-capable-gateway') {
      const sub = allSubs.find((s) => s.id === issue.subId);
      if (!sub) continue;
      for (const opt of borrowOptions(sub, plan, world)) push(opt);
      push({
        kind: 'reject',
        target: sub.id,
        severity: 'final',
        description: `明确拒绝订阅 ${sub.id}：测点 ${sub.point} 没有任何可接入网关或相容源`,
      });
      continue;
    }

    if (issue.code === 'cache-overflow') {
      // 越界归因到触发事件中的订阅（通常是本次新观测）；没有归因时退回近似推断。
      const driverIds = issue.drivers?.length ? issue.drivers : (issue.subId ? [issue.subId] : []);
      let driverSubs = driverIds.map((id) => allSubs.find((s) => s.id === id)).filter(Boolean);
      if (driverSubs.length === 0) {
        const fallback = findOverflowNewSub(issue, plan, allSubs);
        if (fallback) driverSubs = [fallback];
      }
      for (const sub of driverSubs) adviseCacheDriver({ issue, sub, plan, world, allSubs, push });
      if (driverSubs.length === 0) {
        push({
          kind: 'reject',
          target: issue.device,
          device: issue.device,
          severity: 'final',
          description: `网关 ${issue.device} 缓存越界且无法归因到具体订阅，建议台席核对保留承诺后拒绝新观测`,
        });
      }
    }

    if (issue.code === 'slot-exhausted') {
      const sub = allSubs.find((s) => s.id === issue.subId);
      if (sub) {
        for (const opt of borrowOptions(sub, plan, world, issue.device ?? null)) push(opt);
        for (const opt of upgradeOptions(sub, plan, world)) push(opt);
        push({
          kind: 'reject',
          target: sub.id,
          device: issue.device,
          severity: 'final',
          description: `网关 ${issue.device} 槽位已满，且无降级/借用/合并方案时拒绝订阅 ${sub.id}`,
        });
      }
    }
  }

  // 去重后的建议按处置力度排序：借用/升级（保精度）→ 降级 → 拒绝。
  const order = { 'borrow-gateway': 0, 'upgrade-capability': 1, 'shorten-horizon': 2, 'downgrade-to-summary': 3, 'downgrade-existing': 4, 'remove-subscription': 5, reject: 6 };
  return advisories.sort((a, b) => (order[a.kind] ?? 99) - (order[b.kind] ?? 99));
}

function findOverflowNewSub(issue, plan, allSubs) {
  if (issue.subId) return allSubs.find((s) => s.id === issue.subId);
  // 网关级越界：取该网关放置中最后处理（优先级最低）的 raw 订阅近似为新观测。
  const onDevice = plan.placements.filter((p) => p.device === issue.device && p.requested.raw);
  return onDevice[onDevice.length - 1] ? allSubs.find((s) => s.id === onDevice[onDevice.length - 1].subId) : null;
}

/** 针对一个缓存越界触发订阅，生成完整处置选项集。 */
function adviseCacheDriver({ issue, sub, plan, world, allSubs, push }) {
  const device = issue.device;
  const usage = plan.gateways[device];

  // 1) 本条订阅降级为摘要。
  if (sub.raw) {
    const v = variantPlan(world, allSubs, (subs) => subs.map((s) => (s.id === sub.id ? { ...s, raw: false } : s)));
    const cleared = !v.issues.some((i) => i.severity === 'blocker');
    push({
      kind: 'downgrade-to-summary',
      target: sub.id,
      device,
      description: `将订阅 ${sub.id} 由原片改为低频摘要（raw:false），不再承诺 ${sub.horizon} 刻度原片保留`,
      effect: cleared ? '降级后整套分配无阻断冲突；看板只能收统计值，不能取逐拍原帧' : '单独降级该项后仍有冲突，需配合其他处置',
      feasible: cleared,
    });

    // 2) 缩短保留时长到预算内最大可行值（按整套订阅的当前占用核算）。
    const fit = largestFittingHorizon(sub, world, allSubs);
    if (fit != null && fit < sub.horizon) {
      push({
        kind: 'shorten-horizon',
        target: sub.id,
        device,
        suggestedHorizon: fit,
        description: `把订阅 ${sub.id} 的原片保留时长 horizon 从 ${sub.horizon} 缩短到 ${fit}`,
        effect: `保留窗 [${sub.offset},${sub.offset + fit}) 仍与窗口相位对齐，整套缓存回到预算内`,
        feasible: true,
      });
    }
  }

  // 3) 降级同网关已承诺的其他原片订阅（向台席说明“哪项能降级”）。
  if (usage) {
    const committed = new Set();
    for (const g of usage.groups) for (const sid of g.rawSubs) committed.add(sid);
    for (const sid of committed) {
      if (sid === sub.id) continue;
      const existing = allSubs.find((s) => s.id === sid);
      if (!existing || !existing.raw) continue;
      const v = variantPlan(world, allSubs, (subs) => subs.map((s) => (s.id === sid ? { ...s, raw: false } : s)));
      const cleared = !v.issues.some((i) => i.severity === 'blocker');
      push({
        kind: 'downgrade-existing',
        target: sid,
        device,
        affectsCommitted: true,
        description: `已承诺原片的订阅 ${sid}（${existing.point} p${existing.period}o${existing.offset} h${existing.horizon}，看板可能已签收）可降级为摘要，为新观测腾出缓存`,
        effect: cleared ? '降级该项后网关缓存回到预算内；已签收的原帧依据不受影响' : '单独降级该项仍不足以消除全部越界',
        feasible: cleared,
      });
    }
  }

  // 4) 借另一个网关的覆盖（排除本订阅当前所在网关）。
  for (const opt of borrowOptions(sub, plan, world, device ?? null)) push(opt);

  // 5) 能力升级：把同测点不同相位的网格合并到一份更精细采集。
  for (const opt of upgradeOptions(sub, plan, world)) push(opt);

  // 6) 最终明确拒绝。
  push({
    kind: 'reject',
    target: sub.id,
    device,
    severity: 'final',
    description: `若值班员不接受任何降级/借用/能力变更，则明确拒绝新观测订阅 ${sub.id}：${issue.message}`,
  });
}

/** 计算把某订阅 horizon 缩到多少可在整套订阅当前占用下可行（刻度都很小，线性搜索）。 */
function largestFittingHorizon(sub, world, allSubs) {
  for (let h = sub.horizon - 1; h >= 1; h -= 1) {
    const v = variantPlan(world, allSubs, (subs) => subs.map((s) => (s.id === sub.id ? { ...s, horizon: h } : s)));
    const p = v.placements.find((x) => x.subId === sub.id);
    if (p?.feasible && !v.issues.some((i) => i.severity === 'blocker')) return h;
  }
  return null;
}

/** 跨网关借用选项：寻找能以相容网格+资源容纳该订阅的其他网关。 */
function borrowOptions(sub, plan, world, excludeDevice = null) {
  const opts = [];
  for (const [device, gw] of Object.entries(world.gateways)) {
    if (device === excludeDevice) continue; // “借另一个网关”
    if (!gw.points.includes(sub.point)) continue;
    const usage = plan.gateways[device];
    // 已有相容源组（共享，不耗槽）。
    const compatibleGroup = world.groups.find(
      (g) => g.device === device && g.point === sub.point && Number.isInteger(g.period)
        && gridsCompatible(sub.period, sub.offset, g.period, g.offset),
    );
    if (compatibleGroup && usage) {
      const gUsage = usage.groups.find((x) => x.groupId === compatibleGroup.groupId);
      const currentCommit = gUsage?.rawCommit ?? 0;
      const newCommit = sub.raw ? Math.max(currentCommit, sub.horizon) : currentCommit;
      const loadAfter = usage.cacheUsed - currentCommit + newCommit;
      const fits = loadAfter <= gw.retain;
      opts.push({
        kind: 'borrow-gateway',
        target: sub.id,
        device,
        groupId: compatibleGroup.groupId,
        coverage: { period: compatibleGroup.period, offset: compatibleGroup.offset, span: compatibleGroup.span, status: compatibleGroup.status },
        description: `借网关 ${device} 的覆盖：其 ${sub.point} 源为 p${compatibleGroup.period}o${compatibleGroup.offset}${compatibleGroup.span ? `，覆盖窗 [${compatibleGroup.span[0]},${compatibleGroup.span[1]})` : ''}，与订阅网格相容`,
        effect: fits ? `可直接共用该采集；缓存预计 ${loadAfter}/${gw.retain}` : `网格相容但缓存预计 ${loadAfter}/${gw.retain}，仍需缩短/降级`,
        feasible: fits,
      });
      continue;
    }
    // 无相容组但有空闲槽：可在该网关新建同源网格源。
    if (usage && usage.slotsFree > 0) {
      const loadAfter = usage.cacheUsed + (sub.raw ? sub.horizon : 0);
      const fits = loadAfter <= gw.retain;
      opts.push({
        kind: 'borrow-gateway',
        target: sub.id,
        device,
        groupId: `NEW:${device}/${sub.point}`,
        coverage: { period: sub.period, offset: sub.offset, status: 'new-source' },
        description: `借网关 ${device}：测点 ${sub.point} 在册且有 ${usage.slotsFree} 个空闲源槽，可新建 p${sub.period}o${sub.offset} 采集`,
        effect: fits ? `新建源后缓存预计 ${loadAfter}/${gw.retain}` : `槽位可行但缓存预计 ${loadAfter}/${gw.retain}`,
        feasible: fits,
      });
    }
  }
  return opts;
}

/** 能力升级/网格合并选项：把同测点、当前无法共用的不同网格合并到一份更精细源。 */
function upgradeOptions(sub, plan, world) {
  const aggregated = new Map(); // key device|p|o → option
  const addOption = (device, fine, mergeWith, reason) => {
    const key = `${device}|${fine.period}|${fine.offset}`;
    if (!aggregated.has(key)) {
      aggregated.set(key, {
        kind: 'upgrade-capability',
        target: sub.id,
        device,
        capability: { point: sub.point, period: fine.period, offset: fine.offset },
        mergeWith: [],
        reason,
        description: `将网关 ${device} 的 ${sub.point} 采样能力升级为 p${fine.period}o${fine.offset}（更高精度），使 ${sub.id} 与 ${mergeWith.join('、')} 的不同相位网格都能从同一源降采样共用`,
        effect: '需要设备回 active 实配确认；configure-ack 不能作为依据。已签收的旧代次原帧令牌保持不变',
        feasible: true,
      });
    }
    const opt = aggregated.get(key);
    for (const m of mergeWith) if (!opt.mergeWith.includes(m)) opt.mergeWith.push(m);
  };

  // 1) 与其他已规划订阅的请求网格比较：只有“双向都不相容”（如同周期不同相位）才需要升级合并。
  const samePoint = plan.placements.filter((p) => p.point === sub.point && p.subId !== sub.id);
  for (const p of samePoint) {
    const other = p.requested;
    if (sameGrid(sub.period, sub.offset, other.period, other.offset)) continue; // 同网格本就共用
    const shareableOneWay = gridsCompatible(sub.period, sub.offset, other.period, other.offset)
      || gridsCompatible(other.period, other.offset, sub.period, sub.offset);
    if (shareableOneWay) continue; // 精度差异已可降采样共用
    const device = p.device ?? plan.placements.find((x) => x.subId === sub.id)?.device;
    if (!device || !world.gateways[device]) continue;
    const fine = commonFinerGrid([
      { period: sub.period, offset: sub.offset },
      { period: other.period, offset: other.offset },
    ]);
    if (!fine) continue;
    addOption(device, fine, [p.subId], 'grid-phase-conflict');
  }

  // 2) 与本订阅当前放置网关上的现存源组网格冲突。
  const own = plan.placements.find((x) => x.subId === sub.id);
  if (own?.device) {
    const conflicting = world.groups.filter(
      (g) => g.device === own.device && g.point === sub.point && Number.isInteger(g.period)
        && !gridsCompatible(sub.period, sub.offset, g.period, g.offset)
        && !gridsCompatible(g.period, g.offset, sub.period, sub.offset),
    );
    for (const g of conflicting) {
      const fine = commonFinerGrid([{ period: sub.period, offset: sub.offset }, { period: g.period, offset: g.offset }]);
      if (fine && !(fine.period === g.period && fine.offset === g.offset)) {
        addOption(own.device, fine, [`现存源 ${g.groupId}`], 'existing-grid-conflict');
      }
    }
  }
  return [...aggregated.values()];
}

/** 人类可读的规划摘要（CLI / 报告共用）。 */
export function renderPlanText(plan, subsById = new Map()) {
  const lines = [];
  lines.push(plan.ok ? '【分配结论】全部订阅可放置，资源约束满足。' : '【分配结论】存在阻断冲突，需要台席处置（见建议）。');
  for (const p of plan.placements) {
    const s = subsById.get(p.subId);
    const req = p.requested;
    const tag = p.feasible ? '可行' : '冲突';
    const share = p.shared ? `；与 ${p.groupSubs.filter((x) => x !== p.subId).join('、')} 共用采集` : '；独占采集';
    lines.push(
      `  - 订阅 ${p.subId}（${p.point}，p${req.period}/o${req.offset}，保留 ${req.horizon}，${req.raw ? '需原片' : '仅摘要'}）→ [${tag}] 网关 ${p.device ?? '—'} 源组 ${p.groupId ?? '—'}（实际网格 p${p.grid?.period ?? '?'}o${p.grid?.offset ?? '?'}，证据 ${p.capabilityStatus ?? '—'}）${share}`,
    );
    for (const r of p.reasons ?? []) lines.push(`      · ${r}`);
    for (const v of p.violations ?? []) lines.push(`      ! ${v.detail}`);
  }
  lines.push('  网关资源：');
  for (const [id, u] of Object.entries(plan.gateways)) {
    lines.push(`    · ${id}: 源槽 ${u.slotsUsed}/${u.slotsTotal}（空闲 ${u.slotsFree}）；原片缓存承诺 ${u.cacheUsed}/${u.cacheTotal}（余量 ${u.cacheHeadroom}）`);
    for (const g of u.groups) {
      lines.push(`        - ${g.groupId} p${g.period ?? '?'}o${g.offset ?? '?'} [${g.status}] 原片订阅=[${g.rawSubs.join(',') || '—'}] 摘要订阅=[${g.summarySubs.join(',') || '—'}] 保留承诺=${g.rawCommit}`);
    }
  }
  if (plan.issues.length) {
    lines.push('  问题：');
    for (const i of plan.issues) lines.push(`    [${i.severity}] ${i.message}`);
  }
  if (plan.advisories.length) {
    lines.push('  台席处置选项：');
    for (const a of plan.advisories) {
      const fit = a.feasible === false ? '（当前条件下仍不可行）' : a.feasible === true ? '（可解除冲突）' : '';
      lines.push(`    · [${a.kind}] ${a.description}${fit}`);
      if (a.effect) lines.push(`        效果：${a.effect}`);
    }
  }
  return lines.join('\n');
}
