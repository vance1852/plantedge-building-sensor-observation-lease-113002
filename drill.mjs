// 内置台席演练：用 fixtures 的真实资料与两次报文，完整走一遍
// 接入 → 分配 → 接续/补窗 → 换订阅 → 冲突与选项 → 能力升级确认 → 明确拒绝。
// 每一步都返回结构化数据与可直接打印的 text；CLI demo 与 node:test 共用同一路径。

import { DeskSession } from './session.mjs';
import { renderReport, renderImpact } from './render.mjs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const SUB_D = { id: 'd', point: 'T', period: 2, offset: 0, horizon: 12, raw: true };
const SUB_E = { id: 'e', point: 'T', period: 2, offset: 1, horizon: 9, raw: true };
const SUB_F = { id: 'f', point: 'P', period: 1, offset: 0, horizon: 12, raw: true };

function fmtReceipts(receipts) {
  return receipts.map((r) => {
    if (r.status === 'duplicate') return `  · ${r.subId} ${r.token} 重复签收（幂等忽略，台账不变）`;
    return `  · ${r.subId} 签发 ${r.token}（frameId=${r.frameId}）→ acceptedThrough=${r.acceptedThrough}`;
  }).join('\n') || '  · 本次没有新的可投递原帧';
}

export async function runDrill({ loopback = true } = {}) {
  const session = await DeskSession.load();
  const steps = [];
  const addStep = (title, data = {}, text = '') => {
    const step = { title, ...data, text };
    steps.push(step);
    return step;
  };

  // 0) 两次离线报文：优先走真实回环 TCP 重放，喂入同一个会话（去重幂等）。
  const wire = await DeskSession.readWireFixture();
  const replay = loopback
    ? await session.replayWireOverLoopback(wire)
    : session.ingestWire(wire);
  const replayText = [
    `  TCP 连接 ${replay.connections} 条，解析信封 ${replay.envelopes} 个；回环字节与 fixtures/wire.json 完全一致。`,
    `  入库去重：new=${replay.ingestCounts?.new ?? '—'} duplicate=${replay.ingestCounts?.duplicate ?? '—'}（业务记录已含同一批事件，重连重放不重复入账）。`,
    '  关键判读：session0 先到 active(rev2,p2o0)、configure-ack(rev3,p1o0，非实配)、aggregate(rev2,[0,8) 低频摘要)；',
    '             session1 到 G2 原帧 rev1@3、G1 删除 [0,4)、G1 原帧 rev2@4。摘要绝不被当作每一拍原帧。',
  ].join('\n');
  addStep('① 接入两次 TCP 报文（hex 分片→增量 NDJSON 分帧→证据入库）', { replay }, replayText);

  // 1) 初始报告（now=8，与夹具时间轴右缘一致）。
  const initialReport = session.report();
  const step2Text = renderReport(initialReport);
  addStep('② 初始可订阅性、共用/分开决策与接续核对（now=8）', {
    planOk: initialReport.plan.ok,
    placements: initialReport.plan.placements.map((p) => ({
      sub: p.subId, device: p.device, group: p.groupId,
      grid: p.grid, status: p.capabilityStatus, feasible: p.feasible, shared: p.shared, groupSubs: p.groupSubs,
    })),
    gatewayUsage: initialReport.plan.gateways,
    loss: initialReport.continuity.unrecoverable,
    ready: initialReport.continuity.readyDeliveries.map((r) => ({ sub: r.subId, token: r.token, device: r.frame.device })),
    requests: initialReport.continuity.backfillRequests,
  }, step2Text);

  // 2) 投递库内已有的原帧（b 的 G2 rev1@3）。
  const receipts1 = session.deliverWitnessed({ deliveredAt: 8 });
  addStep('③ 立即送窗：把已见证的 G2 原帧 rev1:3 签发给新订阅 b（a 的 rev2:4 已签依据不受影响）', {
    receipts: receipts1,
    ledger: session.ledger.toJSON(),
  }, `签收回执：\n${fmtReceipts(receipts1)}\n台账：${JSON.stringify(session.ledger.toJSON())}`);

  // 3) 掉线补窗应答演练：网关补回其余有覆盖依据的拍点。
  const answers = [
    { device: 'G2', kind: 'frame', rev: 1, point: 'T', at: 1 },
    { device: 'G2', kind: 'frame', rev: 1, point: 'T', at: 5 },
    { device: 'G1', kind: 'frame', rev: 2, point: 'T', at: 6 },
  ];
  const ingestAnswers = session.ingestRecords(answers, { source: 'drill-backfill-answer' });
  const receipts2 = session.deliverWitnessed({ deliveredAt: 9 });
  const repaired = session.report();
  const repairText = [
    `补窗应答入库：${ingestAnswers.map((r) => `${r.kind}@${r.frameId ?? ''}=${r.status}`).join('；')}`,
    `签收回执：\n${fmtReceipts(receipts2)}`,
    `当前台账：${JSON.stringify(session.ledger.toJSON())}`,
    '仍找不回的窗口：',
    ...repaired.continuity.unrecoverable.map((u) => `  ✗ ${u.subId} [${u.window[0]},${u.window[1]}) t=${u.beat}：${u.reason}`),
  ].join('\n');
  addStep('④ 补窗闭环：模拟网关按补窗请求回送原帧 G2@1/@5、G1@6 并签收', {
    ingest: ingestAnswers.map((r) => ({ kind: r.kind, status: r.status, frameId: r.frameId ?? null })),
    receipts: receipts2,
    ledger: session.ledger.toJSON(),
    lossAfterRepair: repaired.continuity.unrecoverable.map((u) => ({ sub: u.subId, window: u.window, reason: u.reason })),
  }, repairText);

  // 4) 变更 A：新增 d（与 a 同网格、更长保留），水位推进到 12。
  const impactA = session.applyChange(
    { addSubs: [SUB_D], now: 12 },
    { label: '换一组订阅：新增 d（T p2o0，原片保留 12）' },
  );
  const receiptsD = session.deliverWitnessed({ deliveredAt: 12 });
  addStep('⑤ 变更 A 影响：d 与 a 共用 G1/T 同一采集，组保留承诺 8→12（恰等于 G1 缓存量）', {
    impact: impactA,
    receipts: receiptsD,
  }, `${renderImpact(impactA)}\n本次顺手投递 d 可签收的已见证原帧：\n${fmtReceipts(receiptsD)}`);

  // 5) 变更 B：新增 e（异相位、h9），触发缓存冲突与台席选项。
  const impactB = session.applyChange(
    { addSubs: [SUB_E] },
    { label: '再新增 e（T p2o1，原片保留 9）：G2 网格相容但缓存 8 不够' },
  );
  addStep('⑥ 变更 B 冲突说明：哪项可降级、能否借网关、能否升级合并、或拒绝', {
    impact: impactB,
    advisoryKinds: impactB.advisories.map((a) => ({ kind: a.kind, target: a.target, device: a.device, feasible: a.feasible })),
  }, renderImpact(impactB));

  // 6) 采纳能力升级：G1/T 改 p1o0（覆盖 a/d 的偶网格与 e/b 的奇网格），
  //    并收到设备真实 active rev4 反馈确认（configure-ack 永远不算数）。
  const impactC = session.applyChange(
    {
      capabilities: [{ device: 'G1', point: 'T', period: 1, offset: 0, status: 'proposed' }],
      ingest: [{ device: 'G1', kind: 'active', rev: 4, point: 'T', period: 1, offset: 0 }],
    },
    { label: '采纳升级建议：G1/T 采样能力升到 p1o0，active rev4 确认实配' },
  );
  const receiptsFinal = session.deliverWitnessed({ deliveredAt: 12 });
  const upgraded = session.report();
  const step7Text = [
    renderImpact(impactC),
    '',
    `升级后投递/跨网关救援签收：\n${fmtReceipts(receiptsFinal)}`,
    '',
    '升级后分配（一份 p1 高精度采集降采样服务全部 T 订阅）：',
    ...upgraded.plan.placements.map((p) => `  · ${p.subId} → ${p.device} ${p.groupId} p${p.grid.period}o${p.grid.offset} [${p.capabilityStatus}] 共用=[${p.groupSubs.join(',')}]`),
    '',
    '台账（旧代次 rev2/rev1 令牌原样保留，未被改写）：' + JSON.stringify(upgraded.ledger),
  ].join('\n');
  addStep('⑦ 能力变更生效：p1 高精度源一份采集服务 a/d（p2o0）与 e/b（p2o1）', {
    impact: impactC,
    receipts: receiptsFinal,
    planOk: upgraded.plan.ok,
    placements: upgraded.plan.placements.map((p) => ({ sub: p.subId, device: p.device, group: p.groupId, grid: p.grid, status: p.capabilityStatus, shared: p.shared, groupSubs: p.groupSubs })),
    ledger: upgraded.ledger,
  }, step7Text);

  // 7) 变更 D：f 要 P 高精度长保留；P 仅 G1，而 G1 缓存已被 T 组占满 → 拒绝。
  const impactD = session.applyChange(
    { addSubs: [SUB_F] },
    { label: '新增 f（P p1o0，原片保留 12）：P 仅 G1，T 组已承诺 12/12' },
  );
  const rejection = session.rejectSub('f', 'G1 缓存池已被 T 高精度组承诺 12/12 占满；P 新原片组再需 12（合计 24>retain 12），缩短/单降级均不可行、P 无第二网关可借，台席明确拒绝');
  const finalReport = session.report();
  const step8Text = [
    renderImpact(impactD),
    '',
    `台席裁决：${rejection.rejected} 已明确拒绝 —— ${rejection.reason}`,
    '',
    '裁决后在办分配：',
    ...finalReport.plan.placements.map((p) => `  · ${p.subId} → ${p.device} ${p.groupId} p${p.grid.period}o${p.grid.offset}（${p.feasible ? '可行' : '冲突'}）`),
    '',
    '最终仍找不回的窗口：',
    ...finalReport.continuity.unrecoverable.map((u) => `  ✗ ${u.subId} [${u.window[0]},${u.window[1]}) t=${u.beat}：${u.reason}`),
  ].join('\n');
  addStep('⑧ 变更 D：f 挤兑缓存 → 选项穷举后明确拒绝；在办回到 a/b/c/d/e', {
    impact: impactD,
    rejection,
    advisoryKinds: impactD.advisories.map((a) => ({ kind: a.kind, target: a.target, feasible: a.feasible, description: a.description })),
    finalPlanOk: finalReport.plan.ok,
    finalPlacements: finalReport.plan.placements.map((p) => ({ sub: p.subId, device: p.device, group: p.groupId, grid: p.grid, shared: p.shared })),
    lostWindows: finalReport.continuity.unrecoverable,
  }, step8Text);

  return { session, steps, finalReport };
}

// 允许 `node drill.mjs` 直接打印演练全文。
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { steps } = await runDrill();
  for (const s of steps) {
    console.log('\n' + '='.repeat(76));
    console.log(s.title);
    console.log('-'.repeat(76));
    console.log(s.text ?? JSON.stringify(Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'text')), null, 2));
  }
}
