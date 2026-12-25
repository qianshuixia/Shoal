# Shoal 个人 AI 指挥总控台 — Phase 1（MVP）技术设计规范

> 版本：v1.4（三方终审完全收口版：已闭环两阶段锁全状态矩阵、进程树退出先验、会话退出期与别名固定、Cron 超宽限期与补跑恢复、`allowMobileApprove` 实时降权）  
> 适用范围：Shoal（`agent-workbench`）开源主干 + 本机 `<stateDir>` 私有配置隔离层  
> 前置基线：三方评审定稿方案 v2（架构铁律 D1–D5 与 6 项发布门禁）

---

## 1. 目标、安全边界与非目标

### 1.1 Phase 1 闭环目标

在不污染 Shoal 开源主干、不引入新增第三方运行时依赖（保持 `desktop/bundle` 自包含打包 100% 正常）的前提下，落地 5 项通用底座能力，并以 2 条真实日常流（**每日增长开局清单** + **站点到期复盘提醒**）作为私有配置端到端样板：

1. **只读项目赛道分组**：通过 `<stateDir>/cockpit.json` 指向外部只读项目注册表（如 `projects.yaml` / `projects.json`），按规范化 `realpath`（含 `extra_paths`）单向映射到业务赛道分组；不双写任何业务元数据到 `state.json`；未配置时退回原有平铺项目列表。
2. **进程外只读连接器协议 v0**：本机私有配置注册固定可执行程序与参数数组（`shell: false`），通过 `stdout` 输出 `shoal.connector.v0` 结构的 `Card[]`，带超时、字节上限与内存/磁盘缓存；单连接器失败仅降级为错误卡片，绝不影响主进程。
3. **持久化 Run 账本 + 确定性 Cron 调度**：Run 状态与终端 `SessionStatus` 彻底解耦；运行前先通过原子硬链接（`tmp` + `fs.linkSync`）发布完整槽位/幂等记录并落盘 `runs/<runId>/run.json`；Phase 1 Cron **仅允许执行确定性只读/数据准备脚本**，严禁无人值守拉起全权限订阅 CLI（尤其严禁无头调用 `agy`）；具备 `misfire=skip` 休眠防风暴、持久化双向真实仓库路径互斥锁（归并 git worktree 与别名，内存热路径同步原子协调并覆盖 PTY 退出等待期）、全局脚本并发上限 1、统一进程树退出确认与 `tainted` 锁人工解锁兜底、重启收敛 `unknown_outcome`/`stalled`、以及复用 `quota.json` 的按池余量展示与超限延后提醒（不做自动切 CLI）。
4. **桌面端「今日驾驶舱」视图**：新增顶栏「今日驾驶舱」页签，按赛道分组聚合今日例行卡片、待审批卡、已错过待补跑项、Shoal 现有「需要你 / 待验收」队列、连接器只读卡片与白名单剧本一键发车入口；工作台侧栏支持按赛道折叠分组（无私有配置时保持原平铺）。
5. **移动端 `47801` 权限隔离与审批闭环升级**：身份与权限分离（`cockpit.json` 文件存在即默认 fail-closed 收口为 `cockpit` 受限模式，即便配置损坏也不降级为 `full`；无私有配置的洁净环境保持原有移动遥控体验零回归）；HTTP 全异步提交点重检与 WS 同步废止订阅；所有 `47801` 响应（含 `202` 与幂等重放）统一走正向字段白名单投影；强制统一 `Idempotency-Key` + `requestHash` 及跨设备共享去重；审批卡先抢锁再有界校验 → 写不可变产物快照与冻结动作快照（失败回滚锁）→ 消费 `nonce` 后异步启动返回 `202`；写入只追加审计日志；撤销或降权同步生效、立即 `401`/`403`。

### 1.2 安全威胁模型与残余风险声明

- **防御目标**：(a) 手机端公网/局域网通道上的越权操作与自由 Prompt 注入；(b) 弱网/双设备并发重复触发、重复补跑与重复审批；(c) 审批后产物被修改或配置热重载偷换执行动作（双 TOCTOU 防护）；(d) 定时脚本休眠风暴、写踩踏与崩溃后静默重跑。
- **非防御目标（OS 边界）**：在用户本机以同等 OS 账号运行的全权限本地进程（含全权限 CLI Agent）天然可读本地磁盘文件与调用本机端口；桌面 `47800` 的 `/api/cockpit/*` 写接口强制要求携带合法 `Origin` 头（区别于 `http.ts:1693` 原有接口对缺省 `Origin` 的放行）以防无意误调与跨站请求，但审批卡机制本身不宣称可对抗已失陷的同权限本地 OS 账号。
- **Windows 进程树已知残余风险**：POSIX 下通过独立进程组（`detached: true` + `process.kill(-pid, 0)`）可在所有退出路径强保证整棵进程组无残留；Windows 下不引入新的原生 C++/Win32 Job Object 依赖（以维持零新增运行时依赖与自包含打包），超时路径在根进程存活时调用 `taskkill /T /F` 终止整树，正常/异常退出路径的 `close` 仅能确认根进程与 stdio 管道已关闭，无法证明脱离父进程树运行的普通孙进程已退出，依赖独占脚本契约「禁止派生脱离父进程生命周期的后台子进程」。

### 1.3 Phase 1 坚决不做

- 进程内 JS/TS 插件运行时；
- 分支/循环/并行 DAG 编排器与可视化画布；
- 额度不足时黑盒自动切换 CLI；
- 定时无人值守自动拉起全权限订阅 CLI（严禁无头批量调 `agy`）；
- 驾驶舱手机端自由文本发起全权限任务或通过自由文本参数向 CLI 注入 Prompt；
- AI 自动执行外网发布、`git push` 或生产部署；
- 用 LLM 定时汇总项目 Markdown 进度；
- 在开源主干硬编码任何个人项目路径、域名、站点名、账号或特定外部工具专用解析逻辑。

---

## 2. 模块布局与开源隔离边界

### 2.1 `<stateDir>` 私有目录与文件布局（均不入仓）

延续 Shoal 现有 `stateDir`（Windows 默认 `%LOCALAPPDATA%\Shoal` 或由 `WORKBENCH_STATE_DIR` 指定），新增私有配置与运行时账本目录：

```text
<stateDir>/
├── state.json                         # 既有：Shoal 项目/任务/会话运行时状态（绝不写入业务赛道元数据）
├── mobile.json                        # 既有：47801 网关配置与已配对设备（向后兼容扩展 scope 与 allowFreeTaskCreation）
├── quota.json                         # 既有：订阅额度池快照（只读复用）
├── cockpit.json                       # 新增（可选）：用户私有总控台配置（文件是否存在决定 fail-closed 基线）
└── cockpit/                           # 新增：总控台持久化账本目录（按需自动创建）
    ├── scheduler-state.json           # Cron 调度器游标与 missed 槽记录
    ├── connector-cache.json           # 连接器最近成功快照缓存（重启冷启动立即可读）
    ├── idempotency/                   # 幂等去重记录（<scopeHash>.json，tmp + fs.linkSync 原子发布；保留 14 天/2000 条）
    ├── claims/                        # 计划槽位与补跑原子抢占记录（<slotHash>.json，tmp + fs.linkSync 原子发布；保留 14 天）
    ├── locks/                         # 持久化仓库独占锁记录（<lockKeyHash>.json，含 phase: preparing|running）
    ├── runs/
    │   └── <runId>/
    │       ├── run.json               # Run 账本与审批卡状态（tmp + rename 原子写）
    │       ├── stdout.log             # 脚本截断标准输出（上限 512 KB）
    │       ├── stderr.log             # 脚本截断错误输出（上限 256 KB）
    │       ├── artifacts/             # 脚本产出的待审产物文件
    │       └── approved-snapshot-<approvalId>/  # 审批通过瞬间原子落盘的不可变只读产物+动作快照（防 TOCTOU）
    │           └── manifest.json      # 逐文件 sha256、总 contentSha256 与冻结后的 approvedActionSnapshot
    └── audit.jsonl                    # Append-only 审计日志（每行一条 JSON）
```

> **洁净环境零回归保证**：当 `<stateDir>/cockpit.json` 文件不存在时：
> - 后端不启动任何外部连接器进程、不触发任何 Cron 任务、不读取任何外部文件路径；
> - `projects` 保持原有平铺结构；
> - 移动端默认沿用原有兼容模式（除非用户显式关闭 `allowFreeTaskCreation` 或将设备设为 `cockpit`），原有 `mobile.test.ts` 与全部 E2E 100% 零回归。

### 2.2 新增源码模块规划（开源主干通用引擎）

| 模块路径 | 职责 |
|---|---|
| `shared/protocol.ts` | 扩展 Cockpit 类型、`Snapshot.cockpit`、`ServerMsg` 增量事件、`MobileConfigView`/`PairedDeviceSummary` 权限字段 |
| `server/cockpitConfig.ts` | 读取校验 `<stateDir>/cockpit.json`（fail-closed 检测文件存在性）与零依赖受限 YAML/JSON 解析器（只读解析外部 `projects.yaml`） |
| `server/cockpitLock.ts` | 规范化物理仓库锁键（`git-common-dir`/`realpath` 主键 + 热重载保留活跃别名映射）、内存热路径+持久化仓库互斥锁（同步原子双向协调脚本与全部会话/退出期）、全局脚本并发池（上限 1）、统一进程树退出确认与人工释放接口 |
| `server/cockpitConnectors.ts` | 进程外连接器 v0 执行器（超时、字节上限、单连接器隔离、TTL 缓存、降级卡片） |
| `server/cockpitRuns.ts` | Run 持久化账本、`tmp + fs.linkSync` 原子槽位/幂等/补跑抢占、统一带 `requestHash` 的跨设备幂等库、先抢锁再有界校验的审批卡双防 TOCTOU、全断点重启崩溃恢复、14 天垃圾清理、审计日志 |
| `server/cockpitScheduler.ts` | 标准 5 段 Cron 解析器、时区计算、`misfire=skip` 休眠防风暴（全分支先查 `claims/` 终态防重计）、可注入时钟/手工 tick |
| `server/cockpit.ts` | 总控台聚合控制器（整合项目分组、连接器、Run、调度器、额度守卫、通知转发、正向白名单脱敏投影与 WS 广播） |
| `web/src/CockpitView.tsx` | 桌面端「今日驾驶舱」视图组件 |
| `web/src/mobile/MobileCockpit.tsx` | 手机端 `47801`「今日驾驶舱 + 审批卡 + 白名单发车」首屏视图 |

---

## 3. 私有配置与连接器 v0 Schema

### 3.1 `<stateDir>/cockpit.json` Schema（version: 1）

选择标准 JSON 作为 Shoal 自身私有配置格式（与 `state.json`/`mobile.json` 一致，零第三方依赖），同时支持指向外部只读的 `.yaml`/`.yml`/`.json` 项目注册表。

```jsonc
{
  "version": 1,
  "timezone": "Asia/Shanghai",
  "projectsRegistry": {
    "path": "/path/to/example-kb/work/projects.yaml",
    "defaultGroup": { "id": "ungrouped", "name": "其他项目", "order": 99 },
    "groups": [
      { "id": "web", "name": "出海站群", "order": 1, "matchTypes": ["web-site", "seo", "tool-site", "ai-saas"] },
      { "id": "game", "name": "游戏项目", "order": 2, "matchTypes": ["h5-game", "godot", "game-client"] },
      { "id": "content", "name": "内容与自媒体", "order": 3, "matchTypes": ["content"] },
      { "id": "tools", "name": "工具与基建", "order": 4, "matchTypes": ["dev-tool", "agent-workflow", "knowledge-base"] }
    ]
  },
  "connectors": [
    {
      "id": "queue-summary",
      "name": "外链进度总览",
      "groupId": "web",
      "command": ["python", "/path/to/private-connectors/queue_cards.py"],
      "cwd": "/path/to/queue-tool",
      "timeoutMs": 30000,
      "maxOutputBytes": 524288,
      "cacheTtlSec": 300,
      "enabled": true
    }
  ],
  "playbooks": [
    {
      "id": "daily-growth-brief",
      "name": "每日增长开局清单",
      "description": "扫描站点增长计划与日志，产出今日只读开局清单卡片",
      "groupId": "web",
      "kind": "script",
      "riskLevel": "read",
      "lockMode": "none",
      "command": ["node", "/path/to/private-scripts/daily_growth_brief.mjs"],
      "cwd": "/path/to/workspace",
      "timeoutMs": 60000,
      "allowMobile": true,
      "paramsSchema": [
        { "name": "date", "label": "日期", "type": "string", "pattern": "^\\d{4}-\\d{2}-\\d{2}$", "required": false }
      ]
    },
    {
      "id": "site-review-due-scan",
      "name": "站点到期复盘扫描",
      "description": "扫描各站点复盘交接节点，产出今日到期复盘提醒卡片",
      "groupId": "web",
      "kind": "script",
      "riskLevel": "read",
      "lockMode": "none",
      "command": ["node", "/path/to/private-scripts/site_review_due_scan.mjs"],
      "cwd": "/path/to/workspace",
      "timeoutMs": 60000,
      "allowMobile": true,
      "paramsSchema": []
    },
    {
      "id": "site-review-launch",
      "name": "启动站点复盘会话",
      "description": "按白名单模板为选定项目拉起交互式 CLI 会话执行复盘",
      "groupId": "web",
      "kind": "cli_session",
      "riskLevel": "write-local",
      "agent": "codex",
      "model": "gpt-5.4",
      "quotaGuard": { "agent": "codex", "pool": "codex", "maxUsedPercent": 90 },
      "promptTemplate": "请对项目 {{projectName}} 执行 {{window}} 数据复盘检查，仅输出复盘结论与 P0/P1 清单，不执行部署或提交。",
      "allowMobile": true,
      "paramsSchema": [
        { "name": "projectId", "label": "目标项目", "type": "projectId", "required": true },
        { "name": "window", "label": "复盘窗口", "type": "string", "enum": ["T+7", "T+14", "T+28"], "required": true }
      ]
    },
    {
      "id": "push-draft-deterministic",
      "name": "确定性推草稿箱收尾脚本",
      "description": "仅允许经审批卡校验通过后执行，消费不可变产物快照",
      "groupId": "content",
      "kind": "script",
      "riskLevel": "external",
      "approvalOnly": true,
      "lockMode": "exclusive",
      "lockTarget": "param:projectId",
      "command": ["node", "/path/to/private-scripts/push_draft.mjs"],
      "cwd": "/path/to/workspace",
      "timeoutMs": 60000,
      "allowMobile": false,
      "allowMobileApprove": true,
      "paramsSchema": [
        { "name": "projectId", "label": "关联项目", "type": "projectId", "required": true },
        { "name": "artifactId", "label": "产物 ID", "type": "string", "pattern": "^[A-Za-z0-9_-]{1,64}$", "required": true }
      ]
    }
  ],
  "schedules": [
    {
      "id": "morning-growth-brief",
      "name": "每日 09:00 增长开局清单",
      "cron": "0 9 * * *",
      "playbookId": "daily-growth-brief",
      "params": {},
      "misfirePolicy": "skip",
      "graceWindowSec": 60,
      "notifyOnSuccess": true,
      "enabled": true
    },
    {
      "id": "site-review-due-check",
      "name": "每日 09:15 站点到期复盘扫描",
      "cron": "15 9 * * *",
      "playbookId": "site-review-due-scan",
      "params": {},
      "misfirePolicy": "skip",
      "graceWindowSec": 60,
      "notifyOnSuccess": true,
      "enabled": true
    }
  ]
}
```

#### 强校验规则与正交权限字段（加载期即拦截）

| 约束 | 规则 |
|---|---|
| `cockpit.json` 损坏处理 | 文件存在但 JSON 解析失败时：`hasCockpitConfig` **仍为 `true`（fail-closed）**，加载器记录 `configError` 诊断并在驾驶舱醒目告警，连接器/调度/剧本清单置空，绝不将移动端降级为 `full`。 |
| `command` | 必须为非空 `string[]`，首元素为可执行程序名/路径；运行统一 `spawn` 且 **`shell: false`**，杜绝命令注入。 |
| `schedules[*]` | 引用的 `playbookId` 必须存在且 **`playbook.kind === 'script'`**、**`playbook.riskLevel === 'read'`** 且 `!playbook.approvalOnly`；`params` 必须通过 `paramsSchema` 校验；违规条目拒载并记录配置告警。 |
| `playbooks[*]` (`script`) | `riskLevel === 'external'` 或 `approvalOnly === true` 的剧本**严禁通过 `/trigger` 直接触发**；`write-local` 或 `external` 脚本强制 `lockMode: 'exclusive'`，且必须显式声明 `lockTarget: 'cwd' | 'param:projectId' | { path: string }`。`allowMobile` 仅控制手机能否直接 `/trigger`，`allowMobileApprove`（缺省 `true`）正交控制手机能否审批该收尾动作对应的审批卡（设为 `false` 时仅桌面 `47800` 可批准）。 |
| `playbooks[*]` (`cli_session`) | 通过统一 `SessionManager.spawn` 创建交互式 Shoal 会话（严禁无头调用 `agy`），受双向仓库互斥守卫约束。**`cli_session` 的 `paramsSchema` 严禁自由文本 `string`**，仅允许：`projectId`、**带非空 `enum` 的 `string`**、`number`、`boolean`。 |
| 私有参数传参方式 | 对 `script` 类型 playbook，校验后的 `params` 通过环境变量 `SHOAL_RUN_PARAMS_JSON`、`SHOAL_RUN_ID`、`SHOAL_RUN_DIR`、`SHOAL_ARTIFACTS_DIR` 传入，**严禁拼接进 shell 字符串**。 |

#### 贾维斯规则（可选 `jarvis` 字段）

开源代码只带通用引擎和中性默认值；具体的数据源、插件、剧本、提示词和学习文件都写在本机 `cockpit.json` 的 `jarvis` 里，不写进源码。解析见 `server/cockpitJarvisConfig.ts`，无效条目只告警并跳过。

- `daily`：`playbookId`（默认 `launch-daily-cli`）、`label`、`intro`（发车提示词首段）、`rules`（末段红线）。「选择发车」打开清单，勾选要启动的站点和任务，并逐项选择 CLI；待处理的站点默认勾选，不限同时运行的数量。`POST /api/cockpit/jarvis/launch-site` 的 `agents`（`projectId` → CLI）按站点指定，没列出的用 `agent`，再没有就用剧本默认值；任一 CLI 不可用或额度过低时，整批都不启动。同一站点已有未验收的在途会话时跳过，不重复启动。`launchKeys`（`projectId` → 客户端生成的标识）用于响应丢失后的重试：同一来源用同一标识再次请求时，即使首次会话已结束也不再启动；客户端拿到该站结果后就换新标识，未确认的标识在清单打开期间一直沿用，重新打开清单或点单站「发车」时，距上次尝试满 10 分钟的才丢弃。`agents` 和 `launchKeys` 只能包含本次 `projectIds` 里的站点，否则返回 400。清单里的任务包括复盘条和能启动 CLI 会话的今日决策（标记 `nonIdempotent` 的除外，仍在决策里单独确认），只在桌面端列出。
- `siteProbe`：站点探针告警的跳转，`pluginId` / `pluginRoute` / `pluginLabel`。
- `sources[]`：按 `sourceIds`（连接器 ID）或 `cardIds` 匹配，末尾 `*` 表示前缀。`quiet: true` 的来源从不进入今日决策（只按 `cardIds` 配置时，连接器采集失败后按它缓存的卡片判断，全部静默才不提示）；其余条目命中 `tones`、`badges`、`cardSeverities`、`pattern` 或任一 `rules[]` 才显示，首条命中的规则决定分类、跳转、剧本和按钮文案。只因 `cardSeverities` 命中、且条目自身 `tone` 为 `neutral` / `ok` / `info` 的，按「例行」（`severity: info`）列在末尾，不计入「要你处理」的数量和任何角标。未配置的来源走通用规则：只显示降级、警告和紧急项。
- `review`：复盘条，`label`、`project`（项目路径或名称）、`playbookId`、`playbookParams`、`idleSummary` 和插件跳转。
- `study[]`：学习位，`id`、`label`、`file`（绝对路径）、`format`（`items` / `courses`）、`titles`、`project`、`actionLabel`、`prompt`（支持 `{{title}}`、`{{subtitle}}`）。

总控页的「今日数据」带直接读取各卡片的 `metrics`，无需另外配置；页面打开时若有数据过期，会按连接器 TTL 自动采集一次（不调用 AI）；到期时间由 `connectors[].staleAt` 下发，停留在页面上等到期同样会触发。

标题、顶栏角标和手机页签统一使用 `jarvis.actionableTotal`：待审批、错过的计划、异常运行、残留锁、等你回复或待验收（48 小时内）的会话，加上非例行的决策。`dedupeKey` 相同的条目保留更严重的一条；已延后的条目若变得更严重，会重新出现。异常运行、残留锁和未授权手机补跑的错过计划只能在桌面端处理，手机端用 `desktopOnlyTotal` 提示数量。

插件清单另支持 `shortName`（页签短名）和 `quiet`（不显示状态点和角标）。

### 3.2 只读 `projects.yaml` 解析与单向映射规则

- **解析器**：零依赖支持 `.json` 与受限 `.yaml`/`.yml`（`#` 注释、顶层键值、`projects:` 对象序列、标量/单双引号、行内数组、缩进块数组）。解析失败时降级为空映射并暴露诊断，绝不崩溃。
- **单向路径映射**：对 `projects.yaml` 的 `path` 与 `extra_paths` 计算规范化路径 `canonicalPath(p)`（`path.resolve` → `fs.realpathSync.native` → 去尾斜杠 → Windows 小写），与 `store.projects()` 单向匹配生成内存态 `ProjectGroupMapping`（**绝不回写 `state.json`**）。分组优先级：显式 `group` → `projectsRegistry.groups` 规则匹配 → `defaultGroup`。

### 3.3 进程外只读连接器协议 v0（`shoal.connector.v0`）

- 执行：`spawn(cmd[0], cmd.slice(1), { cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32', env })`，注入 `SHOAL_CONNECTOR_PROTOCOL=0`、`SHOAL_CONNECTOR_ID=<id>`。
- 硬限制：超时 `timeoutMs`（默认 `30_000`，上限 `120_000`）；`stdout` 上限 `maxOutputBytes`（默认 `512 KB`，上限 `2 MB`）；`stderr` 截断保留最后 `8 KB`（手机端下发使用白名单错误码 + 强力脱敏，不透传任意原始路径）。
- 租约红线：队列型连接器只能调用只读汇总查询接口（如 `report --json`），严禁调用会占用或推进任务租约的消费命令。
- 输出 Schema：`{ version: 0, generatedAt?: number, ttlSec?: number, cards: CockpitCardInput[] }`（最多 50 张卡；每卡 `id`, `title <= 120`, `summary <= 600`, `severity`, `groupId`, `projectKey`, `metrics <= 6`, `items <= 20`, `suggestedPlaybook?`）。单连接器异常时保留旧缓存（标 `stale: true`）并附独立降级错误卡，绝不影响主进程。

---

## 4. Run 状态机、持久化账本与调度防线

### 4.1 Run 状态机（彻底独立于 PTY `SessionStatus`）

```mermaid
stateDiagram-v2
    [*] --> scheduled_missed : 休眠/停机/忙槽跳过计划槽 (misfire=skip)
    scheduled_missed --> claimed : 人工点击一键补跑 (新 runId)
    [*] --> claimed : 原子硬链接抢占槽位/幂等键 + 落盘 run.json
    claimed --> running : 子进程启动 / CLI 会话创建成功
    claimed --> unknown_outcome : 无锁启动前崩溃重启
    claimed --> stalled : 持独占锁(running期)崩溃重启 (锁保持 tainted)
    running --> succeeded : 脚本 exit=0 且产物校验通过 / 人工验收 CLI
    running --> awaiting_approval : 脚本产出 approvalRequest (含产物 SHA-256 + 动作指纹)
    running --> failed : 脚本 exit!=0 / 校验失败 / 锁冲突被拒
    running --> timed_out : 硬超时且确认进程树已退出并放锁
    running --> stalled : 退出未确认进程树彻底终止 或 持独占锁运行中崩溃重启 (锁保持 tainted)
    running --> unknown_outcome : 无锁只读运行中崩溃重启
    awaiting_approval --> approved_executing : 先抢槽与锁(preparing) → 有界校验 → 写快照 → 消费 nonce → 锁转 running
    awaiting_approval --> rejected : 人工拒绝
    awaiting_approval --> expired : 超过 expiresAt TTL
    awaiting_approval --> invalidated : 产物哈希变化/缺失 或 收尾剧本定义已变更
    approved_executing --> succeeded : 确定性收尾脚本 exit=0 且放锁
    approved_executing --> failed : 确定性收尾脚本 exit!=0 且放锁
    approved_executing --> timed_out : 硬超时且确认进程树退出
    approved_executing --> stalled : 执行中崩溃重启 或 退出未确认 (锁保持 tainted，绝不自动重试)
    unknown_outcome --> [*] : 人工核查后标定 resolved (绝不自动重跑)
    stalled --> [*] : 人工核查并释放 tainted 锁
```

> **核心不变量**：`SessionStatus` 仅反映终端 UI 态；`cli_session` 类 Run 仅记录关联 `taskId` / `sessionId`，**绝不根据 PTY `needs_you` hook 自动推进 Run 状态或自动触发下一步**。

### 4.2 持久化账本与审批卡完整 Schema（`<stateDir>/cockpit/runs/<runId>/run.json`）

```ts
export type CockpitRunStatus =
  | 'claimed' | 'running' | 'awaiting_approval' | 'approved_executing'
  | 'succeeded' | 'failed' | 'rejected' | 'expired' | 'invalidated'
  | 'timed_out' | 'unknown_outcome' | 'stalled';

export type CockpitRiskLevel = 'read' | 'write-local' | 'external';
export type CockpitApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'invalidated';

export interface CockpitApprovalArtifact {
  id: string;
  label: string;
  relPath: string;            // 相对 runs/<runId>/artifacts/（不暴露绝对路径）
  sha256: string;
  sizeBytes: number;
  previewText: string;        // <= 4 KB UTF-8 预览（手机端脱敏）
}

export interface CockpitApprovedActionSnapshot {
  playbookId: string;
  command: string[];
  cwd?: string;
  riskLevel: CockpitRiskLevel;
  lockMode: 'none' | 'exclusive';
  lockTarget?: 'cwd' | 'param:projectId' | { path: string };
  timeoutMs: number;
  validatedParams: Record<string, unknown>;
  actionSpecSha256: string;
}

export interface CockpitApprovalRecord {
  approvalId: string;
  runId: string;
  version: number;
  status: CockpitApprovalStatus;
  riskLevel: CockpitRiskLevel;
  allowMobileApprove: boolean;
  title: string;
  summary: string;
  targetLabel?: string;
  artifacts: CockpitApprovalArtifact[];
  contentSha256: string;
  actionPlaybookId: string;   // 服务端私有（手机白名单投影剔除）
  actionSpecSha256: string;   // 服务端私有
  validatedActionParams: Record<string, unknown>; // 服务端私有
  approvedActionSnapshot?: CockpitApprovedActionSnapshot; // 服务端私有，批准临界区冻结
  snapshotDirRel?: string;    // 服务端私有：`approved-snapshot-<approvalId>`
  nonce?: string;             // 仅 status === 'pending' 存在；消费/作废/拒绝/过期后立即 delete
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  decidedBy?: string;
  decisionNote?: string;
  invalidReason?: string;
}

export interface CockpitRunRecord {
  version: 1;
  runId: string;
  playbookId: string;
  playbookName: string;
  kind: 'script' | 'cli_session';
  riskLevel: CockpitRiskLevel;
  lockMode: 'none' | 'exclusive';
  trigger: {
    source: 'scheduler' | 'desktop' | 'mobile' | 'catchup';
    actorId: string;
    scheduleId?: string;
    slotKey?: string;
    idempotencyKey?: string;
  };
  params: Record<string, unknown>;
  groupId?: string;
  projectId?: string;
  canonicalLockKey?: string;  // 服务端私有
  status: CockpitRunStatus;
  pid?: number;               // 服务端私有
  pgid?: number;              // 服务端私有
  linkedTaskId?: string;
  linkedSessionId?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  exitCode?: number | null;
  summary?: string;
  error?: string;
  errorCode?: string;         // 手机端公开错误码
  cards?: CockpitCardInput[];
  approval?: CockpitApprovalRecord;
  resolution?: {
    resolvedAt: number;
    actorId: string;
    note: string;
    releasedLock?: boolean;
  };
}
```

### 4.3 内存热路径 + 持久化双向仓库互斥锁与统一进程树退出确认

1. **规范化物理锁键与热重载防绕过**：
   - `resolveCanonicalRepoKey(dirPath)` **优先解析物理规范化主键**：`path.resolve` → `fs.realpathSync.native` → 去尾斜杠 → Windows 小写；若向上 16 层内命中 `.git` 目录取 `git:<norm(gitDir)>`，命中 git worktree 文件取 `git:<norm(commonDir)>`，否则取 `dir:<normPath>`。
   - 若 `projects.yaml` 中定义了 `extra_paths` 别名指向不同物理目录，先按别名映射到主项目物理路径再算物理主键。**热重载保护**：内存中保留 `pinnedAliasKeys`，**同时覆盖所有活跃 `held`/`tainted` 脚本锁以及全部存活或退出中会话（`live` + `closingSessions`）在创建时绑定的别名映射集合**；热重载移除 `extra_paths` 绝不会令既有锁或既有会话被新键绕过，直到对应锁与会话全部退出后才清理。
2. **持久化锁阶段机（`phase: 'preparing' | 'running'`）与严格启停顺序**：
   - `<stateDir>/cockpit/locks/<lockKeyHash>.json` 存储 `{ lockKey, lockKeyHash, runId, phase: 'preparing' | 'running', pid?, pgid?, startedAt?, acquiredAt, state: 'held' | 'tainted' }`，通过 **`tmp + fs.linkSync`** 原子创建。
   - 启动时一次性载入内存 `locksByKey: Map<string, PersistedRepoLock>`，所有高频守卫只查内存 `Map`（O(1)、零磁盘 IO）。
   - **所有独占脚本的统一启动顺序（含直接 `trigger` 与审批执行）**：`tryAcquireExclusiveLock` 创建初态 `phase: 'preparing'` → 完成前置落盘后、在调用 **`spawn()` 之前必须先把持久化锁原子推进为 `phase: 'running'` 并落盘** → 紧接着调用 `spawn()` 并记录 `pid`/`pgid`/`startedAt`。
   - **所有独占脚本的统一收尾顺序（严禁早放锁）**：进程退出或超时后，**必须先执行 `confirmProcessTreeExited` 确认进程树已退出** → 仅在确认退出后才原子写入可触发自动解锁的 Run 终态（`succeeded`/`failed`/`timed_out`）→ 最后删除 `locks/<lockKeyHash>.json` 并移除内存表条目；若未能确认进程树退出，直接将锁标为 `tainted`、Run 置为 `stalled` 且**绝不写可解锁终态**。
3. **跨入口同步原子双向互斥（覆盖真实退出等待期与群聊）**：
   - **会话生命周期以真实退出为准**：在 `SessionManager` 中新增 `closingSessions` 映射——`drop()` 将会话移出 `live` 前先加入 `closingSessions`，**以 PTY 真实 `onExit` 触发（且 POSIX `process.kill(pid, 0)` 报 `ESRCH`）为准才从 `closingSessions` 移除**（不再在 `endProc()` 发完 `kill()` 或 3s 超时返回时提前移除；若异常卡死仅可由桌面端人工核查强制清理）；且每个会话在 **`spawn()` 时计算并缓存其 `lockKey`**（热路径零 `realpath`/`.git` 遍历）。
   - **严格只读判定**：复用 `rooms.ts:124` 规则 `isStrictReadOnly({ agent, readOnly })`（仅 `readOnly && (agent === 'claude' || agent === 'codex' || agent === 'fake')` 免于互斥；`agy` 与所有普通 Task 一律视为可写参与互斥）。
   - **方向 A（独占脚本抢锁）**：同步无 `await` 原子函数 `tryAcquireExclusiveLock(lockKey, meta)` 在同一栈帧内校验：(a) 全局脚本并发槽（上限 1）、(b) `locksByKey` 无 `held`/`tainted`、(c) `live` 与 `closingSessions` 中均无映射到同一 `lockKey` 的非严格只读会话 → 全部通过则同步发布锁文件并写入 `locksByKey`（初态 `phase: 'preparing'`）。
   - **方向 B（会话底层统一守卫）**：在 `SessionManager` 的 **`spawn()`、`enqueue()`、`deliver()`、`input()`** 全部入口接入内存 `locksByKey` 同步守卫（覆盖 `http.ts`、`rooms.ts:1733,1892` 群聊、`cli_session` 剧本与桌面/手机终端）：
     - `spawn()` / `enqueue()`（HTTP/发车路径）：命中 `held`/`tainted` 锁时抛出可捕获 `409 Conflict`（`code: 'repo-locked-by-run'`）；
     - `input()` / `deliver()`（WS 监听器/队列热路径）：**不裸抛未捕获异常**，改为返回拒绝结果（调用方静默拦截、向客户端下发 `{ t: 'error', code: 'repo-locked-by-run' }` 并写审计日志），杜绝 WS 监听器崩溃主进程。
4. **统一进程树退出确认（成功、失败、超时、关闭同标准）**：
   - 所有 `exclusive` 独占脚本在**任何退出路径**（正常 `exit=0`、非零退出、超时、服务关闭）放锁前均调用同一个 `confirmProcessTreeExited(procState)`：
     - **POSIX**：所有独占脚本固定 `detached: true`（`pgid = pid`）。根进程退出或超时后检查 `process.kill(-pid, 0)`：若仍存在进程组成员，先发 `SIGTERM`（超时路径立即），1.5s 后补 `SIGKILL`；仅当同时满足 `childExited && ESRCH(-pid)` 才确认退出并放锁，否则超过 5s 仍不退则标锁 `tainted`、Run 置 `stalled` 且**不放锁**。
     - **Windows**：启动带 `windowsHide: true`。超时路径在根进程存活时立即执行 `taskkill.exe /PID <pid> /T /F` 并等待 `child` 触发 `close`/`exit`；正常退出路径同样确认 `child` 触发 `close` 且无挂起句柄。若超时强杀后 5s 内 `child` 未退出，直接标锁 `tainted`、Run 置 `stalled` 且**不放锁**。

### 4.4 休眠防风暴（`misfire=skip`）与全账本断点恢复

1. **原子文件发布原语（根除 `wx` 半写坏文件）**：
   - 所有 `claims/<slotHash>.json`、`idempotency/<scopeHash>.json` 与 `locks/<lockKeyHash>.json` 的创建均采用：**先写完整 JSON 到同目录临时文件 `<target>.<rand>.tmp` → `fs.linkSync(tmp, target)` 原子抢占（已存在抛 `EEXIST`）→ `unlinkSync(tmp)`**。目标文件要么不存在，要么从第一微秒起即完整有效。
2. **Cron 调度全分支先核对 `claims/`（防游标未写前崩溃重复计 `missed`）**：
   - 定时心跳每 `15s` 执行 `tick(now)`（首次初始化游标为 `now`）。计算 `(prevTickAt, now]` 内落入的所有 `slotKey = "${scheduleId}:${YYYY-MM-DDTHH:mm}"`：
   - **所有三条分支（`misfire` 休眠跳跃、正常准点、`runner-busy`）处理任意 `slotKey` 前，必须先查 `claims/<slotHash>.json`**：若该槽位已有已生效或已关联 `run.json` 的记录，直接跳过，**绝不重复计为 `missed`**，再推进游标！
   - **分支 1（休眠/停机跳跃或 `slots.length > 1`）**：若 `now - prevTickAt > Math.max(graceWindowMs * 2, 120_000)` 或 `slots.length > 1`，对未有 claim 的槽按 `slotKey` 去重合并记入 `missed`（`reason: 'misfire'`），自动执行次数 === `0`。
   - **分支 2（正常准点单槽：`slots.length === 1` 且 `now - slot <= graceWindowMs`）**：无 claim 时，全局槽忙按 `slotKey` 去重记 1 次 `missed`（`reason: 'runner-busy'`）；空闲则原子硬链接发布 `claims/<slotHash>.json`（绑定 `runId`）→ 落盘 `run.json`（`claimed`）→ 执行 → 更新游标。
   - **分支 3（单槽超宽限期：`slots.length === 1` 且 `now - slot > graceWindowMs`）**：无 claim 时，按 `slotKey` 去重记 1 次 `missed`（`reason: 'misfire'`）并推进游标，绝不静默丢槽。
3. **启动期全断点崩溃恢复（数学完备 4 格矩阵：无死角、无死锁、无早放锁、无静默重跑）**：
   - **Step A — `claims/*.json` 核对（区分计划槽与补跑槽）**：
     - 计划槽 claim（`slot-*`）损坏或对应 `runs/<runId>/run.json` 不存在 → 按 `slotKey` 去重写入对应 `scheduleId` 的 `missed` 并标为 `orphaned_missed`；
     - 补跑 claim（`catchup-*`）损坏或对应 `runs/<runId>/run.json` 不存在（可证明补跑尚未启动）→ **直接删除该孤立 `catchup-*` 文件并保留原计划槽的 `missed` 状态与计数**，确保重启后仍可一键补跑不被永久卡死。
   - **Step B — `runs/*/run.json` 与 `locks/*.json` 穷举收敛矩阵**：
     - **格 1（`lock.phase === 'preparing'` 且 Run 为 `awaiting_approval` 且 `nonce` 未消费）**：子进程肯定未启动 → 自动删锁 + 清理残留 `approved-snapshot-*`，Run 保持 `awaiting_approval`（仍可重新审批）；
     - **格 2（`lock.phase === 'preparing'` 且 Run 为 `claimed` 或 `approved_executing` 且无 `pid`/`startedAt`）**：在 `spawn()` 之前崩溃，子进程肯定未启动 → 将 Run 推进为 `failed`（`errorCode: 'aborted_before_spawn'`，支持人工重新发车/补跑）并自动删锁 + 清理残留快照；
     - **格 3（`lock.phase === 'running'`，或 Run 已有 `pid`/`startedAt` 且未终结，或完全孤立无对应 Run）**：子进程可能仍在写仓库 → 锁标为 **`tainted`** 载入内存 `locksByKey`、未终结 Run 收敛为 **`stalled`**，绝不自动删锁（覆盖直接 `trigger` 独占脚本与审批收尾脚本）；
     - **格 4（关联 Run 已处于可自动解锁终态 `succeeded`/`failed`/`timed_out`/`rejected`/`expired`/`invalidated`）**：因 4.3 规定此类终态仅在进程树确认退出（或未启动）后才写入 → 自动删残留锁；
     - **无锁只读 Run**：处于 `claimed`/`running` 且 `lockMode === 'none'` → 收敛为 **`unknown_outcome`**；
     - **`awaiting_approval` Run**：核对 `expiresAt`（过期转 `expired`）、产物 `SHA-256`（篡改/缺失转 `invalidated`）及 `actionSpecSha256`（含 `allowMobileApprove`，变更转 `invalidated`）；
     - **人工解锁兜底 API**：桌面端提供强制幂等的 `POST /api/cockpit/locks/:lockKeyHash/release`，允许用户核查后强制释放任何内存无活跃子进程的 `tainted`/孤立锁（`POST /api/cockpit/runs/:id/resolve` 亦可联动释放关联 `tainted` 锁）。
   - **Step C — `idempotency/*.json` 恢复与 14 天清理**：遗留 `state === 'in_progress'` 一律收敛为 `state: 'unknown_outcome'`（附关联 `runId`）；清理超过 14 天（或超 2000 条最旧）的已终结 `idempotency/` 与 `claims/` 文件（永不删 `unknown_outcome` 或未处置 `missed`）。

### 4.5 额度展示与延后提醒（不做自动切 CLI）

- 只读复用现有 `quota.all()`（来自 `<stateDir>/quota.json`），按模型池输出 `CockpitQuotaPoolView[]`（取该池全部未过期窗口中最高 `usedPercent`，附 `windows`、`resetsAt`、`sampledAt`、`expired`、`stale`、`status`）。
- 命中 `quotaGuard` 超阈值时标注「额度紧张 · 建议延后或人工换用其他 CLI」，触发接口未带 `forceOnLowQuota: true` 返回 `409 quota-low`，**绝不黑盒切换 CLI**。

---

## 5. 移动端 `47801` 权限隔离、统一幂等与审批卡契约

### 5.1 身份与权限分离（fail-closed + 洁净环境零回归）

- **`hasCockpitConfig` 定义（fail-closed）**：`fs.existsSync(path.join(stateDir, 'cockpit.json'))`（文件存在即为 `true`，与 JSON 是否语法正确无关；损坏时进入配置错误态但绝不放开权限）。
- **有效权限 `resolveEffectiveMobileMode(device, config, hasCockpitConfig): 'cockpit' | 'full'`**（显式穷举）：
  - 若 `hasCockpitConfig === true`：仅当 `config.allowFreeTaskCreation === true && device.scope === 'full'` 时返回 `'full'`；其余一切情况（含 `scope === undefined` 的老设备、`cockpit.json` 损坏）一律返回 **`'cockpit'`**。
  - 若 `hasCockpitConfig === false`：仅当 `device.scope === 'cockpit' || config.allowFreeTaskCreation === false` 时返回 `'cockpit'`；否则返回 **`'full'`**（保障洁净开源环境 `mobile.test.ts` 与全部 E2E 100% 零回归）。
- 新配对默认 `scope`：未显式指定时，若 `hasCockpitConfig || config.allowFreeTaskCreation === false` 签发 `'cockpit'`，否则签发 `'full'`。

#### 全异步提交点二次重检与 WS 同步废止（封死全部撤销/降权窗口）

- **统一同步校验函数 `assertDeviceAuthorized(deviceId, need: 'any' | 'full')`**：同步重查 `disk.devices`（不存在立即抛 `401`）并实时重算 `resolveEffectiveMobileMode`（需要 `'full'` 但当前为 `'cockpit'` 立即抛 `403 cockpit-restricted`）。
- **HTTP 全异步提交点重检**：不仅在 `await readReqBody` 后，更覆盖所有后续存在 `await` 的副作用提交点：
  1) `POST /api/attachments`：`await readReqBuffer(...)` 完成后、`handlers.saveAttachment` 前；
  2) 所有 JSON 写路由：`await readReqBody(...)` 完成后、执行副作用前；
  3) `POST /api/mobile/tasks/:id/prompt-answer`：在 `promptLocks` 排队且 `await read()` 完成后、`handlers.sessions.answerPrompt(...)` 写入 PTY 的同步前一行；
  4) `POST /api/tasks/:id/switch`：传入 `assertStillAuthorized` 回调，在 `await generateCard(...)` 等异步步骤完成后、启动新会话的同步前一行调用。
- **WS 同步废止与清空终端订阅**：
  - `revokeDevice` / `revokeAllDevices`：同步删除 `disk.devices`、清空 `approvedRedeems`、**同步 `wsMeta.delete(ws)`** 并发送 `{ t: 'revoked' }` + `close(4001)`；
  - 单设备降权、全局开关关闭或 `cockpit.json` 热重载导致有效模式降为 `'cockpit'` 时：**同步遍历所有受影响设备的 `wsMeta`，立即清空 `meta.watchedSessionId = null`**（立刻截断 `mobile.ts:1998` 的 `out` 终端输出推送）并推送更新后的状态；`ws.on('message')` 入口第一行亦同步调用 `assertDeviceAuthorized`。

#### `47801` 网关全量路由与 WS 权限矩阵

| 通道与路径 / 消息类型 | `cockpit` 受限模式 | `full` 显式授权模式 |
|---|---|---|
| `GET /api/mobile/session`、`POST /api/mobile/logout` | 允许（返回 `scope`、`effectiveMode`） | 允许 |
| `GET /api/state`、`GET /api/cockpit/state`、`GET /api/cockpit/runs/:id` | 允许（正向白名单脱敏） | 允许（正向白名单脱敏） |
| `POST /api/cockpit/playbooks/:id/trigger` | 允许（仅 `allowMobile: true` & `!approvalOnly` + 强参数校验 + 统一幂等） | 允许 |
| `POST /api/cockpit/schedules/:id/catchup`、`POST /api/cockpit/schedules/:id/dismiss` | 允许（统一幂等 + 跨设备补跑抢占） | 允许 |
| `POST /api/cockpit/approvals/:id/decision` | 允许（需 `allowMobileApprove === true` + 统一幂等 + 全链校验） | 允许 |
| `POST /api/cockpit/connectors/:id/refresh` | 允许（只读刷新，带速率限制） | 允许 |
| `GET /api/mobile/tasks/search`、`conversation`、`changes\|diff\|raw`、`prompt` | 允许（只读巡检） | 允许 |
| `POST /api/tasks/:id/approve` | 允许（既有任务验收通过，绑定 `phaseSince`） | 允许 |
| **`POST /api/tasks`**、`feedback`、`resume`、`switch`、`forward`、`prompt-answer`、`PATCH /api/tasks/:id`、`archive\|unarchive`、`POST /api/attachments` | **拒绝 `403` (`cockpit-restricted`)** | 允许 |
| **WS `ping`** | 允许 | 允许 |
| **WS `watch-term` / `unwatch-term` / `term-key` / `in` / `interactive-input` / `send-draft` / `create-task` 等一切未授权消息** | **拒绝**：回 `{ t: 'error', code: 'cockpit-restricted', message }` 并写审计日志 | 放行 `watch-term` / `unwatch-term` / `term-key` |
| **桌面端已禁止接口**（`/hook`, `/api/peer/*`, `/api/mobile/admin/*`, `/api/shutdown`, `/api/open`, `/api/dirs`, `/api/projects`, `DELETE /api/tasks/:id`, `/api/cockpit/locks/*/release`, `/api/cockpit/audit`, `/api/cockpit/reload`） | 始终 **`403`** | 始终 **`403`** |
| **撤销单设备 / 一键撤销全部设备** | 同步废止 WS 并 `close(4001)`，此后所有 HTTP/WS 立即 **`401`** | 同左 |

### 5.2 统一幂等、跨设备共享防重与审批卡双防 TOCTOU 协议

#### 5.2.0 统一幂等与跨设备防重契约（覆盖全部 6 个带副作用 Cockpit 接口）

以下所有写接口**强制**携带 `Idempotency-Key` 请求头（`^[A-Za-z0-9_-]{8,128}$`，缺失返回 `400`）：
- `POST /api/cockpit/playbooks/:id/trigger`
- `POST /api/cockpit/schedules/:id/catchup`
- `POST /api/cockpit/schedules/:id/dismiss`
- `POST /api/cockpit/approvals/:id/decision`
- `POST /api/cockpit/runs/:id/resolve`
- `POST /api/cockpit/locks/:lockKeyHash/release`（仅桌面 `47800`）

统一规则：
1. **跨设备统一命名空间（单人多端共享）**：Shoal 已配对手机与桌面同属同一用户，幂等作用域统一为 `scopeKey = sha256("${method}\n${normalizedPathname}\n${idempotencyKey}")`，并绑定 `requestHash = sha256(canonicalJson(normalizedBody))`。使用 **`tmp + fs.linkSync`** 原子发布占位文件 `{ scopeKey, requestHash, state: 'in_progress', createdAt, updatedAt }`：
   - 同 key 不同 `requestHash` → 返回 `409 Conflict`（`code: 'idempotency-payload-mismatch'`）；
   - `state === 'completed'` → 重放缓存的 `{ statusCode, responseBody }`（**通过 `47801` 返回时强制再过一次手机正向白名单投影**，绝不因首次为桌面端而泄露私有字段！）；
   - `state === 'in_progress'` → 返回 `409 Conflict`（`code: 'idempotency-in-progress'`）；
   - `state === 'unknown_outcome'` → 返回 `409 Conflict`（`code: 'idempotency-unknown-outcome'`，附 `runId`）。
   - 瞬时冲突（`runner-busy`/`repo-locked`/`quota-low`）在产生副作用前自动撤销 `in_progress` 占位。
2. **不同 `Idempotency-Key` 跨设备并发防重（业务级原子抢占）**：
   - **审批卡（`decision`）**：由一次性 `nonce` + 状态机原子消费保证仅 1 台设备成功，另一台返回 `409 approval-stale`；
   - **已错过补跑（`catchup`）**：请求体支持传入 `missedSlotKey`（缺省取当前 `missed.latestSlotKey`），通过 `claims/catchup-<hash(scheduleId + latestSlotKey)>.json` 原子硬链接抢占，两台手机用不同 key 并发补跑同一个错过槽，严格仅执行 **1 次**，另一台返回 `409 catchup-already-claimed`（附 `runId`）。

#### 5.2.1 审批卡签发（有界产物 + 动作指纹绑定）

确定性脚本将待审文件写入 `SHOAL_ARTIFACTS_DIR` 并在 `stdout` JSON 返回 `approvalRequest`。服务端签发校验链（任一步失败拒签并将 Run 置 `failed`）：
1. **有界产物限制**：最多 **16** 个文件、单文件上限 **1 MB**、总产物大小上限 **5 MB**；每个 `relPath` 经 `realpath` 校验严格位于 `runs/<runId>/artifacts/` 内；
2. **收尾剧本强校验**：`actionPlaybookId` 指向当前启用且 `kind === 'script'` 的 `actionPb`；审批卡 `riskLevel = actionPb.riskLevel`、`allowMobileApprove = actionPb.allowMobileApprove ?? true`；
3. **参数强校验**：按 `actionPb.paramsSchema` 校验并固化 `validatedActionParams`；
4. **动作定义指纹绑定**：`actionSpecSha256 = sha256(canonicalJson({ id, command, cwd, riskLevel, allowMobileApprove, lockMode, lockTarget, timeoutMs }))`；
5. **计算哈希与落盘**：计算单文件 `sha256`、总 `contentSha256`、`previewText`（<= 4 KB），签发 `approvalId`、`version = 1`、256-bit `nonce`、`expiresAt = now + clamp(ttlSec, 60, 3600) * 1000`，原子写 `run.json`（`awaiting_approval`）。

#### 5.2.2 审批决策校验与双防 TOCTOU 执行链（先抢资源 → 有界校验 → 写快照 → 消费 nonce）

在**单线程同步临界区**内严格按序执行：
1. **实时身份与当前动作权限重检**（手机端校验未撤销、未降权，且**实时读取当前配置中目标 `actionPb.allowMobileApprove !== false`**——即使旧卡签发时为 `true`，热重载降权后在执行和幂等重放前均立刻返回 `403 approval-desktop-only`）+ **5.2.0 统一幂等检查**。
2. **状态、版本与一次性 `nonce` 校验**（不符返回 `409 approval-stale` / `approval-nonce-mismatch`）。
3. **TTL 过期校验**（超 `expiresAt` 置 `expired`、销毁 `nonce` 并落盘 → `409 approval-expired`）。
4. **若 `decision === 'reject'`**：置 `rejected`、销毁 `nonce`、落盘、审计、幂等置 `completed` 并返回 `200`。
5. **若 `decision === 'approve'`**：
   - **Step 1 — 收尾剧本指纹校验**：核对当前配置中 `actionPb` 启用且实时指纹 `=== approval.actionSpecSha256`；不匹配置 `invalidated`、销毁 `nonce` → `409 approval-action-changed`。
   - **Step 2 — 先抢全局槽与持久化独占锁（`phase: 'preparing'`）**：同步调用 `tryAcquireExclusiveLock` 预占全局并发槽与目标仓库锁（双向检查无存活/退出中会话）；拿不到立即撤销临时 `in_progress` 幂等占位并返回 `409`（`runner-busy` / `repo-locked-by-session` / `repo-locked-by-run`），**审批保持 `pending` 且 `nonce` 完好**。
   - **Step 3 — 有界实时产物校验（读入内存 `Buffer`）**：在 `try/finally` 回滚保护内，逐文件复验边界与大小上限（单文件 `<= 1 MB`、总大小 `<= 5 MB`）并读入内存 `Buffer` 重算 `liveSha256`；缺失、超限或与 `approval.contentSha256` / `body.contentSha256` 不一致 → **同步释放刚抢的槽与锁**、将审批与 Run 置 `invalidated`、销毁 `nonce`、审计并返回 `409 artifact-tampered`。
   - **Step 4 — 冻结产物快照 + 冻结动作快照（失败自动回滚锁）**：构造不可变 `approvedActionSnapshot`；先清理再建 `runs/<runId>/approved-snapshot-<approvalId>/`，写入已验 `Buffer`（只读 `0o444`）与 `manifest.json`；若发生任何 I/O 异常 → **同步回滚释放槽与锁**、清理残缺快照、撤销 `in_progress` 幂等占位、保持审批 `pending` 与 `nonce` 完好，返回 `500`。
   - **Step 5 — 原子消费 `nonce` + 锁推进至 `running` + 异步启动**：
     - 同步消费审批（`status = 'approved'`、销毁 `nonce`、持久化 `approvedActionSnapshot`、`run.status = 'approved_executing'`）并原子写 `run.json`；
     - 同步将锁文件原子推进为 `phase: 'running'`，直接用冻结的 `approvedActionSnapshot` 异步启动子进程（**绝不回查热配置**），写入 `pid`/`pgid`；
     - 幂等置 `completed`（含 `202` 响应体）、写审计日志，**立即返回 HTTP `202 Accepted`**（`47801` 经正向白名单投影返回）。

### 5.3 移动端正向白名单投影与 HTTP/WS 接口契约

#### 强制正向白名单脱敏（覆盖所有 `47801` HTTP 响应、幂等重放与 WS 推送）

- **全量 Cockpit HTTP 响应与重放投影**：所有 `47801` Cockpit 接口（`GET /state`、`GET /runs/:id`、`POST /trigger`、`POST /catchup`、`POST /approvals/:id/decision` 的 `202` 与幂等重放）**禁止对 `CockpitRunRecord`/`CockpitApprovalRecord` 做 `...spread`**，必须统一经过正向字段白名单投影函数 `projectCockpitSnapshotForMobile` / `projectRunForMobile` / `projectApprovalForMobile`：
  - `CockpitRunMobileView` **仅保留**：`runId`, `playbookId`, `playbookName`, `kind`, `riskLevel`, `trigger: { source, scheduleId?, slotKey? }`, `groupId?`, `projectId?`, `status`, `linkedTaskId?`, `linkedSessionId?`, `createdAt`, `startedAt?`, `finishedAt?`, `summary?`（脱敏）, `errorCode?`, `error?`（固定受控文案/强力脱敏）, `cards?`（脱敏）, `approval?`（`projectApprovalForMobile`）, `resolution?`；
  - 彻底剔除 `approvedActionSnapshot`、`command`、`cwd`、`canonicalLockKey`、`pid`、`pgid`、`actionPlaybookId`、`actionSpecSha256`、`validatedActionParams`、`snapshotDirRel`、`configPath`、`projectsRegistry.path`、`approvalOnly` 及非 `allowMobile` 剧本。
- **`sanitizeSnapshotForMobile`**：显式将 `s.cockpit` 替换为 `projectCockpitSnapshotForMobile(s.cockpit, scrubber)`，不经 `...rest` 透传。
- **`filterAndSanitizeMobileServerMsg` / `sanitizeServerMsgForMobile` 显式白名单（兼顾 T6 零回归）**：
  - 改为**正向白名单分发（未列入的类型默认返回 `null` 丢弃）**，显式放行全部现有手机依赖类型：`snapshot`、`project`、`project-removed`、`task`、`task-removed`、`card`、`session`、`settings`、`clis`、`git`、`quota`、`telemetry`、`context`、`activity`、`out`（受 `watchedSessionId` 控制）、`pong`、`revoked`，以及新增 `cockpit`（走 `projectCockpitSnapshotForMobile`）与 `error`（走 `scrubErrorForMobile`）；`role*`/`room*`/`replay`/未来未知类型默认丢弃。
- **强化路径脱敏**：手机端 scrubber 除既有 `stateDir`、`extraDirs`、盘符与常见 POSIX 前缀外，增加对 `projectsRegistry` 路径及通用多段绝对路径的剥离，且未识别的内部异常一律折叠为固定中文短文案，不透传原始 `stderr` 或堆栈。

#### 桌面端 `47800` 完整新增 API（写接口强制校验合法 `Origin`）

- 规则：`/api/cockpit/*` 的 `POST`/`PATCH`/`DELETE` 请求**必须携带 `Origin` 头且命中 `allowed`**（缺失或非法一律 `403`），不影响原有 `/api/*` 路由对无 `Origin` 的兼容。
- 接口：`GET /api/cockpit/state`、`GET /api/cockpit/runs/:id`、`POST /api/cockpit/reload`、`POST /api/cockpit/connectors/:id/refresh`、`POST /api/cockpit/playbooks/:id/trigger`、`POST /api/cockpit/schedules/:id/catchup`、`POST /api/cockpit/schedules/:id/dismiss`、`POST /api/cockpit/approvals/:id/decision`、`POST /api/cockpit/runs/:id/resolve`、`POST /api/cockpit/locks/:lockKeyHash/release`、`GET /api/cockpit/audit?limit=100`、`POST /api/mobile/admin/devices/:id/scope`、`POST /api/mobile/admin/config`（扩展 `allowFreeTaskCreation`）。

#### WebSocket 增量协议扩展（`shared/protocol.ts`）

- `Snapshot` 新增可选字段：`cockpit?: CockpitSnapshot`；
- `ServerMsg` 新增 `{ t: 'cockpit'; cockpit: CockpitSnapshot }` 与 `{ t: 'error'; code: string; message: string }`。

---

## 6. 桌面端与手机端最小改动 UI 方案

### 6.1 桌面端（`web/src/App.tsx` + `web/src/CockpitView.tsx` + `web/src/SettingsView.tsx`）

1. **顶栏 View Tabs**：新增「今日驾驶舱」（`data-testid="tab-cockpit"`），带微标计数（`待审批数 + 已错过调度数 + unknown_outcome/stalled 数`）。默认启动保持原 `view === 'work'`，零破坏现有 E2E。
2. **`CockpitView.tsx`**：
   - **顶部摘要带**：模型池实时额度条（展示各池最高未过期窗口已用百分比、重置倒计时与采样时间；超阈值提示「建议延后」）、刷新连接器、重载配置、私有配置状态胶囊（配置损坏时醒目展示诊断提示）。
   - **优先动作区（Action Required）**：待审批卡（风险标签、目标标签、产物预览、SHA-256 指纹、TTL 倒计时、通过/拒绝）、已错过调度条（错过次数、原因、一键补跑/忽略）、异常核查与污染锁释放条（支持 `resolve` 与桌面端强制 `locks/:hash/release`）、Shoal 待办联动条（汇总现有 `needsYou`/`reviewing` 直达工作台）。
   - **按赛道分组总盘**：每赛道展示项目芯片、连接器只读卡片（单连接器失败独立降级卡 + 重试）与白名单剧本「一键发车」按钮（参数弹窗 + 分级二次确认 + 低额度提醒）。
   - **近期运行记录折叠区**：展示最近 20 条 Run 的时间、来源、状态与摘要。
3. **工作台侧栏分组（最小改动）**：仅当 `cockpit.projectGroups` 存在外部只读映射时，项目列表顶部提供「按赛道分组 / 平铺」轻量切换（无私有配置时 DOM 100% 保持原状）。
4. **设置页手机管理（`SettingsView.tsx`）**：新增「允许手机自由创建全权限任务」独立开关、单设备 `驾驶舱模式 / 全权限` 权限切换、以及「一键撤销全部设备」按钮。

### 6.2 手机端（`web/src/mobile/MobileApp.tsx` + `MobileHome.tsx` + `MobileCockpit.tsx`）

1. **首页 Tab 扩展**：在 `MobileHomeTab` 中加入 `'cockpit'`（标签「今日」）。
   - `effectiveMode === 'cockpit'` 时默认首屏为「今日」，隐藏「+ 新建任务」按钮及任务详情页自由输入/终端抽屉（保留只读查看与既有任务「通过」验收）；
   - `effectiveMode === 'full'` 时默认首屏仍为 `'active'`，所有原有交互 100% 保持不变。
2. **`MobileCockpit.tsx`**：顶部模型池余量胶囊 + 置顶待审批卡（自动生成并防重复用 `Idempotency-Key`）+ 已错过待补跑 + 今日例行连接器卡片 + 白名单剧本参数发车抽屉。

---

## 7. 两条真实日常流端到端样板（私有配置验证方案，不入仓）

在验收阶段于用户本机私有配置（或独立临时目录）跑通 2 条端到端样板：

1. **样板流 A：每日增长开局清单**：Cron（09:00，`misfire: skip`）跑确定性只读脚本产出今日清单卡片并推送手机；连接器 v0 只读包装调用 `python lb.py report --json`（严禁 `lb next`）展示在对应赛道；白名单按钮一键发车受控交互会话（带额度提醒，不自动切 CLI），必要时走审批卡闭环。
2. **样板流 B：站点到期复盘提醒**：Cron（09:15，`misfire: skip`）跑确定性只读脚本扫描站点到期节点产出提醒卡片；卡片内白名单按钮带参拉起指定项目复盘会话，受双向真实仓库路径互斥锁保护。

---

## 8. 实施拆解顺序与必过验收测试映射

### 8.1 分步实施顺序

1. **Step 1 — 协议与配置底座**：扩展 `shared/protocol.ts`；实现 `server/cockpitConfig.ts`（fail-closed 文件存在性检测 + 强校验 + 零依赖只读 YAML/JSON 解析器 + 赛道单向映射）及单测。
2. **Step 2 — 内存热路径 + 持久化双向锁、退出确认与连接器 v0**：实现 `server/cockpitLock.ts`（物理锁键 + 热重载保留别名、两阶段锁 `preparing`/`running`、`SessionManager` 覆盖 `closingSessions` 的底层守卫、全局并发上限 1、统一退出确认、人工释放）与 `server/cockpitConnectors.ts` 及单测。
3. **Step 3 — Run 账本、原子硬链接幂等、审批卡双防 TOCTOU 与调度器**：实现 `server/cockpitRuns.ts`（`tmp + fs.linkSync` 原子发布、跨设备共享防重、先抢锁再有界校验写双快照、全断点崩溃恢复、14 天清理、审计日志）与 `server/cockpitScheduler.ts`（全分支先查 `claims/`、`misfire=skip`）及单测。
4. **Step 4 — 总控台控制器、HTTP/WS 挂载与 `47801` 权限隔离**：实现 `server/cockpit.ts`，接入 `server/http.ts`（`47800` 写接口强制 `Origin`）、`server/sessions.ts`（底层同步守卫 + `closingSessions`）、`server/mobile.ts`（fail-closed `resolveEffectiveMobileMode`、全异步提交点重检、WS 同步清订阅、正向白名单响应与重放投影、撤销立即 `401`）与 `server/notify.ts`，补齐集成测试。
5. **Step 5 — 桌面端与手机端 UI**：实现 `web/src/CockpitView.tsx`、`web/src/mobile/MobileCockpit.tsx`，最小化接入 `App.tsx`、`SettingsView.tsx`、`MobileApp.tsx`、`MobileHome.tsx`，真实渲染与截图验收。
6. **Step 6 — 6 项必过验收测试与全量回归**：执行 `npm run typecheck`、`npm test`、Playwright E2E 与 6 项门禁场景专项测试，确认零回归（不执行 commit/push）。

### 8.2 6 项发布门禁验收矩阵

| # | 验收场景 | 测试落点 | 核心断言 |
|---|---|---|---|
| **T1** | 休眠跨过多次调度唤醒防风暴（`misfire=skip`） | `server/cockpitScheduler.test.ts` | 固定时区 `Asia/Shanghai`，虚拟时钟从 `2026-06-01T08:59:00+08:00` 一次跳跃至 `2026-06-03T09:30:00+08:00`（跨越 6/1、6/2、6/3 三个 `09:00` 槽）；自动执行次数 === `0`，`missedCount === 3`；已落盘 `claim` + `run.json` 但游标未更新的槽重启后绝不重计 `missed`。 |
| **T2** | 抢占运行后未落盘产物即重启服务 | `server/cockpitRuns.test.ts` | 模拟孤立计划槽 `claims/slot-*`、孤立补跑 `claims/catchup-*`、无锁只读 Run、直接 `trigger` 独占脚本运行中崩溃（锁已推进 `running`）、审批准备期（`preparing` + `awaiting_approval` / `approved_executing`）崩溃与遗留 `in_progress` 幂等后重启：孤立计划槽转 `missed`、孤立补跑 claim 删除恢复可补跑、`preparing` 锁按 4 格矩阵自动释放不死锁（`approved_executing` 转 `failed` `aborted_before_spawn`）、无锁 Run 转 `unknown_outcome`、直接 `trigger` 与审批执行期独占锁 Run 均转 `stalled` 且锁保持 `tainted`（阻止同仓新脚本/会话/群聊，桌面 `locks/:hash/release` 或 `resolve` 可解除）、遗留幂等转 `unknown_outcome`，绝不静默重跑。 |
| **T3** | 双设备/弱网重复点击触发与审批 | `server/cockpit.test.ts` | 使用**两台不同已配对设备**（`deviceA` 与 `deviceB`）并发发起同 `Idempotency-Key` 触发 → 仅执行 **1 次**；同 key 换 payload → `409 idempotency-payload-mismatch`；两台设备不同 key 并发补跑同一 missed 槽 → 仅 1 次成功，另一次 `409 catchup-already-claimed`；不同 key 并发审批同卡 → 仅 1 次 `202`，另一次 `409 approval-stale`；槽忙/仓锁时审批 → `409` 且 `nonce` 保持有效。 |
| **T4** | 审批卡产物篡改、动作定义变更或超 TTL | `server/cockpitRuns.test.ts` + `server/cockpit.test.ts` | 改 `artifacts/*` 1 字节后批准 → `409 artifact-tampered` + `invalidated`（同时放锁）；热重载改收尾剧本 `command` 后批准 → `409 approval-action-changed` + `invalidated`；批准后立刻热重载或修改原 `artifacts/*`，异步执行的收尾脚本仍严格运行冻结 `approvedActionSnapshot` 与 `approved-snapshot-<approvalId>/`；超 `expiresAt` → `409 approval-expired` + `expired`。 |
| **T5** | 驾驶舱手机调用旧自由建任务（HTTP+WS）被拒 + 脱敏 + fail-closed + 撤销立即 `401` | `server/mobile.test.ts` | `cockpit` 模式（含 `cockpit.json` 语法损坏的 fail-closed 场景）调用 `POST /api/tasks`、`feedback`、`forward`、`switch`、`prompt-answer`、`attachments` 均 `403 cockpit-restricted`；WS 发 `term-key`/`in`/`watch-term` 返回 `{ t: 'error', code: 'cockpit-restricted' }` 且不写 PTY；手机 `GET /api/state`、`GET /api/cockpit/state`、`202` 审批响应及其幂等重放、WS `cockpit` 快照零绝对路径/零 `command`/零 `approvedActionSnapshot`/零非白名单剧本；降权同步清 `watchedSessionId`；撤销设备同步废止 WS、收 `revoked` 关闭且后续 HTTP（含异步提交点）立即 `401`。 |
| **T6** | 无私有配置洁净环境启动零回归 | `server/cockpit.test.ts` + 现有 `npm test` + Playwright E2E | 空 `<stateDir>`（无 `cockpit.json`）启动 Shoal，原有平铺项目列表、建任务、群聊、配额、设置、`47800`/`47801`（含 WS `task-removed`/`project-removed`/`git`/`quota`/`unwatch-term`）全部原有单测（含 `mobile.test.ts`）与 E2E 全绿，零错误日志、零个人硬编码。 |
