// 真实 TCP 回环接入：把 fixtures/wire.json 的两次连接分片按原样字节重放，
// 客户端侧用 NdjsonFramer 跨分片拼帧、解析 NDJSON 信封并回调。
// 与 wire.test.mjs 的中继方式一致：服务端按连接顺序取 sessions[index]，
// 分片边界没有消息含义，因此解析必须在拼接/增量分帧之后进行。

import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { NdjsonFramer, parseEnvelopeLine } from './evidence.mjs';

/**
 * 通过回环 TCP 重放 wire 夹具。
 * @param {Array<Array<string>>|{sessions:Array<Array<string>>}} wire
 * @param {(env:object, meta:{connection:number})=>void} [onEnvelope]
 * @param {{host?:string, port?:number}} [opts]
 * @returns {Promise<{connections:number, envelopes:number, perConnection:Array}>}
 */
export async function replayWireOverLoopback(wire, onEnvelope = null, opts = {}) {
  const sessions = Array.isArray(wire) ? wire : wire.sessions;
  const host = opts.host ?? '127.0.0.1';
  let served = 0;

  const server = createServer((socket) => {
    const chunks = sessions[served];
    const connectionIndex = served;
    served += 1;
    if (!chunks) {
      socket.end();
      return;
    }
    // 原样重放每个 hex 分片对应的字节；分片数量与边界都保持夹具原貌。
    for (const hex of chunks) socket.write(Buffer.from(hex, 'hex'));
    socket.end();
    socket.on('error', () => {});
    void connectionIndex;
  });
  server.on('error', (err) => {
    throw err;
  });

  await new Promise((resolve, reject) => {
    server.listen({ host, port: opts.port ?? 0 }, () => resolve());
    server.once('error', reject);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  const perConnection = [];
  let totalEnvelopes = 0;
  try {
    for (let i = 0; i < sessions.length; i += 1) {
      const client = connect({ host, port });
      client.on('error', () => {});
      const framer = new NdjsonFramer();
      const envelopes = [];
      const handleLine = (line) => {
        const env = parseEnvelopeLine(line, { connection: i });
        envelopes.push(env);
        totalEnvelopes += 1;
        if (onEnvelope) onEnvelope(env, { connection: i });
      };
      for await (const chunk of client) {
        for (const line of framer.push(chunk)) handleLine(line);
      }
      for (const line of framer.flush()) handleLine(line);
      perConnection.push({ connection: i, envelopes });
    }
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
  return { connections: sessions.length, envelopes: totalEnvelopes, perConnection };
}

/**
 * 启动一个本地设备报文服务器：把给定 NDJSON 记录数组按行写出，
 * 供 CLI/测试以真实 TCP 方式接入 DeskSession。
 * 返回 { port, close }。
 */
export function startNdjsonServer(records, { host = '127.0.0.1', port = 0, envelopes = null } = {}) {
  const lines = (envelopes ?? records).map((r) => JSON.stringify(r)).join('\n') + '\n';
  const server = createServer((socket) => {
    socket.write(lines);
    socket.end();
    socket.on('error', () => {});
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port }, () => {
      const addr = server.address();
      resolve({
        port: typeof addr === 'object' && addr ? addr.port : 0,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

/** 作为 TCP 客户端读取 NDJSON 流并把信封交给回调（持续型接入的基础件）。 */
export async function consumeNdjsonStream({ host, port, onEnvelope, signal }) {
  const client = connect({ host, port });
  const framer = new NdjsonFramer();
  client.on('error', (err) => {
    if (err.code !== 'ECONNRESET') throw err;
  });
  if (signal) signal.addEventListener('abort', () => client.destroy(), { once: true });
  try {
    for await (const chunk of client) {
      for (const line of framer.push(chunk)) {
        await onEnvelope?.(parseEnvelopeLine(line));
      }
    }
    for (const line of framer.flush()) await onEnvelope?.(parseEnvelopeLine(line));
  } finally {
    client.destroy();
  }
}

export { once };
