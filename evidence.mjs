// 设备报文接入：NDJSON 分帧（分片边界没有消息含义）、wire 夹具解码、
// 以及只增不改的证据库（实配 / 原帧 / 摘要 / 删除范围 / 覆盖见证）。

import { createHash } from 'node:crypto';
import { contains, frameId } from './domain.mjs';

/**
 * 增量 NDJSON 分帧器。
 * 多次 push 任意字节/字符串分片，返回本次已经完整的行（不含换行）。
 * 末尾残留用 flush() 取出。
 */
export class NdjsonFramer {
  constructor() {
    this.pending = '';
    this.totalLines = 0;
  }

  push(chunk) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    this.pending += text;
    const lines = [];
    let nl;
    while ((nl = this.pending.indexOf('\n')) !== -1) {
      const line = this.pending.slice(0, nl);
      this.pending = this.pending.slice(nl + 1);
      if (line.trim()) {
        lines.push(line);
        this.totalLines += 1;
      }
    }
    return lines;
  }

  flush() {
    const rest = this.pending.trim();
    this.pending = '';
    if (rest) {
      this.totalLines += 1;
      return [rest];
    }
    return [];
  }
}

/** 把 wire.json 的一个 TCP 连接分片（hex 字符串数组）拼成 UTF-8 文本。 */
export function hexChunksToText(chunks) {
  return Buffer.concat(chunks.map((hex) => Buffer.from(hex, 'hex'))).toString('utf8');
}

/** 解析一行 NDJSON 为报文信封。 */
export function parseEnvelopeLine(line, meta = {}) {
  const env = JSON.parse(line);
  if (!env || typeof env !== 'object' || !env.record || typeof env.record !== 'object') {
    throw new Error(`非法报文信封: ${line.slice(0, 80)}`);
  }
  return { channel: env.channel ?? null, session: env.session ?? null, record: env.record, ...meta };
}

/**
 * 解码 fixtures/wire.json：两次 TCP 连接 → 每条连接上的信封列表。
 * 不做任何传输，只做字节拼接与分帧，供离线核对与库内接入使用。
 */
export function decodeWire(wire) {
  const connections = (Array.isArray(wire) ? wire : wire.sessions).map((chunks, index) => {
    const text = hexChunksToText(chunks);
    const framer = new NdjsonFramer();
    const envelopes = [];
    for (const line of framer.push(Buffer.from(text, 'utf8'))) {
      envelopes.push(parseEnvelopeLine(line, { connection: index }));
    }
    for (const line of framer.flush()) envelopes.push(parseEnvelopeLine(line, { connection: index }));
    return {
      index,
      chunkCount: chunks.length,
      byteLength: Buffer.concat(chunks.map((c) => Buffer.from(c, 'hex'))).length,
      text,
      envelopes,
    };
  });
  return connections;
}

function recordDedupKey(r) {
  const span = Array.isArray(r.span) ? `[${r.span.join(',')}]` : '';
  const grid = r.period != null ? `p${r.period}o${r.offset ?? ''}` : '';
  const at = r.at != null ? `@${r.at}` : '';
  return [r.kind, r.device, r.point ?? '', `rev${r.rev ?? ''}`, span, grid, at].join('|');
}

/**
 * 证据库。所有设备记录经 ingest* 进入；重复重发幂等。
 * 已签发的原帧依据在 DeliveryLedger 侧不可改写（见 continuity.mjs）。
 */
export class EvidenceStore {
  constructor() {
    /** @type {Map<string, object>} key `${device}|${point}` → 最新 active 实配 */
    this.activeConfigs = new Map();
    /** @type {object[]} configure-ack 记录（永不提升为实配） */
    this.configAcks = [];
    /** @type {Map<string, object>} frameId → 原帧证据 */
    this.frames = new Map();
    /** @type {object[]} aggregate 摘要见证 */
    this.aggregates = [];
    /** @type {object[]} deleted 删除范围（墓碑） */
    this.deletions = [];
    /** @type {object[]} available 覆盖见证 */
    this.coverageAds = [];
    /** @type {object[]} 全部入库信封/记录的流水（含重复标记） */
    this.ingestLog = [];
    this._seen = new Set();
    this._seq = 0;
  }

  /** 加入一条覆盖见证（records.available）。 */
  addCoverageAd(ad) {
    this.coverageAds.push({ ...ad });
    return this.coverageAds.length - 1;
  }

  /** 按 (device,point,at) 查原帧；同一时刻可能有多个 rev 代次。 */
  framesAt(device, point, at) {
    const out = [];
    for (const f of this.frames.values()) {
      if (f.device === device && f.point === point && f.at === at) out.push(f);
    }
    return out.sort((a, b) => a.rev - b.rev || a.seq - b.seq);
  }

  /** 某设备/测点上覆盖时刻 t 的删除范围。 */
  deletionCovering(device, point, t) {
    return this.deletions.filter(
      (d) => d.device === device && d.point === point && contains(d.span, t),
    );
  }

  /** 覆盖时刻 t 的摘要见证。 */
  aggregatesCovering(device, point, t) {
    return this.aggregates.filter(
      (a) => a.device === device && a.point === point && contains(a.span, t),
    );
  }

  /** 某设备/测点的全部覆盖见证（含 active 与 available），用于网格匹配。 */
  capabilityWitnesses(device, point) {
    const out = [];
    const active = this.activeConfigs.get(`${device}|${point}`);
    if (active) {
      out.push({
        device,
        point,
        period: active.period,
        offset: active.offset,
        rev: active.rev,
        source: 'active',
        span: null,
        record: active,
      });
    }
    for (const ad of this.coverageAds) {
      if (ad.device === device && ad.point === point) {
        out.push({
          device,
          point,
          period: ad.period,
          offset: ad.offset,
          rev: ad.rev ?? null,
          source: 'coverage',
          span: ad.span,
          record: ad,
        });
      }
    }
    return out;
  }

  /**
   * 接入一条裸 record（records.json events 或设备报文里的 record）。
   * 返回 { status: 'new'|'duplicate'|'ignored', kind, ... }。
   */
  ingestRecord(record, meta = {}) {
    if (!record || typeof record !== 'object' || !record.kind) {
      throw new Error(`无法接入缺少 kind 的记录: ${JSON.stringify(record).slice(0, 120)}`);
    }
    const key = recordDedupKey(record);
    const duplicate = this._seen.has(key);
    const seq = this._seq++;
    const entry = { seq, key, record, meta: { ...meta, seq } };
    this.ingestLog.push({ seq, kind: record.kind, key, duplicate, meta });

    if (duplicate) return { status: 'duplicate', kind: record.kind, seq };
    this._seen.add(key);

    switch (record.kind) {
      case 'active': {
        // active 是设备实配的唯一权威；同键后到的 active 代次覆盖当前实配。
        this.activeConfigs.set(`${record.device}|${record.point}`, { ...record, seq });
        return { status: 'new', kind: 'active', seq };
      }
      case 'configure-ack': {
        // 约定：configure-ack 不是支持代次。只留档，绝不写入 activeConfigs。
        this.configAcks.push({ ...record, seq });
        return { status: 'new', kind: 'configure-ack', seq, note: 'configure-ack 不作为设备实配，需 active 确认' };
      }
      case 'frame': {
        const id = frameId(record.device, record.point, record.rev, record.at);
        if (this.frames.has(id)) {
          return { status: 'duplicate', kind: 'frame', seq, frameId: id };
        }
        this.frames.set(id, { ...record, frameId: id, seq, sourceSession: meta.session ?? null });
        return { status: 'new', kind: 'frame', seq, frameId: id };
      }
      case 'aggregate': {
        this.aggregates.push({ ...record, seq });
        return { status: 'new', kind: 'aggregate', seq, note: '摘要无原帧，不可逆推拍点' };
      }
      case 'deleted': {
        this.deletions.push({ ...record, seq });
        return { status: 'new', kind: 'deleted', seq };
      }
      default:
        return { status: 'ignored', kind: record.kind, seq };
    }
  }

  /** 接入一个完整信封 {channel,session,record}。 */
  ingestEnvelope(env, extra = {}) {
    return this.ingestRecord(env.record, {
      channel: env.channel ?? null,
      session: env.session ?? null,
      connection: extra.connection ?? null,
    });
  }

  /** 批量接入裸记录。 */
  ingestRecords(records, meta = {}) {
    const results = [];
    for (const r of records) results.push(this.ingestRecord(r, meta));
    return results;
  }

  /** 直接解码并接入 wire.json（不经 TCP）。 */
  ingestWire(wire) {
    const conns = decodeWire(wire);
    const results = [];
    for (const conn of conns) {
      for (const env of conn.envelopes) {
        results.push(this.ingestEnvelope(env, { connection: conn.index }));
      }
    }
    return { connections: conns.length, envelopes: conns.reduce((n, c) => n + c.envelopes.length, 0), results };
  }

  /** 证据库内容指纹（用于报告/测试）。 */
  fingerprint() {
    const h = createHash('sha256');
    h.update(JSON.stringify({
      active: [...this.activeConfigs.entries()],
      acks: this.configAcks.map((r) => r.key ?? r),
      frames: [...this.frames.keys()].sort(),
      aggregates: this.aggregates.map((a) => [a.device, a.point, a.rev, a.span]),
      deletions: this.deletions.map((d) => [d.device, d.point, d.rev, d.span]),
      coverage: this.coverageAds.map((c) => [c.device, c.point, c.period, c.offset, c.span]),
    }));
    return h.digest('hex').slice(0, 16);
  }
}
