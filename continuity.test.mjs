import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { EvidenceStore } from './evidence.mjs';
import { buildWorld, planSubscriptions } from './planner.mjs';
import {
  DeliveryLedger,
  analyzeContinuity,
  analyzeSubscription,
  deliverReady,
  BEAT_STATUS,
} from './continuity.mjs';
import { normalizeSubscription } from './domain.mjs';

const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
const subs = records.subs.map(normalizeSubscription);

function buildSessionParts(extraRecords = [], extraAds = []) {
  const store = new EvidenceStore();
  store.ingestRecords(records.events);
  store.ingestRecords(extraRecords);
  for (const ad of records.available) store.addCoverageAd(ad);
  for (const ad of extraAds) store.addCoverageAd(ad);
  const world = buildWorld(records, store);
  const plan = planSubscriptions(world, subs);
  const ledger = new DeliveryLedger(records.consumers);
  return { store, world, plan, ledger };
}

function statusMap(analysis, subId) {
  const r = analysis.perSub.find((x) => x.subId === subId);
  return Object.fromEntries(r.beats.map((b) => [b.t, b.status]));
}

test('初始接续：a 的 0/2 删除丢失、4 已签、6 可补；b 的 3 有原帧、1/5 可补', () => {
  const { store, world, plan, ledger } = buildSessionParts();
  const analysis = analyzeContinuity({ subs, plan, store, world, ledger, now: 8 });
  assert.deepEqual(statusMap(analysis, 'a'), {
    0: BEAT_STATUS.DELETED_LOST,
    2: BEAT_STATUS.DELETED_LOST,
    4: BEAT_STATUS.SIGNED,
    6: BEAT_STATUS.BACKFILLABLE,
  });
  assert.deepEqual(statusMap(analysis, 'b'), {
    1: BEAT_STATUS.BACKFILLABLE,
    3: BEAT_STATUS.WITNESSED,
    5: BEAT_STATUS.BACKFILLABLE,
  });
  assert.deepEqual(analysis.unrecoverable.map((u) => `${u.subId}:${u.beat}`).sort(), ['a:0', 'a:2']);
  assert.ok(analysis.readyDeliveries.some((r) => r.subId === 'b' && r.token === 'rev1:3'));
  const aReq = analysis.backfillRequests.find((q) => q.subId === 'a');
  assert.equal(aReq.device, 'G1');
  assert.deepEqual(aReq.beats, [6]);
  const bReq = analysis.backfillRequests.find((q) => q.subId === 'b');
  assert.equal(bReq.device, 'G2');
  assert.deepEqual(bReq.beats, [1, 5]); // 零散请求合并为连续窗
  assert.deepEqual(bReq.span, [1, 7]);
});

test('签收台账种子原样保留；投递只发原帧；已签令牌幂等且不可改写', () => {
  const { store, world, plan, ledger } = buildSessionParts();
  assert.deepEqual(ledger.state('a').issued, ['rev2:4']);
  assert.equal(ledger.state('a').acceptedThrough, 4);
  assert.deepEqual(ledger.state('b').issued, []);

  const analysis = analyzeContinuity({ subs, plan, store, world, ledger, now: 8 });
  const receipts = deliverReady(analysis, ledger);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].subId, 'b');
  assert.equal(receipts[0].token, 'rev1:3');
  assert.deepEqual(ledger.state('b').issued, ['rev1:3']);
  // a 的种子依据没有被触碰。
  assert.deepEqual(ledger.state('a').issued, ['rev2:4']);

  // 同一令牌重复签收是幂等 duplicate。
  const g2frame = store.framesAt('G2', 'T', 3)[0];
  const again = ledger.acceptFrame('b', g2frame);
  assert.equal(again.status, 'duplicate');
  assert.deepEqual(ledger.state('b').issued, ['rev1:3']);

  // 同一 rev:at 若出现不同 frameId 依据，拒绝改写。
  ledger.acceptFrame('x', { device: 'G1', point: 'T', rev: 7, at: 9, frameId: 'frame:G1:T:rev7:at9' });
  assert.throws(
    () => ledger.acceptFrame('x', { device: 'G9', point: 'T', rev: 7, at: 9, frameId: 'frame:G9:T:rev7:at9' }),
    /不得改写/,
  );
});

test('补窗应答后闭环：G2@1/@5、G1@6 签收，水位推进，再投递为空', () => {
  const extra = [
    { device: 'G2', kind: 'frame', rev: 1, point: 'T', at: 1 },
    { device: 'G2', kind: 'frame', rev: 1, point: 'T', at: 5 },
    { device: 'G1', kind: 'frame', rev: 2, point: 'T', at: 6 },
  ];
  const { store, world, plan, ledger } = buildSessionParts(extra);
  let analysis = analyzeContinuity({ subs, plan, store, world, ledger, now: 12 });
  let receipts = deliverReady(analysis, ledger);
  const tokens = receipts.map((r) => `${r.subId}:${r.token}`).sort();
  assert.deepEqual(tokens, ['a:rev2:6', 'b:rev1:1', 'b:rev1:3', 'b:rev1:5']);
  assert.equal(ledger.state('a').acceptedThrough, 6);
  assert.equal(ledger.state('b').acceptedThrough, 5);
  // 再次分析+投递：全部已签，没有新回执。
  analysis = analyzeContinuity({ subs, plan, store, world, ledger, now: 12 });
  assert.equal(analysis.readyDeliveries.length, 0);
  assert.deepEqual(deliverReady(analysis, ledger), []);
  // 删除造成的 a:0/a:2 仍然找不回。
  assert.deepEqual(analysis.unrecoverable.map((u) => `${u.subId}:${u.beat}`).sort(), ['a:0', 'a:2']);
});

test('摘要 aggregate 只支持摘要接续，不能变成原帧投递', () => {
  const { store, world, plan, ledger } = buildSessionParts();
  const analysis = analyzeContinuity({ subs, plan, store, world, ledger, now: 8 });
  // a@6 同时有 aggregate[0,8) 兜底，但主状态是可补原帧；没有任何 ready 来自 aggregate。
  const a6 = analysis.perSub.find((r) => r.subId === 'a').beats.find((b) => b.t === 6);
  assert.equal(a6.status, BEAT_STATUS.BACKFILLABLE);
  assert.ok(a6.evidence.summaryFallback.some((e) => e.kind === 'aggregate'));
  assert.ok(analysis.readyDeliveries.every((r) => r.frame.kind === 'frame'));

  // 纯摘要订阅 c：无 P 来报时 awaiting-feed；加入 P 摘要后 summary-covered。
  const cBefore = analysis.perSub.find((r) => r.subId === 'c');
  assert.ok(cBefore.beats.every((b) => b.status === BEAT_STATUS.AWAITING_FEED));
  store.ingestRecord({ device: 'G1', kind: 'aggregate', rev: 1, point: 'P', span: [0, 10] });
  const analysis2 = analyzeContinuity({ subs, plan, store, world, ledger, now: 10 });
  const cAfter = analysis2.perSub.find((r) => r.subId === 'c');
  assert.deepEqual(cAfter.beats.map((b) => b.status), [
    BEAT_STATUS.SUMMARY_COVERED, BEAT_STATUS.SUMMARY_COVERED, BEAT_STATUS.SUMMARY_COVERED,
  ]);
});

test('本网关删除但对端有同网格原帧时判为 alt-covered 并可跨网关送窗', () => {
  const store = new EvidenceStore();
  store.ingestRecord({ device: 'G1', kind: 'active', rev: 1, point: 'T', period: 2, offset: 1 });
  store.ingestRecord({ device: 'G1', kind: 'deleted', rev: 1, point: 'T', span: [0, 4] });
  store.ingestRecord({ device: 'G2', kind: 'frame', rev: 1, point: 'T', at: 1 });
  store.addCoverageAd({ device: 'G2', point: 'T', period: 2, offset: 1, span: [0, 8] });
  const gatewayRecords = {
    gateway: {
      G1: { slots: 1, retain: 8, points: ['T'] },
      G2: { slots: 1, retain: 8, points: ['T'] },
    },
  };
  const world = buildWorld(gatewayRecords, store);
  const sub = normalizeSubscription({ id: 'x', point: 'T', period: 2, offset: 1, horizon: 6, raw: true });
  const plan = planSubscriptions(world, [sub]);
  assert.equal(plan.placements[0].device, 'G1'); // active 证据更强，优先 G1
  const ledger = new DeliveryLedger();
  const analysis = analyzeSubscription({ sub, placement: plan.placements[0], store, world, ledger, now: 8 });
  const t1 = analysis.beats.find((b) => b.t === 1);
  assert.equal(t1.status, BEAT_STATUS.ALT_COVERED);
  assert.ok(analysis.readyDeliveries.some((r) => r.frame.device === 'G2' && r.token === 'rev1:1'));
  const receipts = deliverReady({ ...analysis, readyDeliveries: analysis.readyDeliveries }, ledger);
  assert.equal(receipts[0].token, 'rev1:1');
  assert.equal(receipts[0].frameId, 'frame:G2:T:rev1:at1');
  assert.deepEqual(ledger.state('x').issued, ['rev1:1']);
});

test('未放置订阅（无网关接入）的接续分析不崩溃，拍点为 no-witness', () => {
  const store = new EvidenceStore();
  const world = { gateways: { G1: { slots: 1, retain: 4, points: ['T'] } }, groups: [] };
  const sub = normalizeSubscription({ id: 'q', point: 'Q', period: 1, offset: 0, horizon: 2, raw: true });
  const plan = planSubscriptions(world, [sub]);
  const ledger = new DeliveryLedger();
  const analysis = analyzeSubscription({ sub, placement: plan.placements[0], store, world, ledger, now: 2 });
  assert.equal(analysis.beats.length, 2);
  assert.ok(analysis.beats.every((b) => b.status === BEAT_STATUS.NO_WITNESS));
});
