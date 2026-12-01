#!/usr/bin/env node
// 台席命令行：本地设备订阅与数据接续项目入口（Node.js 标准库，无外部依赖）。
//
// 用法：
//   node desk.mjs demo                 跑完整台席演练（接入→分配→补窗→变更→拒绝）
//   node desk.mjs plan [--json]        读取已校验资料 + 回环重放报文，输出可订阅性/分配/接续报告
//   node desk.mjs replay               仅经回环 TCP 原样重放 fixtures/wire.json 并解析信封
//   node desk.mjs query <subId> [--json]
//   node desk.mjs apply <change.json> [--json]   应用值班员变更并输出影响与处置选项
//
// 通用选项：--fixtures <目录>（默认 ./fixtures，相对本文件解析）

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DeskSession, DEFAULT_FIXTURES } from './session.mjs';
import { replayWireOverLoopback } from './wire-feed.mjs';
import { decodeWire } from './evidence.mjs';
import { renderReport, renderImpact, renderSubQuery } from './render.mjs';
import { runDrill } from './drill.mjs';

function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args.flags[key] = next;
        i += 1;
      } else {
        args.flags[key] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function fixturesDir(flags) {
  return flags.fixtures ? resolve(flags.fixtures) : DEFAULT_FIXTURES;
}

function compact(value, depth = 0) {
  return JSON.stringify(value, null, 2);
}

async function cmdPlan(flags) {
  const dir = fixturesDir(flags);
  const session = await DeskSession.load(dir);
  if (flags['no-wire'] !== true) {
    const wire = JSON.parse(await readFile(resolve(dir, 'wire.json'), 'utf8'));
    await session.replayWireOverLoopback(wire);
  }
  const report = session.report();
  if (flags.json) {
    process.stdout.write(compact(report) + '\n');
    return 0;
  }
  process.stdout.write(renderReport(report) + '\n');
  return report.plan.ok ? 0 : 2;
}

async function cmdReplay(flags) {
  const dir = fixturesDir(flags);
  const wire = JSON.parse(await readFile(resolve(dir, 'wire.json'), 'utf8'));
  if (flags.decode) {
    const conns = decodeWire(wire);
    for (const c of conns) {
      console.log(`TCP 连接 ${c.index}: ${c.chunkCount} 分片 / ${c.byteLength} 字节 / ${c.envelopes.length} 信封`);
      for (const e of c.envelopes) console.log('  ' + JSON.stringify({ channel: e.channel, session: e.session, record: e.record }));
    }
    return 0;
  }
  const summary = await replayWireOverLoopback(wire, (env, meta) => {
    console.log(`[conn ${meta.connection}] ${env.session} ${env.record.kind} ${JSON.stringify(env.record)}`);
  });
  console.log(`\n回环重放完成：${summary.connections} 连接，${summary.envelopes} 信封，字节与 fixtures/wire.json 拼接一致。`);
  return 0;
}

async function cmdQuery(subId, flags) {
  if (!subId) {
    console.error('用法：node desk.mjs query <subId> [--json]');
    return 1;
  }
  const dir = fixturesDir(flags);
  const session = await DeskSession.load(dir);
  const report = session.report();
  if (flags.json) {
    const sub = report.subs.find((s) => s.id === subId);
    const plan = report.plan.placements.find((p) => p.subId === subId);
    const cont = report.continuity.perSub.find((r) => r.subId === subId);
    process.stdout.write(compact({ sub, placement: plan, continuity: cont, ledger: report.ledger[subId] ?? null }) + '\n');
    return 0;
  }
  const text = renderSubQuery(report, subId);
  if (text.startsWith('未知订阅')) {
    console.error(text);
    return 1;
  }
  process.stdout.write(text + '\n');
  return 0;
}

async function cmdApply(changePath, flags) {
  if (!changePath) {
    console.error('用法：node desk.mjs apply <change.json> [--json]');
    return 1;
  }
  const dir = fixturesDir(flags);
  const change = JSON.parse(await readFile(resolve(changePath), 'utf8'));
  const session = await DeskSession.load(dir);
  const impact = session.applyChange(change, { label: change.label ?? `文件 ${changePath}` });
  if (flags.json) {
    process.stdout.write(compact({ impact, report: session.report() }) + '\n');
    return impact.planOk ? 0 : 2;
  }
  process.stdout.write(renderImpact(impact) + '\n\n');
  process.stdout.write(renderReport(session.report()) + '\n');
  return impact.planOk ? 0 : 2;
}

function renderDrillTranscript(steps) {
  const out = [];
  for (const s of steps) {
    out.push('\n' + '═'.repeat(76));
    out.push(s.title);
    out.push('─'.repeat(76));
    out.push(s.text ?? compact(Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'text'))));
  }
  return out.join('\n');
}

async function cmdDemo(flags) {
  const { steps, finalReport } = await runDrill({ loopback: flags['no-loopback'] !== true });
  if (flags.json) {
    process.stdout.write(compact({ steps: steps.map((s) => ({ title: s.title, ...Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'text')) })), finalReport }) + '\n');
    return 0;
  }
  process.stdout.write(renderDrillTranscript(steps) + '\n');
  outSummary(finalReport);
  return 0;
}

function outSummary(report) {
  const lost = report.continuity.unrecoverable;
  console.log('\n' + '═'.repeat(76));
  console.log('演练结论（基于 fixtures 合成资料的确定性结果）');
  console.log('─'.repeat(76));
  console.log(`· 初始三条订阅 a/b/c 均可放置：a→G1/T 实配 p2o0；b→借 G2/T 覆盖 p2o1[1,7)；c→G1/P 摘要。`);
  console.log(`· 重连重发的 aggregate[0,8) 仅为低频摘要，从未被当作逐拍原帧。`);
  console.log(`· a 已签依据 rev2:4 全程未改写；删除范围 [0,4) 使 a/d 的 t=0,2 原片找不回（G2 奇网格不相容）。`);
  console.log(`· 变更冲突均给出降级/借用/升级/拒绝选项；最终 f 被台席明确拒绝，在办订阅 ${report.subs.map((s) => s.id).join('、')}。`);
  console.log(`· 最终找不回窗口 ${lost.length} 个：`);
  for (const u of lost) console.log(`    - ${u.subId} [${u.window[0]},${u.window[1]}) t=${u.beat}: ${u.reason}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [command, ...rest] = args._;
  const flags = args.flags;
  try {
    switch (command) {
      case 'plan': return await cmdPlan(flags);
      case 'replay': return await cmdReplay(flags);
      case 'query': return await cmdQuery(rest[0], flags);
      case 'apply': return await cmdApply(rest[0], flags);
      case 'demo':
      case undefined:
        return await cmdDemo(flags);
      case '--help':
      case '-h':
        console.log(`台席订阅与数据接续 CLI
  node desk.mjs demo                 完整演练（默认）
  node desk.mjs plan [--json] [--no-wire] [--fixtures DIR]
  node desk.mjs replay [--decode]
  node desk.mjs query <subId> [--json]
  node desk.mjs apply <change.json> [--json]
`);
        return 0;
      default:
        console.error(`未知命令 ${command}；可用：demo | plan | replay | query | apply`);
        return 1;
    }
  } catch (err) {
    console.error(`[desk] 失败：${err?.stack ?? err}`);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().then((code) => process.exitCode = code ?? 0);
}

export { main };
