# 拾光 Gleam

https://github.com/user-attachments/assets/e23ed9e9-f84b-4ba6-a50a-91313b2ed70b

**[下载 1080p 原片](docs/assets/promo/gleam-warm-life.mp4?raw=true)** · 64 秒 · [查看封面](docs/assets/promo/gleam-warm-life-cover.jpg) · 视频制作于 [v1.11.36](https://github.com/luwenyan02/Gleam/releases/tag/v1.11.36)

**记账，也记生活。**

午饭花了 32 元，长按说一句，核对后就记到账上。月底翻翻账本，看看钱花在哪里；想记住的一天，写几句、放张照片，也可以直接和拾光聊聊。

拾光把账本、生活记录和 AI 对话放在一个应用里。无需注册，账目和日记默认保存在自己的设备上。日常记账可以离线使用，AI 和云备份按需配置。

[![Android](https://img.shields.io/badge/Android-7.0%2B-3DDC84)](https://github.com/luwenyan02/Gleam/releases/latest) [![PWA](https://img.shields.io/badge/PWA-可安装网页应用-D66A2C)](#开始使用) [![最新版本](https://img.shields.io/github/v/release/luwenyan02/Gleam?label=release&color=orange)](https://github.com/luwenyan02/Gleam/releases/latest)

**[下载 Android 安装包](https://github.com/luwenyan02/Gleam/releases/latest)** · [看看界面](#看看界面) · [数据与备份](docs/data-backup.md) · [本地运行](#本地运行)

当前 Android 正式版为 [v1.13.1](https://github.com/luwenyan02/Gleam/releases/tag/v1.13.1)。视频使用虚构账目，语音及部分 AI 内容为模拟演示。

## 正在预览的 v1.14.0

在[预览分支](https://github.com/luwenyan02/Gleam/tree/preview/orbstack)可以试用心愿清单和分步查账。以下功能尚未随 Android 正式版发布。

- **心愿清单**在「拾光」首行第四格，和快速记录、拾光周刊、生活回顾并排。点「记心愿」，只写名字就能存。回看时点右侧圆圈即可完成，可以撤销、补写感受或选「还想再来」。实际日期可留空，勾选日会单独显示。
- **关联账单**可从「记一笔 → 更多 → 关联心愿」、退款页、账单详情或心愿详情操作。一次体验能关联多笔支出、收入、转账和借贷。支出按净额显示，收入另列，转账和借贷只计笔数。解绑、删除心愿都保留原始账单和日记。心愿离线可用，随完整备份迁移，未加密备份也包含心愿。
- **分步查账**可以直接问「帮我分析一下我最近 4 个月的财务情况」。先在本机核对时段和金额，可改选 2 至 12 个自然月，或只看完整月。确认后，百炼官方接口的 `qwen4-max` 可按需查看汇总、逐月变化、分类和月份对比。展开「本次查账」可查看实际步骤。一次分析最多请求模型 5 次，可能产生多次调用的费用。其他接口沿用单次汇总分析。
- **生活 AI** 默认开启。之前明确关闭或刚恢复备份的设备仍保留启用确认。聊天顶部「AI 设置」可以配置模型，输入区的「记忆」可以管理自动功能。

## v1.13.1 已发布的功能

- **查天气**。在「AI 设置」里选择阿里百炼的 `qwen4-max`，问「帮我查一下北京今天的天气」。如果只说「先帮我查查今天的天气情况」，拾光会先问城市。补充地点后，拾光只把这次天气问题和地点发给百炼。联网搜索可能产生费用。
- **分析年度消费**。问「那你帮我分析下我这一年的消费情况吧」。拾光先在本机汇总当年 1 月至本月的账单。可改选截止月或「近 12 个月」，再核对分类、金额和笔数。点「同意并发送」后，模型收到本次问题和汇总。逐笔明细留在本机。
- **记住偏好**。开启生活 AI 后，在聊天里说「我喜欢在北海公园拍荷花」。等回复结束，再开一个聊天问「拍荷花时应该注意什么？」。若匹配到这条记忆，拾光会把它随问题发给你配置的模型，回复旁标出「已参考记忆」。一轮最多带入一条，且不启用联网搜索。
- **留下经历**。说「今天下班路上，我又遇到了那只小橘猫」，拾光会把识别出的原话保存为带「聊天随记」标签的日记。可直接在拾光里编辑，也可以从聊天中的「生活片段」重新挑选。提取与保存都在本机完成，不需要再次调用模型。
- **回看生活**。在「拾光 → 生活回顾」选择月度、年度或往年今日，点开片段查看原文。不需要联网。

聊天输入框下方的「记忆」可分别关闭自动记忆、自动写日记和自动使用，也可以修改或删除记忆。三个开关默认开启，v1.13.1 首次使用生活 AI 时需确认开启。自动识别可能漏记或误记。记忆清单只进入加密备份，未加密备份仍可能包含聊天原话和日记。

v1.13.1 的 Android 更新入口可匿名检查公开正式版。详见[项目交接](docs/PROJECT_STATUS.md)和[预览方法](docs/LOCAL_PREVIEW.md)。

## 看看界面

以下是网页生产构建的真实截图：账户页来自 v1.11.41，其余画面来自 v1.11.32。截图使用虚构账目与本地模拟 AI 回复；语音画面通过模拟原生通道展示，未实际收音。点击可查看原图；[截图来源与复现方法](docs/assets/screenshots/README.md)单独记录。

<!-- SCREENSHOTS_START -->
### 开口记账，顺手聊聊

长按首页「+」说一笔开销，滑到「编辑文字」还能改好再发。语音聊则留在聊天页底部，听你说，也能随时打断。

| 短语音记账 · 按住说话 | 转成文字 · 改好再发 |
| --- | --- |
| [![短语音记账：橙色声波、上滑取消或编辑、松开发送](docs/assets/screenshots/voice-recording-demo.png)](docs/assets/screenshots/voice-recording-demo.png) | [![短语音转写：编辑识别文字后再生成草稿](docs/assets/screenshots/voice-editing-demo.png)](docs/assets/screenshots/voice-editing-demo.png) |

| 语音聊 · 正在听 | 语音聊 · 拾光在说话 |
| --- | --- |
| [![语音聊聆听：聊天记录与紧凑语音条同屏](docs/assets/screenshots/voice-listening-demo.png)](docs/assets/screenshots/voice-listening-demo.png) | [![语音聊回复：声波、静音、轻点打断与结束](docs/assets/screenshots/voice-speaking-demo.png)](docs/assets/screenshots/voice-speaking-demo.png) |

### 账本和生活记录

| 首页 | 账户 | 报表 |
| --- | --- | --- |
| [![首页：收支、预算和日常流水](docs/assets/screenshots/home-demo.png)](docs/assets/screenshots/home-demo.png) | [![账户：默认隐藏金额，点击眼睛可显示](docs/assets/screenshots/accounts-demo.png)](docs/assets/screenshots/accounts-demo.png) | [![报表：分类排行与收支统计](docs/assets/screenshots/report-demo.png)](docs/assets/screenshots/report-demo.png) |

| 生活记录 | 和拾光聊聊 | 拾光周刊 |
| --- | --- | --- |
| [![生活记录：随记、时间流与习惯打卡](docs/assets/screenshots/life-demo.png)](docs/assets/screenshots/life-demo.png) | [![聊天：文字回复、照片与语音聊入口](docs/assets/screenshots/chat-demo.png)](docs/assets/screenshots/chat-demo.png) | [![拾光周刊：选好记录，编辑后收藏](docs/assets/screenshots/weekly-demo.png)](docs/assets/screenshots/weekly-demo.png) |
<!-- SCREENSHOTS_END -->

[再看看借贷记账界面](docs/assets/screenshots/loan-demo.png)。

## 随手记一笔，复杂的账也能理清

常用的分类和账户会结合记账时间和使用习惯在本机推荐，金额框里可以直接计算。同类开销用模板，固定支出设周期账，付款截图可以附在账单上。

- 在 Android 首页**长按「+」说一笔开销**，最长 30 秒，松开生成草稿。也可以滑到「编辑文字」改好再发。没说时间时，拾光用发起识别时的手机时间。比如今天 15:42 说「昨天买咖啡 28 元」，草稿会记为昨天 15:42。说了「昨天中午 12 点」就按原话记。核对后由你确认保存。
- **周期账从开始日期算起**。如果旧规则创建时漏记了首期，可以在「周期账 → 检查漏记 → 检查补记」核对日期和金额再补记。暂停期间的账单不会自动补回。
- **转账、借贷、还款、退款和报销**都有专门入口。借贷可以查到资金账户与应收应付账户之间的往来。
- 可以**导入微信、支付宝和挖财账单**，也支持 Excel 导入导出。普通账单可附最多 9 张图片凭证。
- 在 Android 上**分享一张或多张截图给拾光**，会直接进入 AI 记账收件箱识别。还没配置 AI 时会保留素材，配置后可重试。只想留作凭证，可以在记账面板的「更多」里添加图片。
- 文字和图片的识别结果可以在收件箱核对。开启**自动入账**后，只有识别置信度达到阈值、分类和账户都匹配的账单才会自动保存。短语音始终需要你确认。

## 想查一笔，或看清一个月

记下来的账可以按日历翻，也可以用关键词、账户、分类、标签和商家组合筛选。搜索先显示 100 笔，每次可再加载 100 笔。选择「加载全部」后，列表随滚动显示当前区域的账单。汇总金额和批量全选始终覆盖所有匹配结果。分类管理会先显示列表，笔数随后补齐。

首页流水多时，快速滑动会唤出右侧的快滑胶囊：拖动定位，或一键回到顶部、跳到已加载流水的末尾；停下来后自动收起。需要更早的记录，再到底部继续上拉加载。

账户页默认隐藏净资产和账户金额，点击眼睛即可显示；重新打开应用后恢复隐藏。这里还能查看逐笔余额变化和净资产走势，管理信用卡账单、额度与还款；设置了额度的信用卡，在支出详情里也能看到当前剩余额度或超额金额。报表支持周、月、年和自定义时段，预算也能按自己的财务月安排。

想让 AI 帮忙分析时，可以问「最近 30 天花了多少」「这个月哪里花得多」，或看上月对比、近 6 个月趋势。先确认分析范围，拾光在本机算好汇总，再交给模型解释；结果可以回到原账单核对，聊天不会自动改账。

## 打字聊，也可以直接开口

「拾光」里可以记随笔、加照片、打卡习惯，也可以打开聊天，说说今天的事。聊完点「整理」，确认发送范围后，拾光会把较长的会话分段整理，再合成一份可编辑的草稿。你可以查看进度、取消或重试。保存后仍能从首页记录回到原始对话。

- **Android 语音聊**：点击开始，连接后直接说话，拾光会语音回答；可以打断、静音或结束。转写留在聊天记录里，文字与语音切换时，上方消息保持原位。
- **图片和图表**：聊天图片可以打开、保存和分享；数据可以用折线图、柱状图或环形图查看，点选数值、展开数据表，也能导出 PNG。
- **需要时查新信息**。已适配的百炼模型可以按需联网搜索。`qwen4-max` 遇到明确的天气查询会直接请求搜索。
- **模型可以自由选择**。内置阿里百炼、OpenAI、DeepSeek、硅基流动、Moonshot Kimi、智谱六个平台预设，也支持自填模型。模型列表会标注图片能力，更新预设会保留当前配置。

一周结束，还可以挑几条生活记录，整理成「拾光周刊」，预览、编辑后收藏。

## 数据留在手里

账单、生活记录、会话和附件默认保存在本机，不需要注册拾光账号。完整数据可以导出为加密 `.skbak` 备份，也可以备份到自己的 WebDAV、S3 兼容存储，或在 Android 上通过 QQ 邮箱发送加密备份。换设备时，用备份文件恢复；恢复过程中可以查看进度。

聊天与附件点击发送后、语音连接后，会发送给你配置的 AI 服务；整理记录、生成周刊和分析账单数据前，会先确认发送内容。使用云盘或邮件备份时，备份文件会发送到你指定的目的地。服务密钥不打包进数据备份，换设备后需要重新配置。具体范围见[隐私说明](PRIVACY.md)。

升级、卸载、清除应用数据或更换设备前，请把加密备份另存到应用之外，确认文件可读取，并保管好口令。Excel 适合整理账目，完整迁移请使用 `.skbak`。

## 开始使用

**Android 7.0 及以上**可从 [GitHub 正式发布页](https://github.com/luwenyan02/Gleam/releases/latest) 直接下载 APK 和 SHA-256 校验文件。安装后即可手动记账。已有版本也可在「我的 → 关于和帮助 → 关于拾光」检查新版。应用内检查和下载需要先配置[只读 GitHub Token](docs/release.md#android-应用内检查新版)。

**AI 功能**需要在「我的 → AI 配置」中选择平台、模型并填写自己的 API Key。图片识别需要支持图片的模型。AI 记账按平台分别保存最近一次测试通过的地址、模型、Key 和自动入账阈值。切回平台就会恢复，测试失败也不会覆盖可用配置。

Android 短语音和语音聊共用一套通过连接测试的阿里百炼语音配置。新配置默认使用北京共享服务，地域和业务空间可在「高级设置」里调整。服务可能按用量收费。[短语音记账](docs/SHORT_VOICE_ENTRY.md)和[语音聊](docs/REALTIME_VOICE.md)有具体说明。

**PWA**：自行运行网页后可安装为网页应用，核心记账与记录功能可离线使用。开发网页版语音聊需要额外配置本机中转，离线 PWA 不包含该服务；Android 语音功能直接使用原生通道。

<details>
<summary>使用过早期 v1.8.0／v1.8.1 云端签名包？</summary>

这两个云端版本与当前版本的签名不同，不能直接覆盖安装。请先导出加密备份，另存到应用之外并确认可读取，再安排卸载、安装与恢复。其他原签名版本无需仅因版本旧而卸载。细节见[发布指南](docs/release.md)。

</details>

## 本地运行

项目使用 TypeScript、Vite、Dexie 和 Capacitor。网页端与 Android 共用应用代码，数据保存在设备端。

需要 Node.js 22 和 npm 10；端到端测试另需 Python 3.11+ 与 Playwright。安装依赖：

```sh
cd app
npm ci
```

日常 OrbStack 预览在仓库根目录启动，地址为 `http://localhost:5173/`：

```sh
sh scripts/preview-local.sh up
```

未使用 OrbStack 常驻预览时，可在 `app/` 下运行：

```sh
npm run dev -- \
  --host 127.0.0.1 --port 5173 \
  --strictPort
```

两个入口选择一个，避免占用同一端口。云环境初始化与验证见[云环境指南](docs/CLOUD_DEVELOPMENT.md)；Android 构建、原证书签名和产物核验见[发布指南](docs/release.md)。

[开发指南](docs/development.md) · [架构说明](docs/architecture.md) · [参与维护](CONTRIBUTING.md) · [项目状态](docs/PROJECT_STATUS.md) · [版本记录](https://github.com/luwenyan02/Gleam/releases)
