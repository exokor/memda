# 功能列表

[English](FEATURES.md)

本项目由两个协同工作的产品组成：

- **CTM（Coding Task Manager）**：在浏览器里管理 AI 编程 agent 的任务管理器兼终端复用器。
- **Memda**：本地优先的个人 AI agent。它用你的工作数据建立一个可搜索的"第二大脑"，供聊天、定时任务和编程 agent（通过 MCP）使用。

所有组件都运行在你自己的机器上，数据存放在本地 SQLite 数据库中（默认位于 `~/.memda/data`）。LLM 提供商和各项集成只与它们各自的服务通信。

> 标记说明：**（需开启）** 表示默认关闭，需要设置开关或做配置；**（实验性）** 表示功能较新或仍在调整；**（macOS）** 表示仅支持 macOS。

---

## 第一部分：CTM（Coding Task Manager）

### 1.1 支持的编程 agent
- **可直接启动的 agent**：Claude Code、Codex、Gemini CLI、OpenCode、Cursor Agent、Memda，以及普通 shell。
- **审批提示识别**：支持多种 agent CLI 的权限审批提示，包括 Claude Code、Codex（CLI 与 MCP）、Cursor、OpenCode、Gemini、Kimi、Amazon Q、Aider、Cline、Copilot。
- **版本检查与自动更新**：检查各 agent CLI 的版本并自动更新，附带升级规划。
- **Hook 与 skill 安装**：为 Claude Code、Codex、OpenCode 安装 hook，并为 Claude Code 和 Codex 安装内置 skill。
- **Codex 集成**：app-server 客户端、审批桥接、会话存储清理。
- **Claude Desktop 导入**：把 Claude Desktop 对话 fork 成可恢复的 Claude Code 会话。

### 1.2 会话与终端复用
- **浏览器终端**：服务端用 node-pty，浏览器端用 xterm.js，通过 WebSocket 连接。多个 agent 可以并排运行。
- **重启不丢会话**：会话宿主运行在独立进程中，服务重启后会交接并重新接管。
- **历史回放**：回滚缓冲归档与历史回放，底层是分页的对话存储。
- **恢复会话**：支持恢复与还原，也能根据已存储的对话记录重建会话。
- **会话搜索**：关键词搜索，以及覆盖全部会话历史的 AI 搜索。
- **AI 自动命名**：会话改名会同步回该 agent 自身的会话。
- **会话站会（Standup）**：一个总控视图，显示哪些会话需要处理、哪些在等你回复。
- **项目与工作区**：自动发现、分组，可把会话重新指向其他目录。
- **状态标签**：每个会话显示 git 状态、token 用量和上下文窗口占用。
- **子 agent 树**：agent 派生的子 agent 显示在侧边栏，并有审阅面板。
- **其他**：图片粘贴与附件、语音输入、会话导出、收藏。

### 1.3 Worktree 管理
- **Git worktree 面板**：创建、同步、合并、提 PR、清理、接管、恢复。
- **状态一目了然**：可合并（Ready to merge）、落后于 main（Behind main）、有未提交改动（Dirty）。

### 1.4 提示词（Prompts）
- **提示词库**：富文本编辑器，支持文件夹、标签、版本历史、差异对比和备份。
- **一键发送**到任意会话，保证只提交一次（exactly-once），出错可恢复。
- **提示词收割（Harvest）**：从历史会话中提取可复用的提示词。
- **使用统计**：哪些提示词被哪些会话用过、用了多少次。
- **自动补全**提示词和 skill，并提供提示词 Copilot 面板。

### 1.5 提示词队列
- **批量发送**：把多条提示词依次发给一个会话，通过空闲和完成检测决定何时发下一条。
- **持久化到 SQLite**，重启后队列仍在。手机端也能用。

### 1.6 审批与权限
- **Shadow Approver**：从你的审批历史中学习，自动回答安全的权限请求。每个 AI 决策都带置信度。
  - 标签页：待处理（Pending）、已学规则（Learned Rules）、决策（Decisions）、历史扫描（History Scan）、黑名单（Blocklist）。
- **Bash 命令分析**：用 tree-sitter-bash 解析命令，按作用范围判断风险。
- **规则分级**：低、中、高三档风险，可按项目或全局生效。
- **规则整理**：合并相似规则，并用 AI 优化规则。
- **权限管理器**：搜索、筛选规则，导入或导出 Claude Code 的 settings 文件。
- **安全护栏**：黑名单、自动审批校验器、熔断器、审计账本。
- **手机审批**：通过 Web Push 在手机上审批。

### 1.7 代码审查
- **审查面板**：跨多个仓库的行内 diff 和评论，未跟踪文件也包括在内。
- **文档审查**：对渲染后的 Markdown 或 HTML 块评论，并可直接编辑工作文件。
- **交给 agent 修改**：把审查意见发送给编程会话，让 agent 去实现。手机端也能审查。

### 1.8 手机与远程访问
- **手机 PWA（`/m/`）**：agent 列表、状态、搜索、Memda、队列，支持离线发件箱和自动重连。
- **配对与推送**：扫二维码配对手机，并接收 Web Push 通知。
- **内网穿透**：Microsoft Dev Tunnels、Tailscale（含证书监管）、Cloudflare Tunnel + Access。
- **身份验证**：Microsoft OIDC 主人登录，以及设备凭证。
- **多机同步与实例切换**。**（需开启）**

### 1.9 洞察、用量与成本
- **会话洞察**：用 AI 分析你使用 agent 的方式，给出工作流和成本方面的建议。
- **用量统计**：按会话、提示词、任务、agent、模型统计，包含缓存计费和价格表。
- **预算与账单**：预算和账单报告、上下文窗口预算，以及内置的 OpenTelemetry（OTLP）接收器。

### 1.10 模型路由与委派
- **Models 页面**：模型注册表、健康状态、网关、工作流、策略、测量数据。
- **本地模型代理**：提供 Anthropic 风格和 OpenAI Responses 风格两种接口，带请求预算和遥测。
- **会话中途切换主模型**（Claude Code 和 Codex）。
- **委派 worker**：把任务说明交给 worker agent 执行，可指定模型、推理强度和沙箱配置，worker 完成后返回报告。
- **智能路由**：在模型和 agent 之间智能路由。**Helper rules** 把工作交给更便宜的辅助模型，并用抽检评分器把关。**（实验性）**

### 1.11 可靠性与运维
- **重启保护**：有活跃会话时拒绝重启，除非强制执行。
- **数据库与备份**：SQLite 单写入 worker 加读连接池，在线备份，备份管理面板。
- **监控与诊断**：看门狗和死人开关（dead-man）监控，以及一组诊断接口。
- **在界面中检查并应用更新。**

---

## 第二部分：Memda 个人 AI agent

### 2.1 数据源与数据导入
- **Slack**：OAuth 连接；导入提及、私信和历史消息，游标在崩溃后不丢失；可回填全部历史；可实时搜索和读取消息串。**（需开启）**
- **Google Workspace**：通过 `gws` CLI 同步多个账号的 Calendar、Gmail 和 Drive。
- **macOS 日历（EventKit）**：读取 Google、iCloud、Outlook 日历，增量同步。**（macOS，需开启）**
- **macOS 邮件**：收件箱分拣、起草回复、发送。**（macOS）**
- **iMessage**：读取本地 Messages 数据库。**（macOS）**
- **编程 agent 历史**：把 Claude Code、Codex、Gemini、OpenCode 的会话记录导入记忆。
- **聊天导出**：支持 ChatGPT 和 claude.ai 导出文件，以及纯文本。
- **文件导入**：按 glob 规则导入一个文件夹里的文本、代码或 CSV 文件。
- **Webhook 接入**接口。
- **连接健康检查**：定期探测各连接，连接降级或需要重连时，暂停依赖它的任务。
- **插件系统**：数据源适配器、消息通道和 LLM 提供商都是经过清单校验的插件。另有一个小型插件宿主（plugin host），让 CTM 和 Memda 从 `~/.memda/config.json` 或环境变量 `MEMDA_PLUGINS` 加载与具体环境相关的扩展，例如凭证检测器、受管 MCP 服务器、聊天工具、skill 目录、审批风险覆盖和网络策略。详见 `packages/shared/plugin-host/README.md`。

### 2.2 大脑：记忆与知识图谱
- **本地 SQLite 大脑**：WAL 模式和 FTS5 全文索引，一个写入 worker 加多个读取 worker。
- **混合检索**：全文检索、BM25 和向量嵌入结合。
- **知识抽取**：抽取事实和关系，并标注是谁说的。整合时对事实做确认、替代或新增，并检测互相矛盾的信息。
- **实体与时间线**：实体链接与归一化、知识时间线、实体关系图查询。
- **人物洞察**：人物、人际关系和沟通模式。
- **后台循环**：think（知识抽取）、reflect（长篇综合与每日总结）、backfill（为旧记忆分类并生成向量）、每小时一次的记忆整合。
- **数据保留与隐私**：按时间清理旧数据、每日备份、记忆删除与彻底清除。

### 2.3 聊天
- **有据可查的聊天**：基于你自己的数据回答并附引用，SSE 流式输出，对话线程持久保存。
- **工具调用**：shell、文件读写、补丁、LSP、浏览器自动化，以及任何已配置的 MCP 服务器。
- **其他**：附件、语音输入优化、回答语言控制。
- **工作流路由**：把请求匹配到已保存的工作流并执行。

### 2.4 Skills（内置 14 个）
每个 skill 是一个带 YAML frontmatter 的 `SKILL.md` 文件，可以以脚本、agent 或 CTM-manager 三种方式运行，支持单独的认证配置，也可以从远程 skill 仓库安装。

| Skill | 用途 |
|---|---|
| `morning-briefing` | 晨报：日历、Slack、任务和待解答问题 |
| `weekly-reflection` | 周回顾：本周规律、决策和待跟进事项 |
| `memory-search` | 多查询记忆检索并汇总 |
| `email-digest` | 邮件分拣和回复起草 **（macOS）** |
| `google-calendar` | 通过 EventKit 同步日历 **（macOS）** |
| `gws-workspace` | 通过 `gws` 同步 Google Calendar、Gmail 和 Drive |
| `slack-backfill` | 回填 Slack 全部历史 |
| `file-ingest` | 把文件夹导入为记忆 |
| `coding-agent` | 拆解任务、交给 Claude Code 执行、验证、交付 |
| `query` | 查看 CTM 会话摘要 |
| `skill-creator` | 生成新 skill 的脚手架 |
| `install-skill` | 从远程仓库安装 skill |
| `model-facts-sync` | 从 LiteLLM 同步模型的上下文长度和价格 |
| `meta-harness-proposer` | 根据运行轨迹提出 harness 改进方案 **（实验性）** |

Skill 只有在你配置了计划时才会定时运行。

### 2.5 任务与调度
- **数据驱动的任务引擎**：动作可以是提示词、skill 或内置动作；触发方式为一次性、固定间隔或按日历；结果投递到收件箱、对话线程，或不投递（静默）。
- **失败策略**：退避重试，连续失败后自动暂停，并用半开探测试探恢复。
- **其他**：休眠唤醒后补跑错过的任务，保留运行历史，可立即运行，保存运行产物。
- **稳定性**：资源调控、僵尸任务检测与自愈、断点续跑。

### 2.6 MCP 服务器（38 个工具）
- **传输方式**：stdio（`packages/agent/bin/memda-mcp-stdio.js`，带只读降级模式）、HTTP（`/mcp`），以及让多个会话共用一个进程的共享网关。
- **记忆**：`search_memories`、`remember`、`ask_memda`、`entity_search`、`entity_graph`、`knowledge_query`、`knowledge_timeline`、`list_people`、`get_brief`、`brain_stats`。
- **上下文路由**：`memda_context_hint`、`memda_lookup_context`、`memda_route_query`、`memda_user_profile`、`memda_postflight_check`、`memda_context_pack` 等。
- **编程会话**：`memda_search_sessions`、`memda_get_session`、`memda_ctm_context`，以及会话日记。
- **实时数据源**：Slack 搜索与读取消息串、iMessage 搜索 **（macOS）**。
- **Worker 委派**：委派实现任务，并查看、停止或恢复 worker。
- **插件 hook**：为 Claude Code 和 Codex 提供 hook，自动写入会话记忆。
- **MCP 客户端**：Memda 自己也能调用外部 MCP 服务器，例如 Slack、GitHub。

### 2.7 消息通道与对外操作
- **消息通道**：iMessage **（macOS）**、Telegram。
- **带策略与审批的对外操作**：Slack、邮件、日历、提醒事项、通知、短信。所有操作都记入账本。

### 2.8 编程编排
- **Memda 本身也是编程 agent**：回合循环、工具注册表、权限服务、shell 沙箱、快照、逐级验证。
- **Shell 权限规则**：兼容 OpenCode 格式，写在 `~/.memda/permissions.json` 或 `<project>/.memda/permissions.json`。
- **调用外部 agent**：Claude Code、Codex、Gemini。
- **其他**：项目记忆、`AGENTS.md` 自动生成、LSP 集成、前端与浏览器验证。

### 2.9 LLM 提供商与模型管理
- **提供商**：Anthropic、OpenAI、Google、DeepSeek、Moonshot、Ollama、LM Studio、MLX；Claude CLI 和 Codex CLI 也可以作为后端。
- **网关**：Portkey 和自定义网关请求头。
- **模型管理**：模型目录（价格与上下文长度）、路由策略、降级链、重试、背压控制。
- **用量与成本统计。**

### 2.10 评测 **（实验性）**
- **基准测试**：SWE-bench（Docker）、HumanEval、LiveCodeBench。
- **对比与召回**：模型对比和知识召回评测。
- **每周评测循环与晋升门禁**。**（需开启）**

### 2.11 安全与可靠性
- **安全防护**：密钥脱敏、SSRF 防护、外网访问防护、审计日志。
- **使用遥测**（需主动开启）：默认关闭，也没有内置的上报地址。要开启匿名化的使用事件（不含消息内容和 API key），设置 `MEMDA_TELEMETRY=1` 和 `MEMDA_TELEMETRY_URL`。
- **进程健康**：存活与就绪检查、崩溃循环退避、SQLite 连接预算。

---

## 第三部分：安装与部署

- **轻量安装器**（`create-memda`，v1 仅支持 macOS）：`install [dir]` 把源码下载到 `~/memda-oss/source` 并运行 `npm ci`。其他命令：`update`、`start`、`stop`、`status`、`doctor`、`uninstall`。数据放在 `~/memda-oss/data`，与已有的 `~/.memda` 互不影响。安装器不会注册 LaunchAgent。
- **从源码目录运行**：先 `npm ci`，再 `npm start`。CTM 会启动并监管 Memda。
- **自动配置 MCP**：为 Memda 找到的编程 agent 客户端写入 MCP 配置。设置 `MEMDA_MCP_AUTO_CONFIG=0` 可关闭。

## 运行要求

- **Node.js**：24.22.0 或更高版本。源码检出接受不低于该下限的任意版本；`.node-version` 中是推荐版本。
- **操作系统**：macOS。v1 仅支持 macOS；依赖 macOS 专有接口的功能会标注 **（macOS）**。
- **原生依赖**：`node-pty`、`better-sqlite3`、`koffi`、`puppeteer`。
- **LLM 提供商**：API key、CLI 登录（Claude 或 Codex），或本地模型（Ollama、LM Studio、MLX），三选一即可。
- **可选账号**：Slack、Google Workspace（`gws` CLI）、Telegram，以及用于手机访问的内网穿透服务。
