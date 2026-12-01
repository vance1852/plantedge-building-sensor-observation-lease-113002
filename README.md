# 工厂分区遥测订阅的精度分配与缺段修复

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

period 为每点间隔。offset 为窗口相位。span 半开。aggregate 无原帧，frame 标识原帧，configure-ack 不是支持代次，active 是设备实配。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入及回环通信，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。

---

# 台席订阅分配与数据接续项目（实现）

在上述交换约定之上，本仓库实现了一个零依赖的 Node.js（ESM，`.mjs`）本地系统：
把老厂房测点订阅分配到 G1/G2 边缘网关的有限源槽与原片缓存，决定哪些订阅共用一份
采集、哪些必须分开；接入真实配置反馈、原帧、摘要与删除范围；掉线重连后以**内容见证**
（原帧/摘要/删除）与**覆盖见证**（active/available）判定看板窗能否补齐，并在值班员
反复更换测点、采样能力与订阅时给出可订阅性、变更影响和找不回的窗口。

## 快速开始

```bash
node --test                 # 全部 40 个测试（含原有输入/回环测试）
node input.mjs              # 原有：已校验资料摘要
node desk.mjs demo          # 完整台席演练（中文报告，约 8 个办理步骤）
node desk.mjs plan          # 读取校验资料 + 回环重放 wire，输出完整台席报告
node desk.mjs plan --json   # 机器可读报告（退出码 0=全部可放置，2=存在阻断冲突）
node desk.mjs replay --decode
node desk.mjs query b       # 单订阅视图（加 --json 输出结构化数据）
node desk.mjs apply examples/change-add-e.json          # 应用变更并输出影响/选项（冲突时退出码 2）
node desk.mjs apply examples/change-upgrade-g1-p1.json  # 能力升级 + active 确认
node drill.mjs             # 同一条演练路径的纯文本全文
npm test / npm run demo / npm run plan
```

`desk.mjs` 所有命令都接受 `--fixtures <目录>`（默认按模块位置解析到 `./fixtures`）。

## 领域约定（实现口径）

- 时间为整数刻度；区间一律半开 `[start, end)`（与夹具一致）。
- `period` = 每点间隔（精度要求：越小越高）；`offset` = 窗口相位/时间原点。
  网格瞬间 `t = offset + k*period`。同周期不同 offset 是不同网格（a=偶拍 0,2,4…，b=奇拍 1,3,5…）。
- 需原片订阅（`raw:true`）的承诺保留窗为 `[offset, offset+horizon)`：
  - a：`[0,8)`，拍点 0,2,4,6 —— 与 G1 `aggregate` 跨度 `[0,8]` 同宽；
  - b：`[1,7)`，拍点 1,3,5 —— 与 G2 `available` 覆盖 `{p2,o1,span:[1,7]}` 精确重合；
  - c：`[0,10)`，p4 网格 0,4,8，仅摘要。
- 精度不可逆：源网格 `(ps,os)` 能服务订阅 `(p,o)` 当且仅当 `p % ps === 0` 且
  `(o-os) mod ps === 0`（细源降采样/抽拍）。**低频 aggregate 只有区间统计，不含原帧，
  任何代码路径都不能从摘要构造或投递逐拍原帧。**
- 配置权威性：只有 `kind:"active"` 是设备实配；`kind:"configure-ack"`（夹具中 rev3
  请求 p1o0）只留档，**不**写入实配、不参与规划。夹具里 G1/T 实配始终是 active rev2
  的 p2o0——这正是“重连先来一段低频统计、新开高精度订阅不能误以为收到每一拍”的陷阱。
- 证据分级：`frame`（原帧内容，令牌 `rev<rev>:<at>`，全限定 `frame:<dev>:<point>:rev<r>:at<t>`）
  > `active`/`coverage`（配置与覆盖见证）> `aggregate`（摘要）；`deleted` 是删除墓碑；
  `configure-ack` 不是代次。

## 夹具实例的确定性结论（测试逐条锁定）

| 订阅 | 需求 | 放置 | 依据 | 接续结论（now=8） |
|---|---|---|---|---|
| a | T p2o0 h8 原片 | **G1/T**（active rev2 p2o0，独占） | 已签 `rev2:4`（台账种子，不可改写） | t4 已签收；t6 有覆盖可补原片；**t0/t2 落在删除 [0,4) 且 G2 奇网格不相容 → 永久找不回** |
| b | T p2o1 h6 原片 | **借 G2/T**（coverage p2o1 [1,7)，独占） | G2 原帧 `rev1:3` | t3 有原帧可立即送；t1/t5 有覆盖可发补窗；无删除、无丢失 |
| c | P p4o0 h10 摘要 | **G1/P**（P 仅 G1，清单在册） | 暂无 P 报文 | 可订阅（低精度摘要），数据等待来报 |

资源核算：G1 `slots=2,retain=12` → 槽 2/2（T、P），a 的原片保留承诺 8 ≤ 12；
G2 `slots=1,retain=8` → 槽 1/1，b 承诺 6 ≤ 8。初始 `plan.ok=true`，无阻断。

wire.json 的两次 TCP 连接分片经 `NdjsonFramer` 跨分片拼帧后得到与 `records.events`
逐条相同的 6 个信封；CLI `plan` 还会用回环 TCP 把同一批字节重放进会话，因内容去重
全部记为 duplicate——重连重发不会重复入账，也不会把 aggregate 升级成原帧。

## 规划器：共用 / 分开 / 资源与台席选项

`planSubscriptions(world, subs)`（`planner.mjs`）按“原片优先、长窗口优先、id 兜底”
确定性地为每条订阅枚举候选源组并打分：

1. **共用已有相容源组**（不耗新槽，得分最高）：同测点且网格相容（含细源降采样）。
   同组多条原片订阅共享一份原帧缓存，组保留承诺取 `max(horizon)`（不是求和）。
2. **挂到清单在册但网格未见证的源组**：规划期按订阅网格设定，标注“需 active 确认”。
3. **新建源组**：网关测点清单包含该点且 `slots` 有空闲；占用一个可设置源。
4. 都不满足 → `no-capable-gateway` 阻断。

缓存池口径：每个网关的 `retain`（与 span/horizon 同刻度的原片保留深度预算）=
该网关各**原片源组**承诺深度之和；摘要订阅不占原片承诺。越界时产生网关级
`cache-overflow` issue，并把越界归因到真正把承诺推过预算的触发订阅（`drivers`）。
槽位越界产生 `slot-exhausted`；依赖未确认拟议能力产生 `capability-unconfirmed` 警告。

每个阻断都会生成排序后的台席处置选项（`advisories`），覆盖题目要求的三种答复：

- `borrow-gateway`：列出其他能以相容网格/空闲槽容纳该订阅的网关及其预计占用
  （夹具中 b 借 G2 即此路径；合成挤兑测试验证了“借得到但容量不足”也如实标注）；
- `upgrade-capability`：当同测点存在双向不相容网格（如 p2o0 与 p2o1）时，求公共
  细网格（本例 p1o0），建议把源升级为高精度后一份采集降采样共用；**必须等 active
  确认**，ack 不算数，旧代次签发令牌不变；
- `shorten-horizon`：用整套订阅占用做变体重规划，给出预算内最大可行 horizon；
- `downgrade-to-summary` / `downgrade-existing`：把新订阅或某条**已承诺**订阅降为
  低频摘要（后者会标明影响已签收看板，但已签原帧依据不受影响），并通过变体规划
  如实标注“单独降级是否足够解除”；
- `reject`：所有保精度/降级/借用路径都不可行时，给出明确拒绝（演练中 f=P p1 h12
  撞上 G1 的 T 组 12/12，P 无第二网关，最终被台席拒绝）。

`DeskSession.applyChange(change)` 支持 `subs` 全量替换或 `addSubs/updateSubs/removeSubs`
增量、`gateways` 资料修订、`capabilities` 能力变更（拟议）与 `ingest` 同期设备反馈
（如 active 确认），返回前后放置移动/可行性变化、槽与缓存用量、解除/新增问题、
新增找不回窗口与全部选项；`rejectSub(id, reason)` 让被拒订阅退出在办集合。

## 接续分析与不可改写台账

`analyzeContinuity`（`continuity.mjs`）对每条订阅保留窗内的每个拍点给出状态：
`signed`（台账已有该拍令牌，依据固化）→ `witnessed`（库内有原帧可立即送）→
删除范围判定（`deleted-lost`；若其他兼容网关有同网格原帧/覆盖则 `alt-covered` 并可
跨网关送窗）→ `backfillable`（active/coverage 见证 + 半开 span 覆盖，生成补窗请求；
若另有 aggregate 则挂 `summaryFallback`）→ `summary-only`（只有粗摘要）→
`awaiting-feed`/`summary-covered`（纯摘要订阅）→ `no-witness`/`future`。

`DeliveryLedger` 为每个订阅维护 `acceptedThrough` 与 `issued` 短令牌：

- 种子来自 `records.consumers`（a 的 `rev2:4` 原样保留）；
- `acceptFrame` 内容寻址、幂等：同一令牌重复投递返回 duplicate，不追加、不改水位；
- 同一 `rev:at` 若被传入不同 `frameId` 依据，抛 `SIGNED_BASIS_IMMUTABLE`——
  **补窗可以送新窗/补内容，但不能改写已签原帧依据**；
- 已签判定跟随台账记录（含跨网关 frameId 与种子令牌反查），所以重规划把订阅挪到
  另一网关后，历史签收仍然成立。

`deliverReady` 只投递有 `frame` 证据的拍点（按拍点升序），从结构上保证摘要不会被
当成原帧发出；补窗请求（`backfillRequests`）与实际投递分离：只有覆盖见证而无内容时
发请求，不伪造帧。`drill.mjs` 用“模拟补窗应答”演示了请求→网关回帧→签收的闭环。

## 代码结构

| 文件 | 职责 |
|---|---|
| `input.mjs` | 原有：manifest SHA-256 校验的资料读取入口（复用，不改动） |
| `domain.mjs` | 时间网格/半开区间/相容性/公共细网格/令牌/订阅校验 |
| `evidence.mjs` | `NdjsonFramer`、`decodeWire`、`EvidenceStore`（实配/帧/摘要/删除/覆盖，幂等） |
| `planner.mjs` | `buildWorld`、`planSubscriptions`、共享与资源核算、处置选项、文本规划 |
| `continuity.mjs` | 逐拍状态机、补窗请求、`DeliveryLedger` 不可改写台账、`deliverReady` |
| `wire-feed.mjs` | 回环 TCP 重放/NDJSON 流式客户端/测试服务器 |
| `session.mjs` | `DeskSession`：装载、接入、规划、接续、`applyChange` 影响、JSON 报告 |
| `render.mjs` | 中文台席报告/变更影响/单订阅视图渲染 |
| `drill.mjs` | 8 步确定性端到端演练（CLI 与测试共用） |
| `desk.mjs` | CLI：demo/plan/replay/query/apply |
| `index.mjs` | 库 API 桶导出（47 个导出） |
| `examples/change-*.json` | 可直接 `apply` 的变更样例 |
| `*.test.mjs` | 40 个 `node:test` 用例（含原有 5 个） |

## 扩展约定

- 新增订阅字段（如更细的 `delay` 策略）在 `domain.normalizeSubscription` 与
  `renderSubQuery` 两处落地即可；`delay`（允许延时，正整数刻度）已可随订阅传入、
  校验并在查询中展示，本地回环接入满足任意正延时预算。
- 所有核心函数为纯函数或显式状态对象，可直接 `import { planSubscriptions, ... } from './index.mjs'`
  接入更大的看板服务；`DeskSession.report()` 是 JSON 安全的稳定报告契约，适合作为
  外部台席/看板的只读接口。

