import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { EvidenceStore } from './evidence.mjs';
import { buildWorld, planSubscriptions } from './planner.mjs';

const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));

function fixtureWorld() {
  const store = new EvidenceStore();
  store.ingestRecords(records.events);
  for (const ad of records.available) store.addCoverageAd(ad);
  return { world: buildWorld(records, store), store };
}

const SUB_A = { id: 'a', point: 'T', period: 2, offset: 0, horizon: 8, raw: true };
const SUB_B = { id: 'b', point: 'T', period: 2, offset: 1, horizon: 6, raw: true };
const SUB_C = { id: 'c', point: 'P', period: 4, offset: 0, horizon: 10, raw: false };

test('夹具初始分配：a 用 G1 实配、b 借 G2 覆盖、c 走 G1/P 摘要，资源全部满足', () => {
  const { world } = fixtureWorld();
  const plan = planSubscriptions(world, [SUB_A, SUB_B, SUB_C]);
  assert.equal(plan.ok, true);
  assert.equal(plan.issues.length, 0);
  const byId = Object.fromEntries(plan.placements.map((p) => [p.subId, p]));
  assert.equal(byId.a.device, 'G1');
  assert.equal(byId.a.groupId, 'G1/T');
  assert.deepEqual(byId.a.grid, { period: 2, offset: 0 });
  assert.equal(byId.a.capabilityStatus, 'active');
  assert.equal(byId.b.device, 'G2');
  assert.equal(byId.b.groupId, 'G2/T');
  assert.deepEqual(byId.b.grid, { period: 2, offset: 1 });
  assert.equal(byId.b.capabilityStatus, 'coverage');
  assert.equal(byId.c.device, 'G1');
  assert.equal(byId.c.groupId, 'G1/P');
  assert.equal(byId.c.capabilityStatus, 'inventory');
  assert.deepEqual(plan.gateways.G1 && [plan.gateways.G1.slotsUsed, plan.gateways.G1.slotsTotal, plan.gateways.G1.cacheUsed, plan.gateways.G1.cacheTotal], [2, 2, 8, 12]);
  assert.deepEqual([plan.gateways.G2.slotsUsed, plan.gateways.G2.slotsTotal, plan.gateways.G2.cacheUsed, plan.gateways.G2.cacheTotal], [1, 1, 6, 8]);
});

test('configure-ack 的 p1 网格不参与规划：b 不能靠未确认应答并入 G1', () => {
  const { world } = fixtureWorld();
  // world 中 G1/T 组网格必须来自 active rev2（p2o0），而不是 ack rev3（p1o0）。
  const g1t = world.groups.find((g) => g.groupId === 'G1/T');
  assert.deepEqual([g1t.period, g1t.offset, g1t.status, g1t.rev], [2, 0, 'active', 2]);
  const plan = planSubscriptions(world, [SUB_A, SUB_B]);
  assert.equal(plan.placements.find((p) => p.subId === 'b').device, 'G2');
});

test('同网格新订阅共用同一份采集，组保留承诺取最大值而非相加', () => {
  const { world } = fixtureWorld();
  const d = { id: 'd', point: 'T', period: 2, offset: 0, horizon: 12, raw: true };
  const plan = planSubscriptions(world, [SUB_A, d]);
  assert.equal(plan.ok, true);
  const a = plan.placements.find((p) => p.subId === 'a');
  const dd = plan.placements.find((p) => p.subId === 'd');
  assert.equal(a.groupId, dd.groupId);
  assert.equal(a.shared, true);
  assert.deepEqual(a.groupSubs.sort(), ['a', 'd']);
  const g1t = plan.gateways.G1.groups.find((g) => g.groupId === 'G1/T');
  assert.equal(g1t.rawCommit, 12); // max(8,12)
  assert.equal(plan.gateways.G1.cacheUsed, 12); // 恰等于 retain
});

test('异相位高保留订阅在 G2 触发缓存越界，选项包含升级/缩短/降级/既有项/拒绝', () => {
  const { world } = fixtureWorld();
  const e = { id: 'e', point: 'T', period: 2, offset: 1, horizon: 9, raw: true };
  const plan = planSubscriptions(world, [SUB_A, SUB_B, SUB_C, e]);
  assert.equal(plan.ok, false);
  const overflow = plan.issues.find((i) => i.code === 'cache-overflow' && i.device === 'G2');
  assert.ok(overflow);
  assert.deepEqual(overflow.drivers, ['e']);
  assert.equal(overflow.facts.excess, 1); // 9 - 8
  const kinds = plan.advisories.map((a) => a.kind);
  assert.ok(kinds.includes('upgrade-capability'));
  assert.ok(kinds.includes('shorten-horizon'));
  assert.ok(kinds.includes('downgrade-to-summary'));
  assert.ok(kinds.includes('downgrade-existing')); // b 已承诺 h6
  assert.ok(kinds.includes('reject'));
  const shorten = plan.advisories.find((a) => a.kind === 'shorten-horizon');
  assert.equal(shorten.suggestedHorizon, 8); // 预算内最大可行
  const downgradeE = plan.advisories.find((a) => a.kind === 'downgrade-to-summary' && a.target === 'e');
  assert.equal(downgradeE.feasible, true);
  const upgradeG1 = plan.advisories.find((a) => a.kind === 'upgrade-capability' && a.device === 'G1');
  assert.deepEqual(upgradeG1.capability, { point: 'T', period: 1, offset: 0 });
  // 没有把当前失败网关 G2 当作“借用另一个网关”的选项。
  assert.ok(!plan.advisories.some((a) => a.kind === 'borrow-gateway' && a.device === 'G2'));
});

test('合成挤兑世界：借用选项指向另一网关并如实标注容量，降级可解除，拒绝始终存在', () => {
  const world = {
    gateways: {
      GX: { slots: 3, retain: 12, points: ['T'] },
      GY: { slots: 1, retain: 6, points: ['T'] },
    },
    groups: [
      { groupId: 'GX/T', device: 'GX', point: 'T', period: 2, offset: 0, status: 'active', rev: 1 },
      { groupId: 'GY/T', device: 'GY', point: 'T', period: 2, offset: 1, status: 'coverage', span: [1, 7] },
    ],
  };
  const a = { id: 'a', point: 'T', period: 2, offset: 0, horizon: 8, raw: true };
  const f = { id: 'f', point: 'T', period: 2, offset: 1, horizon: 8, raw: true };
  const plan = planSubscriptions(world, [a, f]);
  assert.equal(plan.ok, false);
  const borrow = plan.advisories.filter((x) => x.kind === 'borrow-gateway');
  assert.ok(borrow.some((o) => o.device === 'GX')); // 可借 GX 空闲槽新建异相位源
  const gxBorrow = borrow.find((o) => o.device === 'GX');
  assert.equal(gxBorrow.feasible, false); // GX 已有 a 的 8，再加 f 的 8 = 16 > 12
  const downgradeF = plan.advisories.find((x) => x.kind === 'downgrade-to-summary' && x.target === 'f');
  assert.equal(downgradeF.feasible, true);
  assert.ok(plan.advisories.some((x) => x.kind === 'reject'));
  // 降级 f 后整套可行。
  const fixed = planSubscriptions(world, [a, { ...f, raw: false }]);
  assert.equal(fixed.ok, true);
});

test('测点没有任何网关接入时给出 no-capable-gateway 与拒绝选项', () => {
  const world = { gateways: { G1: { slots: 2, retain: 12, points: ['T', 'P'] } }, groups: [] };
  const q = { id: 'q', point: 'Q', period: 1, offset: 0, horizon: 4, raw: true };
  const plan = planSubscriptions(world, [q]);
  assert.equal(plan.ok, false);
  assert.equal(plan.placements[0].kind, 'none');
  assert.ok(plan.issues.some((i) => i.code === 'no-capable-gateway'));
  assert.ok(plan.advisories.some((a) => a.kind === 'reject' && a.target === 'q'));
});

test('规划结果确定性：同一世界两次规划 JSON 一致', () => {
  const { world } = fixtureWorld();
  const e = { id: 'e', point: 'T', period: 2, offset: 1, horizon: 9, raw: true };
  const p1 = JSON.stringify(planSubscriptions(world, [SUB_A, SUB_B, SUB_C, e]));
  const p2 = JSON.stringify(planSubscriptions(world, [SUB_A, SUB_B, SUB_C, e]));
  assert.equal(p1, p2);
});
