import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeskSession } from './session.mjs';
import { runDrill } from './drill.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const node = process.execPath;

test('DeskSession.load 经 manifest 校验读取夹具并建立会话', async () => {
  const session = await DeskSession.load(join(ROOT, 'fixtures'));
  assert.equal(session.subs.map((s) => s.id).join(','), 'a,b,c');
  assert.equal(session.store.activeConfigs.get('G1|T').period, 2);
  assert.equal(session.ledger.state('a').acceptedThrough, 4);
  const report = session.report();
  assert.equal(report.plan.ok, true);
  assert.ok(report.continuity.unrecoverable.length === 2);
});

test('端到端演练：接入去重、补窗闭环、变更冲突、升级共用、拒绝 f 全部符合夹具事实', async () => {
  const { steps, finalReport } = await runDrill();
  const byPrefix = (p) => steps.find((s) => s.title.startsWith(p));

  const s1 = byPrefix('①');
  assert.equal(s1.replay.connections, 2);
  assert.equal(s1.replay.envelopes, 6);
  assert.equal(s1.replay.ingestCounts.new, 0);
  assert.equal(s1.replay.ingestCounts.duplicate, 6);

  const s2 = byPrefix('②');
  assert.equal(s2.planOk, true);
  const initial = Object.fromEntries(s2.placements.map((p) => [p.sub, p]));
  assert.equal(initial.a.device, 'G1');
  assert.equal(initial.b.device, 'G2');
  assert.equal(initial.c.device, 'G1');
  assert.deepEqual(s2.loss.map((u) => `${u.subId}:${u.beat}`).sort(), ['a:0', 'a:2']);

  const s4 = byPrefix('④');
  assert.deepEqual(Object.keys(s4.ledger).sort(), ['a', 'b']);
  assert.deepEqual(s4.ledger.a.issued, ['rev2:4', 'rev2:6']);
  assert.deepEqual(s4.ledger.b.issued, ['rev1:3', 'rev1:1', 'rev1:5']);

  const s5 = byPrefix('⑤');
  assert.equal(s5.impact.planOk, true);
  assert.ok(s5.impact.placementChanges.some((c) => c.subId === 'd' && c.change === 'added'));
  assert.equal(s5.impact.resourceAfter.G1.cacheUsed, 12);

  const s6 = byPrefix('⑥');
  assert.equal(s6.impact.planOk, false);
  const kinds = s6.advisoryKinds.map((a) => a.kind);
  for (const k of ['upgrade-capability', 'shorten-horizon', 'downgrade-to-summary', 'downgrade-existing', 'reject']) {
    assert.ok(kinds.includes(k), `缺少建议类型 ${k}`);
  }

  const s7 = byPrefix('⑦');
  assert.equal(s7.planOk, true);
  const placed = Object.fromEntries(s7.placements.map((p) => [p.sub, p]));
  assert.equal(placed.a.group, 'G1/T#override');
  assert.deepEqual(placed.a.grid, { period: 1, offset: 0 });
  assert.equal(placed.b.device, 'G1'); // 升级后最优：全部 T 订阅共用 p1 源
  assert.ok(placed.a.groupSubs.includes('e') && placed.a.groupSubs.includes('b'));
  // 旧代次签发依据仍在台账中。
  assert.ok(s7.ledger.a.issued.includes('rev2:4'));
  assert.ok(s7.ledger.b.issued.includes('rev1:3'));
  // e 通过跨网关内容救援签收到 G2 原帧。
  assert.deepEqual(s7.ledger.e.issued.sort(), ['rev1:1', 'rev1:3', 'rev1:5']);

  const s8 = byPrefix('⑧');
  assert.equal(s8.impact.planOk, false); // f 触发 24/12 越界
  assert.ok(s8.advisoryKinds.some((a) => a.kind === 'reject'));
  assert.equal(s8.rejection.rejected, 'f');
  assert.equal(finalReport.rejected.f?.reason.length > 0, true);
  // 拒绝后在办集合恢复可行。
  assert.equal(finalReport.plan.ok, true);
  assert.deepEqual(finalReport.subs.map((s) => s.id), ['a', 'b', 'c', 'd', 'e']);
  // 最终找不回窗口只有删除造成的 a/d 各两拍。
  assert.deepEqual(
    finalReport.continuity.unrecoverable.map((u) => `${u.subId}:${u.beat}`).sort(),
    ['a:0', 'a:2', 'd:0', 'd:2'],
  );
});

test('applyChange 支持移除订阅与网关资料变更并给出影响', async () => {
  const session = await DeskSession.load(join(ROOT, 'fixtures'));
  const impact = session.applyChange(
    { removeSubs: ['c'], gateways: { G1: { slots: 1, retain: 12, points: ['T'] } } },
    { label: '移除 c 并把 G1 改为单槽' },
  );
  assert.deepEqual(impact.subsAfter, ['a', 'b']);
  assert.ok(impact.placementChanges.some((c) => c.subId === 'c' && c.change === 'removed'));
  // G1 单槽仍容纳 T 源；a 可行；b 仍在 G2。
  assert.equal(session.plan().ok, true);
  assert.equal(session.plan().placements.find((p) => p.subId === 'a').device, 'G1');
});

test('CLI plan --json 输出可解析报告且关键结论正确', () => {
  const r = spawnSync(node, ['desk.mjs', 'plan', '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.plan.ok, true);
  const byId = Object.fromEntries(report.plan.placements.map((p) => [p.subId, p]));
  assert.equal(byId.a.device, 'G1');
  assert.equal(byId.b.device, 'G2');
  assert.deepEqual(report.continuity.unrecoverable.map((u) => `${u.subId}:${u.beat}`).sort(), ['a:0', 'a:2']);
});

test('CLI demo 退出 0 并打印完整结论', () => {
  const r = spawnSync(node, ['desk.mjs', 'demo'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /演练结论/);
  assert.match(r.stdout, /明确拒绝/);
  assert.match(r.stdout, /rev2:4/);
});

test('CLI apply 冲突变更以退出码 2 结束并给出选项', () => {
  const r = spawnSync(node, ['desk.mjs', 'apply', 'examples/change-add-e.json'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 2);
  assert.match(r.stdout, /cache-overflow/);
  assert.match(r.stdout, /downgrade-to-summary|降级/);
  assert.match(r.stdout, /reject|拒绝/);
});

test('CLI replay --decode 列出 6 个信封', () => {
  const r = spawnSync(node, ['desk.mjs', 'replay', '--decode'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /TCP 连接 0: 3 分片 \/ 358 字节 \/ 3 信封/);
  assert.match(r.stdout, /TCP 连接 1: 3 分片 \/ 317 字节 \/ 3 信封/);
});
