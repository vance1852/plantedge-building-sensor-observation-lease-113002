// 台席会话：把已校验的 fixtures 资料、报文证据库、分配规划、接续分析与
// 签收台账串成一个可连续办理的本地会话。值班员可以反复换订阅/测点/能力，
// 每次变更都给出前后影响；被明确拒绝的订阅不进入在办集合。

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readInput } from './input.mjs';
import { EvidenceStore } from './evidence.mjs';
import { buildWorld, planSubscriptions } from './planner.mjs';
import {
  DeliveryLedger,
  analyzeContinuity,
  deliverReady,
} from './continuity.mjs';
import { normalizeSubscription } from './domain.mjs';
import { replayWireOverLoopback } from './wire-feed.mjs';

export const ROOT_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_FIXTURES = join(ROOT_DIR, 'fixtures');

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export class DeskSession {
  /**
   * @param {object} records fixtures/records.json 解析结果（已通过 manifest 校验）
   * @param {{now?: number}} [opts]
   */
  constructor(records, { now = 8 } = {}) {
    this.records = records;
    this.gateways = cloneJson(records.gateway ?? {});
    this.subs = (records.subs ?? []).map(normalizeSubscription);
    this.rejected = new Map(); // subId → { reason, at }
    this.store = new EvidenceStore();
    for (const ad of records.available ?? []) this.store.addCoverageAd(ad);
    this.store.ingestRecords(records.events ?? []);
    this.ledger = new DeliveryLedger(records.consumers ?? []);
    this.now = now;
    this.changeLog = [];
    this.decisions = [];
    this.capabilityOverrides = [];
    this.wireReplay = null;
  }

  /** 经 manifest 校验读取资料并建会话。 */
  static async load(folder = DEFAULT_FIXTURES, opts = {}) {
    const { records } = await readInput(folder);
    return new DeskSession(records, opts);
  }

  /** 读取 fixtures/wire.json（不经过 manifest，它是报文夹具）。 */
  static async readWireFixture(folder = DEFAULT_FIXTURES) {
    return JSON.parse(await readFile(join(folder, 'wire.json'), 'utf8'));
  }

  // ---- 接入 ---------------------------------------------------------------

  ingestRecords(records, meta = {}) {
    const results = this.store.ingestRecords(records, meta);
    this._reconcileCapabilities();
    return results;
  }

  ingestEnvelope(env, meta = {}) {
    const r = this.store.ingestEnvelope(env, meta);
    this._reconcileCapabilities();
    return r;
  }

  /** 直接解码接入 wire.json（离线库内路径）。 */
  ingestWire(wire) {
    const r = this.store.ingestWire(wire);
    this._reconcileCapabilities();
    return r;
  }

  /** 经回环 TCP 原样重放 wire.json 并接入本会话（真实传输路径）。 */
  async replayWireOverLoopback(wire = null) {
    const payload = wire ?? await DeskSession.readWireFixture();
    const summary = await replayWireOverLoopback(payload, (env, meta) => {
      this.store.ingestEnvelope(env, meta);
    });
    this._reconcileCapabilities();
    const ingestCounts = { new: 0, duplicate: 0 };
    for (const log of this.store.ingestLog.slice(-summary.envelopes)) {
      ingestCounts[log.duplicate ? 'duplicate' : 'new'] += 1;
    }
    this.wireReplay = { ...summary, ingestCounts };
    return this.wireReplay;
  }

  /**
   * 设备 active 实配到达后，把对应的拟议能力变更确认为实配；
   * configure-ack 不会走到这里（它不写 activeConfigs）。
   */
  _reconcileCapabilities() {
    for (const ov of this.capabilityOverrides) {
      const active = this.store.activeConfigs.get(`${ov.device}|${ov.point}`);
      if (active && (ov.status === 'proposed' || ov.status === 'active')) {
        ov.period = active.period;
        ov.offset = active.offset;
        ov.rev = active.rev;
        ov.status = 'active';
        ov.confirmedBy = 'active';
      }
    }
  }

  // ---- 查询 ---------------------------------------------------------------

  /** 在办订阅：未被台席明确拒绝的订阅。 */
  admittedSubs() {
    return this.subs.filter((s) => !this.rejected.has(s.id));
  }

  world() {
    return buildWorld({ gateway: this.gateways }, this.store, this.capabilityOverrides);
  }

  plan(subs = this.admittedSubs()) {
    return planSubscriptions(this.world(), subs);
  }

  continuity(now = this.now, plan = this.plan()) {
    return analyzeContinuity({
      subs: this.admittedSubs(),
      plan,
      store: this.store,
      world: this.world(),
      ledger: this.ledger,
      now,
    });
  }

  advanceTo(now) {
    this.now = now;
    return this.now;
  }

  /** 投递所有“库内有原帧且本订阅未签收”的拍点，返回签收回执。 */
  deliverWitnessed({ deliveredAt = null } = {}) {
    const analysis = this.continuity();
    return deliverReady(analysis, this.ledger, { deliveredAt: deliveredAt ?? this.now });
  }

  /** 台席明确拒绝某个订阅（处置选项中的 reject 落地）。 */
  rejectSub(subId, reason) {
    if (!this.subs.some((s) => s.id === subId)) throw new Error(`未知订阅 ${subId}`);
    this.rejected.set(subId, { reason, at: this.now });
    this.decisions.push({ at: this.now, kind: 'reject', target: subId, reason });
    return { rejected: subId, reason };
  }

  recordDecision(decision) {
    this.decisions.push({ at: this.now, ...decision });
    return this.decisions[this.decisions.length - 1];
  }

  // ---- 变更与影响 ----------------------------------------------------------

  /**
   * 应用一组值班员变更并返回影响报告。
   * change 支持：
   *   subs: 完整替换订阅集；addSubs/updateSubs/removeSubs: 增量；
   *   gateways: { [id]: {slots?, retain?, points?} } 合并网关资料；
   *   capabilities: [{device,point,period,offset,status?}] 采样能力变更（拟议）；
   *   ingest: 变更同时到达的设备记录（如确认用 active）；
   *   now: 变更后的处理水位。
   */
  applyChange(change = {}, meta = {}) {
    const label = meta.label ?? change.label ?? `变更#${this.changeLog.length + 1}`;
    const beforePlan = this.plan();
    const beforeKeys = this._lossKeys(this.continuity(this.now, beforePlan));

    if (change.now != null) this.now = change.now;

    if (change.gateways) {
      for (const [id, patch] of Object.entries(change.gateways)) {
        const cur = this.gateways[id] ?? { slots: 0, retain: 0, points: [] };
        this.gateways[id] = {
          slots: patch.slots ?? cur.slots,
          retain: patch.retain ?? cur.retain,
          points: patch.points ?? cur.points,
        };
      }
    }

    const beforeIds = new Set(this.subs.map((s) => s.id));
    if (Array.isArray(change.subs)) {
      this.subs = change.subs.map(normalizeSubscription);
    } else {
      if (Array.isArray(change.removeSubs)) {
        const rm = new Set(change.removeSubs);
        this.subs = this.subs.filter((s) => !rm.has(s.id));
        for (const id of rm) this.rejected.delete(id);
      }
      if (Array.isArray(change.addSubs)) {
        for (const s of change.addSubs) this.subs.push(normalizeSubscription(s));
      }
      if (Array.isArray(change.updateSubs)) {
        for (const u of change.updateSubs) {
          const i = this.subs.findIndex((s) => s.id === u.id);
          if (i >= 0) this.subs[i] = normalizeSubscription({ ...this.subs[i], ...u });
          else this.subs.push(normalizeSubscription(u));
        }
      }
    }

    if (Array.isArray(change.capabilities)) {
      for (const cap of change.capabilities) {
        const key = `${cap.device}|${cap.point}`;
        const existing = this.capabilityOverrides.find((o) => `${o.device}|${o.point}` === key);
        const next = { status: 'proposed', rev: null, span: null, ...cap };
        if (existing) Object.assign(existing, next);
        else this.capabilityOverrides.push(next);
      }
    }

    let ingestResults = null;
    if (Array.isArray(change.ingest)) {
      ingestResults = this.ingestRecords(change.ingest);
    }
    this._reconcileCapabilities();

    const afterPlan = this.plan();
    const afterContinuity = this.continuity(this.now, afterPlan);
    const afterKeys = this._lossKeys(afterContinuity);

    const afterIds = new Set(this.admittedSubs().map((s) => s.id));
    const placementByIdBefore = new Map(beforePlan.placements.map((p) => [p.subId, p]));
    const placementChanges = [];
    for (const p of afterPlan.placements) {
      const b = placementByIdBefore.get(p.subId);
      if (!b) {
        placementChanges.push({ subId: p.subId, change: 'added', after: this._placementBrief(p) });
      } else if (
        b.device !== p.device
        || b.groupId !== p.groupId
        || b.grid?.period !== p.grid?.period
        || b.grid?.offset !== p.grid?.offset
      ) {
        placementChanges.push({
          subId: p.subId,
          change: 'moved',
          before: this._placementBrief(b),
          after: this._placementBrief(p),
        });
      } else if (b.feasible !== p.feasible) {
        placementChanges.push({
          subId: p.subId,
          change: 'feasibility',
          device: p.device,
          feasibleBefore: b.feasible,
          feasibleAfter: p.feasible,
        });
      }
    }
    for (const id of beforeIds) {
      if (!afterIds.has(id) && !this.subs.some((s) => s.id === id)) {
        placementChanges.push({ subId: id, change: 'removed' });
      }
    }

    const issueKey = (i) => `${i.code}:${i.subId ?? ''}:${i.device ?? ''}`;
    const beforeIssues = new Set(beforePlan.issues.map(issueKey));
    const afterIssues = new Set(afterPlan.issues.map(issueKey));
    const impact = {
      seq: this.changeLog.length + 1,
      label,
      at: this.now,
      subsBefore: [...beforeIds],
      subsAfter: this.subs.map((s) => s.id),
      rejectedAfter: [...this.rejected.keys()],
      placementChanges,
      resourceBefore: this._gatewayBrief(beforePlan),
      resourceAfter: this._gatewayBrief(afterPlan),
      issuesResolved: [...beforeIssues].filter((k) => !afterIssues.has(k)),
      issuesNew: [...afterIssues].filter((k) => !beforeIssues.has(k)),
      advisories: afterPlan.advisories,
      planOk: afterPlan.ok,
      unrecoverableNew: [...afterKeys].filter((k) => !beforeKeys.has(k)),
      unrecoverableStill: [...afterKeys].filter((k) => beforeKeys.has(k)),
      ingestResults,
      decisions: [],
    };
    this.changeLog.push(impact);
    return impact;
  }

  _lossKeys(analysis) {
    return new Set(analysis.unrecoverable.map((u) => `${u.subId}|${u.beat}|${u.reason.split(' ')[0]}`));
  }

  _placementBrief(p) {
    return {
      device: p.device,
      groupId: p.groupId,
      grid: p.grid ? { ...p.grid } : null,
      feasible: p.feasible,
      kind: p.kind,
      shared: p.shared,
      groupSubs: p.groupSubs ?? [],
      capabilityStatus: p.capabilityStatus ?? null,
    };
  }

  _gatewayBrief(plan) {
    return Object.fromEntries(Object.entries(plan.gateways).map(([id, u]) => [
      id,
      { slotsUsed: u.slotsUsed, slotsTotal: u.slotsTotal, cacheUsed: u.cacheUsed, cacheTotal: u.cacheTotal },
    ]));
  }

  // ---- 完整报告（JSON 安全） ----------------------------------------------

  report() {
    const plan = this.plan();
    const continuity = this.continuity(this.now, plan);
    return {
      scenario: {
        now: this.now,
        fixtures: DEFAULT_FIXTURES,
        program: this.records.program ?? null,
      },
      gateways: cloneJson(this.gateways),
      subs: this.admittedSubs().map((s) => ({ ...s })),
      rejected: Object.fromEntries(this.rejected),
      ingestion: {
        activeConfigs: Object.fromEntries(
          [...this.store.activeConfigs.entries()].map(([k, v]) => [k, { rev: v.rev, period: v.period, offset: v.offset, seq: v.seq }]),
        ),
        configureAcks: this.store.configAcks.map((r) => ({ rev: r.rev, point: r.point, period: r.period, offset: r.offset })),
        frames: [...this.store.frames.values()].map((f) => ({
          frameId: f.frameId, device: f.device, point: f.point, rev: f.rev, at: f.at,
        })),
        aggregates: this.store.aggregates.map((a) => ({ device: a.device, point: a.point, rev: a.rev, span: a.span })),
        deletions: this.store.deletions.map((d) => ({ device: d.device, point: d.point, rev: d.rev, span: d.span })),
        coverageAds: this.store.coverageAds.map((c) => ({ ...c })),
        wireReplay: this.wireReplay ? cloneJson({ ...this.wireReplay, perConnection: undefined }) : null,
      },
      plan: cloneJson(plan),
      continuity: cloneJson(continuity),
      ledger: this.ledger.toJSON(),
      decisions: [...this.decisions],
      changeLog: cloneJson(this.changeLog),
    };
  }
}
