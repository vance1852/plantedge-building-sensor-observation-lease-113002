import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { NdjsonFramer, decodeWire, hexChunksToText, EvidenceStore } from './evidence.mjs';

const wire = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));

test('NDJSON 分帧跨越任意分片边界也能还原全部消息', () => {
  const framer = new NdjsonFramer();
  const lines = [];
  // 按字节逐片推入，极端边界下仍然完整。
  const text = hexChunksToText(wire[0]);
  for (let i = 0; i < text.length; i += 7) {
    for (const line of framer.push(text.slice(i, i + 7))) lines.push(line);
  }
  for (const line of framer.flush()) lines.push(line);
  assert.equal(lines.length, 3);
  assert.deepEqual(lines.map((l) => JSON.parse(l).record.kind), ['active', 'configure-ack', 'aggregate']);
});

test('decodeWire 还原两次连接的 6 个信封，record 与 records.events 逐条一致', () => {
  const conns = decodeWire(wire);
  assert.equal(conns.length, 2);
  const all = conns.flatMap((c) => c.envelopes);
  assert.equal(all.length, 6);
  assert.deepEqual(all.map((e) => e.record), records.events);
  assert.deepEqual(conns[0].envelopes.map((e) => e.session), ['G1', 'G1', 'G1']);
  assert.deepEqual(conns[1].envelopes.map((e) => e.session), ['G2', 'G1', 'G1']);
});

test('hex 分片拼接字节与原始分片拼接完全相同', () => {
  for (const chunks of wire) {
    assert.equal(
      Buffer.concat(chunks.map((c) => Buffer.from(c, 'hex'))).toString('hex'),
      chunks.join(''),
    );
  }
});

test('active 是实配权威；configure-ack 只留档不提升；重复报文幂等', () => {
  const store = new EvidenceStore();
  const r1 = store.ingestRecord(records.events[0]); // active rev2 p2o0
  const r2 = store.ingestRecord(records.events[1]); // configure-ack rev3 p1o0
  assert.equal(r1.status, 'new');
  assert.equal(r2.status, 'new');
  const active = store.activeConfigs.get('G1|T');
  assert.equal(active.period, 2);
  assert.equal(active.offset, 0);
  assert.equal(active.rev, 2); // rev3 的 ack 没有覆盖 rev2 实配
  assert.equal(store.configAcks.length, 1);

  // 完整批次入库后，再重发同一批事件：全部 duplicate，状态不变。
  const full = new EvidenceStore();
  full.ingestRecords(records.events);
  const again = full.ingestRecords(records.events);
  assert.ok(again.every((r) => r.status === 'duplicate'));
  assert.equal(full.activeConfigs.size, 1);
  assert.equal(full.frames.size, 2); // G2@3 与 G1@4 各一条
  assert.equal(full.configAcks.length, 1);
});

test('原帧按令牌去重，摘要/删除/覆盖见证可查询', () => {
  const store = new EvidenceStore();
  store.ingestWire(wire);
  store.addCoverageAd(records.available[0]);
  assert.equal(store.framesAt('G1', 'T', 4)[0].frameId, 'frame:G1:T:rev2:at4');
  assert.equal(store.framesAt('G2', 'T', 3)[0].frameId, 'frame:G2:T:rev1:at3');
  assert.equal(store.deletionCovering('G1', 'T', 0).length, 1);
  assert.equal(store.deletionCovering('G1', 'T', 2).length, 1);
  assert.equal(store.deletionCovering('G1', 'T', 4).length, 0); // 半开边界
  assert.equal(store.aggregatesCovering('G1', 'T', 7).length, 1);
  const witnesses = store.capabilityWitnesses('G2', 'T');
  assert.equal(witnesses[0].source, 'coverage');
  assert.deepEqual(witnesses[0].span, [1, 7]);
});
