// 台席可读报告渲染（中文纯文本）。JSON 机器报告由 DeskSession.report() 提供。

import { renderPlanText } from './planner.mjs';

export const BEAT_LABELS = {
  signed: '已签收·原帧依据固化',
  witnessed: '有原帧·可立即送窗',
  backfillable: '可补窗·有覆盖/缓存依据',
  'summary-only': '仅低频摘要·不能逆推原帧',
  'deleted-lost': '已删除·无替代→找不回',
  'alt-covered': '本网关删除·可借对端覆盖',
  expired: '超出缓存深度→找不回',
  'no-witness': '无任何见证·不能承诺',
  'awaiting-feed': '摘要订阅·等待来报',
  'summary-covered': '摘要已覆盖',
  future: '未到处理水位',
};

function beatLine(b) {
  const label = BEAT_LABELS[b.status] ?? b.status;
  const ev = b.evidence ? ` 证据=${JSON.stringify(b.evidence)}` : '';
  const reasons = b.reasons?.length ? `；${b.reasons.join('；')}` : '';
  return `        · t=${b.t} 窗[${b.window[0]},${b.window[1]}) [${label}]${ev}${reasons}`;
}

export function renderContinuity(continuity) {
  const lines = [];
  lines.push(`【接续核对】处理水位 now=${continuity.now ?? '—'}`);
  for (const r of continuity.perSub) {
    const counts = Object.entries(r.counts).map(([k, v]) => `${BEAT_LABELS[k] ?? k}×${v}`).join('，');
    lines.push(`  订阅 ${r.subId}（${r.point}，保留窗 [${r.window[0]},${r.window[1]})）：${counts || '无拍点'}`);
    for (const b of r.beats) lines.push(beatLine(b));
    if (r.backfillRequests.length) {
      lines.push('    补窗请求：');
      for (const q of r.backfillRequests) {
        lines.push(`      → [${q.level}] ${q.device}/${q.point} 窗[${q.span[0]},${q.span[1]}) 拍=[${q.beats.join(',')}] 依据=${q.via}`);
      }
    }
  }
  if (continuity.unrecoverable.length) {
    lines.push('  已经找不回的窗口：');
    for (const u of continuity.unrecoverable) {
      lines.push(`    ✗ 订阅 ${u.subId} 窗[${u.window[0]},${u.window[1]})（t=${u.beat}）：${u.reason}`);
    }
  } else {
    lines.push('  已经找不回的窗口：无（所有历史拍点均有原帧、覆盖或摘要接续依据）。');
  }
  return lines.join('\n');
}

export function renderLedger(ledger) {
  const lines = ['【签收台账】已签原帧依据只增不改：'];
  for (const [subId, st] of Object.entries(ledger)) {
    lines.push(`  · ${subId}: acceptedThrough=${st.acceptedThrough ?? 'null'} issued=[${(st.issued ?? []).join(', ')}]`);
  }
  return lines.join('\n');
}

export function renderIngestion(report) {
  const ing = report.ingestion;
  const lines = ['【设备接入】真实报文反馈（wire 字节流解码 + records 业务记录）：'];
  lines.push(`  · active 实配（唯一配置权威）：${Object.entries(ing.activeConfigs).map(([k, v]) => `${k}=p${v.period}o${v.offset}@rev${v.rev}`).join('；') || '无'}`);
  if (ing.configureAcks.length) {
    lines.push(`  · configure-ack（不是支持代次，不提升为实配）：${ing.configureAcks.map((a) => `${a.device ?? ''} ${a.point} 请求 p${a.period}o${a.offset}@rev${a.rev}`).join('；')}`);
  }
  lines.push(`  · 原帧 ${ing.frames.length} 条：${ing.frames.map((f) => `${f.device}/${f.point} rev${f.rev}@${f.at}`).join('；') || '无'}`);
  lines.push(`  · 摘要 ${ing.aggregates.length} 条：${ing.aggregates.map((a) => `${a.device}/${a.point} rev${a.rev} 跨度[${a.span[0]},${a.span[1]})`).join('；') || '无'}`);
  lines.push(`  · 删除范围 ${ing.deletions.length} 条：${ing.deletions.map((d) => `${d.device}/${d.point} rev${d.rev} [${d.span[0]},${d.span[1]})`).join('；') || '无'}`);
  lines.push(`  · 覆盖见证 ${ing.coverageAds.length} 条：${ing.coverageAds.map((c) => `${c.device}/${c.point} p${c.period}o${c.offset} [${c.span[0]},${c.span[1]})`).join('；') || '无'}`);
  if (ing.wireReplay) {
    const w = ing.wireReplay;
    lines.push(`  · 回环重放：${w.connections} 条 TCP 连接 / ${w.envelopes} 个信封；入库 new=${w.ingestCounts?.new ?? '?'} duplicate=${w.ingestCounts?.duplicate ?? '?'}`);
  }
  return lines.join('\n');
}

export function renderReport(report) {
  const subsById = new Map(report.subs.map((s) => [s.id, s]));
  const out = [];
  out.push('════════════════════════════════════════════════════');
  out.push(' 老厂房设备测点订阅与数据接续 · 台席报告');
  out.push(` 处理水位 now=${report.scenario.now}（刻度）；资料目录=${report.scenario.fixtures}`);
  out.push('════════════════════════════════════════════════════');
  out.push(renderIngestion(report));
  out.push('');
  out.push(renderPlanText(report.plan, subsById));
  out.push('');
  out.push(renderContinuity(report.continuity));
  out.push('');
  out.push(renderLedger(report.ledger));
  if (report.rejected && Object.keys(report.rejected).length) {
    out.push('');
    out.push('【已明确拒绝】');
    for (const [id, r] of Object.entries(report.rejected)) out.push(`  ✗ ${id}: ${r.reason}`);
  }
  if (report.decisions?.length) {
    out.push('');
    out.push('【台席决策流水】');
    for (const d of report.decisions) out.push(`  · now=${d.at} [${d.kind}] ${d.target ?? ''} ${d.reason ?? ''}`);
  }
  return out.join('\n');
}

export function renderImpact(impact) {
  const lines = [];
  lines.push(`── 变更#${impact.seq}：${impact.label}（now=${impact.at}）──`);
  lines.push(`  订阅集：[${impact.subsBefore.join(',')}] → [${impact.subsAfter.join(',')}]${impact.rejectedAfter.length ? `；拒绝在办=[${impact.rejectedAfter.join(',')}]` : ''}`);
  if (impact.placementChanges.length === 0) lines.push('  放置变化：无');
  for (const c of impact.placementChanges) {
    if (c.change === 'added') lines.push(`  + 新增放置 ${c.subId}: ${c.after.device} ${c.after.groupId} p${c.after.grid?.period}o${c.after.grid?.offset}（${c.after.feasible ? '可行' : '冲突'}，${c.after.kind}）`);
    else if (c.change === 'removed') lines.push(`  - 移除订阅 ${c.subId}`);
    else if (c.change === 'feasibility') lines.push(`  ! ${c.subId} 放置位置不变（${c.device}），资源可行性 ${c.feasibleBefore ? '可行' : '冲突'} → ${c.feasibleAfter ? '可行' : '冲突'}`);
    else lines.push(`  ~ 移动 ${c.subId}: ${c.before.device}/${c.before.groupId} p${c.before.grid?.period}o${c.before.grid?.offset} → ${c.after.device}/${c.after.groupId} p${c.after.grid?.period}o${c.after.grid?.offset}（${c.after.feasible ? '可行' : '冲突'}）`);
  }
  lines.push('  资源前后：');
  for (const [id, a] of Object.entries(impact.resourceAfter)) {
    const b = impact.resourceBefore[id];
    lines.push(`    · ${id}: 槽 ${b?.slotsUsed ?? '?'}→${a.slotsUsed}/${a.slotsTotal}；缓存承诺 ${b?.cacheUsed ?? '?'}→${a.cacheUsed}/${a.cacheTotal}`);
  }
  if (impact.issuesResolved.length) lines.push(`  解除问题：${impact.issuesResolved.join('；')}`);
  if (impact.issuesNew.length) lines.push(`  新增问题：${impact.issuesNew.join('；')}`);
  if (impact.unrecoverableNew.length) lines.push(`  新出现找不回窗口：${impact.unrecoverableNew.join('；')}`);
  if (impact.advisories.length) {
    lines.push('  处置选项：');
    for (const a of impact.advisories) {
      lines.push(`    · [${a.kind}] ${a.description}${a.feasible === true ? '（可解除）' : a.feasible === false ? '（单独不可行）' : ''}`);
      if (a.effect) lines.push(`        效果：${a.effect}`);
    }
  } else {
    lines.push('  处置选项：无（变更后分配仍全部可行）。');
  }
  return lines.join('\n');
}

/** 单订阅查询视图：需求、放置、逐拍接续与台账。 */
export function renderSubQuery(report, subId) {
  const sub = report.subs.find((s) => s.id === subId);
  if (!sub) return `未知订阅 ${subId}；在办：${report.subs.map((s) => s.id).join(', ')}`;
  const plan = report.plan.placements.find((p) => p.subId === subId);
  const cont = report.continuity.perSub.find((r) => r.subId === subId);
  const ledger = report.ledger[subId];
  const lines = [];
  lines.push(`订阅 ${sub.id}：测点 ${sub.point}；最少精度 period=${sub.period}（每点间隔）；窗口相位 offset=${sub.offset}；保留时长 horizon=${sub.horizon}（窗 [${sub.offset},${sub.offset + sub.horizon})）；${sub.raw ? '需要原始数据' : '仅需低频摘要'}${sub.delay != null ? `；允许延时 delay=${sub.delay}` : ''}`);
  if (plan) {
    lines.push(`  实际可订阅：${plan.feasible ? '是（资源约束满足）' : '否/有冲突'} → 网关 ${plan.device ?? '—'} 源组 ${plan.groupId ?? '—'}，实际网格 p${plan.grid?.period ?? '?'}o${plan.grid?.offset ?? '?'}，证据 ${plan.capabilityStatus ?? '—'}，${plan.shared ? `与 ${plan.groupSubs.filter((x) => x !== subId).join('、')} 共用采集` : '独占采集'}`);
    for (const r of plan.reasons ?? []) lines.push(`    · ${r}`);
    for (const v of plan.violations ?? []) lines.push(`    ! ${v.detail}`);
  }
  if (cont) lines.push(renderContinuity({ now: report.continuity.now, perSub: [cont], unrecoverable: cont.unrecoverable, backfillRequests: cont.backfillRequests, readyDeliveries: cont.readyDeliveries }));
  if (ledger) lines.push(`  台账：acceptedThrough=${ledger.acceptedThrough ?? 'null'} issued=[${(ledger.issued ?? []).join(', ')}]`);
  return lines.join('\n');
}
