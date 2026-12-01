import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { replayWireOverLoopback, startNdjsonServer, consumeNdjsonStream } from './wire-feed.mjs';
import { EvidenceStore } from './evidence.mjs';

const wire = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));

test('replayWireOverLoopback 经真实回环 TCP 收到全部 6 个信封并可喂入证据库', async () => {
  const store = new EvidenceStore();
  const seen = [];
  const summary = await replayWireOverLoopback(wire, (env, meta) => {
    seen.push({ env, meta });
    store.ingestEnvelope(env, meta);
  });
  assert.equal(summary.connections, 2);
  assert.equal(summary.envelopes, 6);
  assert.equal(seen.length, 6);
  assert.deepEqual(seen.map((x) => x.meta.connection), [0, 0, 0, 1, 1, 1]);
  // 与直接解码一致：证据库状态正确。
  assert.equal(store.activeConfigs.get('G1|T').period, 2);
  assert.equal(store.frames.size, 2);
  assert.equal(store.aggregates.length, 1);
  assert.equal(store.deletions.length, 1);
  assert.equal(store.configAcks.length, 1);
});

test('NDJSON 服务器 + 流式客户端跨包读取记录', async () => {
  const records = [
    { channel: 'events', session: 'S1', record: { device: 'G1', kind: 'active', rev: 1, point: 'T', period: 1, offset: 0 } },
    { channel: 'events', session: 'S1', record: { device: 'G1', kind: 'frame', rev: 1, point: 'T', at: 2 } },
  ];
  const server = await startNdjsonServer(records);
  try {
    const got = [];
    await consumeNdjsonStream({ host: '127.0.0.1', port: server.port, onEnvelope: async (env) => got.push(env) });
    assert.equal(got.length, 2);
    assert.equal(got[1].record.at, 2);
  } finally {
    await server.close();
  }
});

test('解码文本的 UTF-8 字节与夹具 hex 拼接逐字节相同', async () => {
  const { decodeWire } = await import('./evidence.mjs');
  const conns = decodeWire(wire);
  for (const c of conns) {
    assert.equal(Buffer.from(c.text, 'utf8').toString('hex'), wire[c.index].join(''));
    assert.equal(c.byteLength, Buffer.from(wire[c.index].join(''), 'hex').length);
  }
});
