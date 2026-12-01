// 项目库入口：对外导出领域模型、证据接入、规划、接续与台席会话 API。
// CLI 见 desk.mjs；端到端演练见 drill.mjs。

export * from './domain.mjs';
export * from './evidence.mjs';
export * from './planner.mjs';
export * from './continuity.mjs';
export * from './wire-feed.mjs';
export { DeskSession, DEFAULT_FIXTURES, ROOT_DIR } from './session.mjs';
export { renderReport, renderImpact, renderContinuity, renderLedger, renderIngestion, BEAT_LABELS } from './render.mjs';
export { runDrill } from './drill.mjs';
