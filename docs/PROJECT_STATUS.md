# 拾光项目状态与交接

## v2.2.2 专项审计修复与工程治理（2026-12-26，已合入 main）

基于正式发布基线 `main` / `v2.2.2`（`1b0ec8f`）在工作分支 `feat/v2.2.2-audit-fixes` 完成用户确认的 7 项专项优化，以及预览实测反馈的跨块样式闭包修复（`f42e4e4`）；经 `preview/orbstack` 远端 `Preview checks`（Run `51894186102`）与用户本机预览验收通过，获用户明确授权经 Pull Request 全量 `CI` 合入 `main`；本次不升级应用版本号，不改动 GitHub Release。按用户明确指示，**未改动**个人记忆后台队列（`memoryExtractor.ts`）以及 PWA `storage.persist()` / 快照 Blob 去重。

- **备份可恢复性与纵深安全**：导出 `.skbak` 增加与解压上限对齐的体积预检（`data.json` ≤ 128 MiB、单附件 ≤ 16 MiB、总解压 ≤ 256 MiB），附件写入入口补齐单附件 10 MB 校验；加密包升级至版本化包头 `SKBAK2E:`（600,000 次 PBKDF2-SHA256，兼容旧 `SKBAK1E:` 解密与 Android 邮箱加密头校验）；恢复时校验分类图标白名单与账单/还款/标签引用完整性；WebDAV / S3 / QQ 邮箱凭据读取与删除强制校验目标绑定。
- **报销结清与会话授权边界**：报销管理页待报销总额、预填与上限均扣减已退款金额，提交失败明确提示错误并加防重锁；修复 `agent-lite` 退出聊天/重置会话后的授权同步、API Key 变更后的会话授权失效、`query_habits`/`query_plans`/`query_life` 字段披露、以及 `ledger_trial` 取消时的原状态污染。
- **代码架构、首屏体积与 PWA 热更新保护**：清理孤儿模块 `shortVoice` 与未引用导出并格式化 `lifeAi.css`；拆分 `agentLite/tools` 与 `lifeChat` 大模块并按需懒加载扩展任务引擎；将非首屏主标签页与子页改为按需懒加载，主包 JS 由 `757.68 kB`（gzip `258.20 kB`）压缩至 `402.51 kB`（gzip `138.19 kB`，约 `-46.9%`），主 CSS 由 `132.59 kB` 压缩至 `58.65 kB`（约 `-55.8%`）；归位 `.sr-only`、`textarea.note`、独立 `credit.css` 与 `.lf-sheet-head` 跨块样式并新增 `css-chunk-closure.test.ts` 防回归守卫；PWA 热更新检测打开中的抽屉/弹窗或未保存输入草稿时延后自动刷新并提示手动刷新按钮。
- **质量门禁、CI 效率与仓库治理**：新增 `app/tsconfig.test.json` 与 `npm run test:typecheck`（全量测试文件类型错误清零）；将遗漏的 `test_assistant_plans.py`、`test_swipe_dismiss.py` 纳入 `e2e/run_all.py` 并增加 E2E 全量注册防回归单元测试；修复报表跨夏令时（DST）周标签与分桶日差并新增 3 时区 DST 单元测试；将 `@capacitor/cli` 移入 `devDependencies` 并通过精确 `overrides` 清零全部 8 项 `npm audit` 漏洞（0 high / 0 moderate / 0 low）；CI 复用单次 `app/dist` 构建产物并同步加固 `preview.yml`；启用 GitHub `main` 分支保护、关闭 Issue `#5` 并清理 21 个历史远端功能分支；归档 `v1.17.1` 及以前交接历史至 [docs/archive/PROJECT_STATUS_ARCHIVE.md](archive/PROJECT_STATUS_ARCHIVE.md)。
- **验证与未验边界**：已完成敏感信息与全历史扫描、`npm audit`（0 漏洞）、`tsc`（源码+测试）、全量单元测试（241 文件 / 3,279 项）、3 时区离线 AI 评测、`agent-lite` 离线评测（40/40）、生产构建、Android `cap sync` + `:app:testDebugUnitTest`、4 视口（360 / 390 深色 / 430 / 1280px）真实浏览器验收及用户本机网页预览验收；主分支全量回归以对应 PR 及 `main` 完整 `CI` 为准。Android 真机覆盖安装升级以及真实百炼/WebDAV/S3/QQ 邮箱联调待后续发版或真机验收。

## v2.2.2 个人记忆与会话授权（2026-12-23）

基于预览提交 `5452416` 准备正式版，Android 版本码 `20202`。个人记忆整理和聊天共用生活 AI 状态。普通聊天可按资料范围授权当前会话向指定模型自动发送，默认关闭。日记及逐笔金额仍需单独确认。修正账单试算范围、历史信息重复发送和中断后的发送状态提示。详见[发布指南](release.md)。

## v2.2.1 拾光 AI 资料核对（2026-12-23）

基于预览提交 `96aa5d2` 准备正式版，Android 版本码 `20201`。普通 AI 聊天区分本机读取与模型回传核对，支持「只看本机」硬终止与最小汇总默认外发，跨轮剥离旧工具原文载荷，并补齐 6 态账单外发状态提示。详见[发布指南](release.md)。

## v2.2.0 个人记忆管理与连续对话（2026-12-22）

基于 `main` 的 `f867686`（[PR #25](https://github.com/luwenyan02/Gleam/pull/25)），版本升至 `2.2.0`（Android 版本码 `20200`）。功能包括自动记忆（L0/L1/L2）、全屏管理页（`sp-memory`）、历史聊天整理、去重瘦身与同会话纯文字上下文恢复。发布准备同步将 `plist` 固定到 `5.0.1`（修复 GHSA-rwwr-mcmf-whxp）。正式附件与验证范围见 [GitHub Releases](https://github.com/luwenyan02/Gleam/releases)。

## v2.1.1 全站文案与中文自然换行发布（2026-12-20）

整合 [PR #23](https://github.com/luwenyan02/Gleam/pull/23)（`29ae320`，全站说明文案精简与窄屏折行/截断修复）与 [PR #24](https://github.com/luwenyan02/Gleam/pull/24)（`18c18e0`，移除全局正文 `text-wrap: balance` 并精简弹框抽屉文案），版本 `2.1.1 / 20101`，沿用原 F979 证书签名发布。详见[发布指南](release.md)。

## v2.1.0 稳定性、性能与平台安全加固（2026-12-19）

基于 `preview/orbstack`（`5200716`）整合 v2.0.1 热修与 v2.1.0 加固，版本 `2.1.0 / 20100`。覆盖流式解包限额、导入导出加固、统计口径与事务边界、`agent-lite` 免弹窗独立 `web_search` 与紧凑读取弹框、首屏按需拆包、严格 CSP、PBKDF2 PIN 与 Android 清单收敛；详见[发布指南](release.md)。

## v2.0.0 发布基线（2026-12-19）

从 v1.17.1（`db63523`）快进到预览提交 `d0afb0f`，版本 `2.0.0 / 20000`。普通聊天默认使用精简智能体 `agent-lite`，个人技能与只读 HTTPS MCP 保留在实验范围；心愿与待办共用入口；备份默认加密，v1 至 v5 单向恢复到 v6。签名、升级限制与验收范围见[发布指南](release.md)，实际发布状态以 [GitHub Releases](https://github.com/luwenyan02/Gleam/releases) 为准。

**长期产品原则**　用户创建、配置、积累和培养的内容属于个人资产。每次新增功能需明确如何备份、恢复、迁移，区分可重建的计算、用户保留的选择、需重新获得的权限。

---

## 历史版本归档

`v1.17.1` 及更早版本（`v1.x` 预览、发布、迁移与验证记录）已完整归档至 [docs/archive/PROJECT_STATUS_ARCHIVE.md](archive/PROJECT_STATUS_ARCHIVE.md)。
