# AI 模型预设维护

六个平台的目录于 2026-10-22 核对，2026-12-13 补充百炼 Qwen4-Max。基础调用采用 Chat Completions，聊天搜索的 Responses 适配见下文。推荐代表已核验接口与模态的常用候选，不代表已用真实账号比较准确率或费用。

## 平台目录与来源

| 平台 | 推荐与近期型号 | 兼容版本及官方依据 |
| --- | --- | --- |
| 阿里百炼 | 推荐 deepseek-v4.1-flash-1017、qwen3.8-flash；保留 qwen3.8-max-0902、kimi-k3 | 保留 qwen3.7-flash。分别于10-17、08-26、09-02、08-19、07-21上架；见[上下架记录](https://help.aliyun.com/zh/model-studio/newly-released-models)。按用户要求移除 deepseek-v4-flash-0731、deepseek-v4-pro-0813、qwen3.7-plus 预设，不删除已保存值或屏蔽接口返回项 |
| OpenAI | 推荐 gpt-6.1-sol（09-29）、gpt-6-luna（09-22）；近期 gpt-6-sol（09-22）、gpt-6-astra（09-03） | GPT-5.6 Sol／Terra／Luna（07-09）转入兼容分组。均支持图片输入，见[API Changelog](https://developers.openai.com/api/docs/changelog)与[GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol) |
| DeepSeek | 推荐 deepseek-flash：V4.1 Flash于09-10发布、10-17更新；保留文本模型 deepseek-v4-pro（08-13） | deepseek-v4-flash、deepseek-v4-flash-vision-exp 是兼容旧名，服务已转向 V4.1 Flash，均标为图片／文本并说明转向，不再按旧Flash阻止图片。见[更新日志](https://api-docs.deepseek.com/zh-cn/updates/)与[当前模型／价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing)；不套用百炼的调用名 |
| 硅基流动 | 推荐 deepseek-ai/DeepSeek-V4.1-Flash（09-10，页面注明已更新至1017版）、zai-org/GLM-5.3-Flash（08-26）；近期 Qwen/Qwen3.8-27B、zai-org/GLM-5.3（均08-14） | 保留原 V4-Flash、LongCat-2.0、GLM-5.2、Kimi-K2.7-Code 兼容项。日期来自[模型中心](https://siliconflow.cn/models)的“发布时间”，不冒充平台部署日期；V4-Flash沿用页面明确的0731正式版本日期。前三款新模型支持图片，GLM-5.3仅文本 |
| Moonshot Kimi | 推荐 kimi-k3（07-16），不因超过三个月消失 | K2系列兼容项为 kimi-k2.7-code、kimi-k2.7-code-highspeed、kimi-k2.6，均支持图片。见[模型列表](https://platform.kimi.com/docs/models)与[K3指南](https://platform.kimi.com/docs/guide/kimi-k3-quickstart)。不加入已下线的K2.5／moonshot-v1；本轮未核实K2系列各版本的确切发布日期，不填造日期 |
| 智谱 GLM | 推荐 glm-5.3-flash（08-26）、glm-5.3-flashx；近期 glm-5.3（08-19） | 保留 glm-5.2（06-16）为兼容项。Flash／FlashX支持图片，5.3／5.2仅文本；见[发布记录](https://docs.bigmodel.cn/cn/update/new-releases)及[Flash／FlashX文档](https://docs.bigmodel.cn/cn/guide/models/vlm/glm-5.3-flash)。FlashX调用名和能力已核验，确切上架日期未核实，不借用百炼上架日期 |

## 展示与兼容约定

- 当前配置置顶且去重，不因换平台、刷新目录或更新应用而自动换模型；已知型号保留核验后的能力，未知型号明确标为未核验。
- 分为“推荐模型／近期更新／兼容旧版”。推荐独立于日期，长期保留；其他预设根据明确的发布或版本更新日期判断最近三个日历月，较旧型号仍可在兼容分组选择。兼容不代表停服，转向别名单独说明。
- 首次发布／上架与版本更新分别保存。日期未知时不标假日期，也不将核对日期作为发布日期。
- “获取模型列表”仅在用户点击时请求当前接口，仍过滤生图、语音、嵌入等非本功能候选；缓存和选择器均不再截取前10个。完整候选可搜索，按接口地址隔离且去重；只在名称上命中视觉关键词的接口项仍标为能力未核验。
- 模型名称与能力说明在设置列表中分行显示，长平台前缀、转向说明和放大字体可完整阅读。
- 目录不自动联网更新；网页核查不等于账号、地域和套餐实际有权调用，真实服务测试由用户执行。

## 请求兼容与测试边界

### v1.14.0 预览的智能查账

文字聊天可以直接问「帮我看看有没有理发的记录」，也能用「查账」开头交代一个新问题。跨月份、多条件、排行和频率查询都使用 `query_ledger`。整体月报和年报仍使用下方的范围选择器。

1. 点击发送后，规划请求包含当前提问、设备日期、最多三条相邻查账提问和账本逻辑字段说明。上轮已完成的筛选条件只在当前会话仍有核对卡、问题相邻且服务地址与模型都相同时提供。没有过去的回答、命中结果、日记、记忆或照片。用户写在问题中的人名、商家和金额也会随问题发送。
2. 百炼官方 `qwen4-max` 走 Chat Completions 工具调用。若接口不接受工具，或只返回普通回答，再尝试一次 JSON 规划，不发送那段回复。其他兼容模型直接使用 JSON 规划。明确越权的工具和非法条件整批拒绝。规划阶段限时 120 秒。条件不足时可要求澄清。
3. 拾光使用 IndexedDB。`ledgerPlan.ts` 按字段、类型、操作、金额和日期白名单校验，`ledgerExecutor.ts` 只读查询本地有效流水。每次最多三组，合并时段内最多五万条原记录。用户可查看实际条件和本机合计。没有匹配项则直接给出查询范围，不调用分析模型。
4. 「只看结果」保留本机核对卡，不发送查询结果。`analysis` 只建议方式，每次由用户在本机切换、预览和授权。规划与分析均停用联网搜索。发送前后核对账本、服务地址和模型，分批复核时每批重新检查。授权一次有效，模型不能借分析增加查询。
5. 在同一会话对刚查出的结果提问「这些记录里有没有混入其他消费」或点「复核匹配」，可直接重用同一模型刚才的有效条件，复查结果是否仍一致，省去再次规划。连续复核保留原问题。刷新后内存中的核对卡失效，需重新核对新查询的范围。
6. 提问和回复记入本机会话，标记 `plannedLedger` 和 `ledgerAnalysis`。后续普通聊天不会自动重发。明细卡、复核依据、分组名称对照和授权只留内存。逐笔分析的模型答复可能包含日期、商家和金额。手动整理整段对话按所确认的范围发送。

| 分析方式 | 授权后提供给模型的内容 | 结果与上限 |
| --- | --- | --- |
| 仅汇总 | 相关问题、条件、数值汇总，商家、账户和分类分组使用代号 | 一次分析。合计包含取样后的完整匹配结果 |
| 复核匹配 | 相关问题和每组线索的临时编号、笔数、类型、分类、商家、命中词及命中的备注或标签短片段 | 合计最多 300 条。相同查询下的相同线索合并，每批最多 50 组，最多 6 次模型调用。没有单列的逐笔日期和金额 |
| 逐笔分析 | 相关问题、条件、汇总和每条记录的临时序号、日期、原金额、类型、文字线索及关联退款对应序号 | 合计最多 200 条，一次分析。超出上限须缩小范围或改选仅汇总 |

`ledgerEvidence.ts` 按白名单生成预览和实际发送的数据，去除常见的收付款人后缀、长数字等，不附账单 ID、账户字段和完整备注字段。提问、短片段及商家仍可能包含私人信息，发送前可逐项核对。规划、分析和每批复核均可能产生调用费用。

复核只接受每组临时编号各一次的判断。缺项、重复、越界或回复无效时不应用部分结论。逐条显示「疑似无关」「待核实」「可能相关」及判断依据。只在原本选中的样本上试算排除疑似无关项，关联退款随原支出一起处理。保留待核实项，不补入排行榜下一条，不修改账单。

| 查询内容 | 规则 |
| --- | --- |
| 日期和时间 | 设备本地起止日均含在内，最晚今天。可指定星期和左闭右开的小时段。未指定范围时，项目可查全部历史。 |
| 匹配 | 备注、分类及父类、商家、标签、账户、转入转出账户、借贷类型与报销状态。多条条件取交集，同一条件的多个别名取并集。支持包含、精确相等、排除。 |
| 金额和频率 | 金额使用整数分。支出扣除范围内匹配或关联的退款，报销跟随本机设置。转账、借贷分列。间隔取选中流水相邻自然日差的平均值，只反映记账频率。 |
| 排行与分组 | 按时间或金额排序，可跳过前 50 笔以内的记录或选取前 1 至 50 笔。支持按天、星期、月、年、分类、商家、账户或类型分组。汇总中的分类、商家和账户使用代号。每组查询最多显示 24 个分组和 300 条原账依据，合计按取样后的完整结果计算。 |

### v1.14.0 预览的离线账单查找

断网时在文字聊天中问「我 12 月有没有交暖气费的记录」。拾光先识别个人账单检索意图、时间、交易类型和关键词。明确查询通过 Harness 的只读执行入口直接调用 `ledger_search`。本轮无需模型、联网搜索或读取个人记忆。查询只读设备上已记的有效账单，无法判断银行或收费机构的实际缴费状态。

- 自然日按设备本地时间计算，当前月份截至当天。没有年份的月份取最近一次该月，明确要求查个人账单但没给时间时默认近 12 个自然月。结果注明起止日。连续追问可换月份或费用，例如「那 11 月呢」「那水费呢」。
- 本机匹配备注、分类、商家、标签和账户。费用别名可匹配采暖费、供暖费和取暖费等，只有热力公司名称的记录单列供核对。匹配的原额、可能相关项和退款分列。回收站、无效金额不作为缴费依据。
- 这项工具不在发给模型的工具列表中。会话保存查询和简短结果，并用 `localLedger` 和 `ledgerAnalysis` 标明。明细列表及引用只留在内存，点击时会核对是否有变化。页面重新载入后可用重新回答核对最新记录。普通续聊不携带这类问答。手动整理整段对话仍按用户确认的范围发送。
- 离线模式只覆盖能在本机解析的简单查询。复杂条件需要模型规划。

### v1.14.0 预览的周期报表工具调用

用户选择百炼官方兼容地址和 `qwen4-max` 时，账本分析可使用 [Function Calling](https://help.aliyun.com/zh/model-studio/qwen-function-calling)。其他模型和自定义代理沿用一次汇总请求。`agentHarness.ts` 管理调用预算和参数校验，`ledgerAgent.ts` 仅注册以下只读操作。

| 工具 | 允许读取的内容 |
| --- | --- |
| `ledger_summary` | 当前核对范围的汇总，趋势和对比模式取所选截止周期 |
| `ledger_months` | 授权时段内各月的净支出、笔数及可选收入 |
| `ledger_compare` | 两个先后有序的授权月份及其净支出差额，排除标记为未结束的截止月 |
| `ledger_categories` | 指定月的支出分类，多月合计模式也可查整段分类 |

每次确认仅限当前问题、目的地和本机汇总。首轮发送问题、时间范围和工具定义，模型选择工具后才按需回传核对范围内的结果。发给模型的工具没有通用 SQL、逐笔查询、写账或联网搜索权限。明细、照片、心愿和历史聊天不参与本轮分析。结果卡中的步骤记录只在当前页面内存中保留。

每次分析至多 5 次模型请求、6 次工具调用，工具循环限时 120 秒，每轮消息和工具定义合计上限 40,000 字符。通过 Chat Completions 请求非流式 JSON，Android 复用原生传输并明确指定 JSON 响应。取消、越权、重复调用、切换模型、账本变化或超时都会中止。接口未接受工具请求或首轮没有调用工具时，说明原因并给出本机合计，不自动换服务或重发。

### 文字聊天联网搜索（2026-12-13）

百炼官方端点新增 [Qwen4-Max](https://help.aliyun.com/zh/model-studio/qwen4-max)（`qwen4-max`，图片与文本），保留已有默认模型和用户配置。普通提问走 Responses，思考强度为 `reasoning.effort = low`。明确的独立实时查询使用同一业务空间的 Chat Completions，发送 `reasoning_effort: "low"`、`enable_search: true` 和 `search_options.forced_search: true`。不先请求一次模型再决定是否重发。

天气问题未给城市时在本机追问。独立查询不自动引用个人记忆，不附带旧账本或其他对话。用户明确说「不要联网」时不提供搜索工具。Chat Completions 请求 `include_tool_usage`，流式请求另设 `stream_options.include_usage`。读取正文结束后的计量帧，`usage.x_tools.search.count` 为零时提示未执行搜索，缺少计量时保留未知状态。Responses 也识别 `tool_usage.web_search.num_requests`。计数只反映工具使用，不能证明结论正确。

按[联网搜索](https://help.aliyun.com/zh/model-studio/web-search)及[Responses API](https://help.aliyun.com/zh/model-studio/compatibility-with-openai-responses-api)文档，普通聊天对已确认支持的百炼模型调用原地域／业务空间下的 `/compatible-mode/v1/responses`，携带 `tools: [{ type: 'web_search' }]`，由模型按问题判断是否搜索。该协议从 `web_search_call.action.sources` 返回来源，不能把 Chat Completions 的 `enable_search` 与仅 DashScope 原生协议支持的 `enable_source`／`enable_citation` 混用。

2026-10-21 性能排查补充：按[千问 Responses 参数表](https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-responses)，Qwen3.8 Max／Flash 在此接口默认最高 `xhigh` 思考强度；发送 `reasoning: { effort: 'none' }` 延续普通聊天原先关闭思考的响应策略，不套用 Chat Completions 参数。Qwen3.7 支持开关的版本使用 `enable_thinking: false`，排除仅思考的 Max preview／2026-05-17；其余模型不新增思考字段。流式响应仍以整个 `response.completed` 为成功边界，文字完成事件不冒充整轮完成；清理流的异步取消不阻塞已确认的完成或失败。

Android 流式补充：全局 CapacitorHttp 会先读完 POST 正文，并按行重建时去掉末尾一个换行；这既使回复整包交付，也让旧解析器遗漏最后的 completed 帧。AI 流式 POST 改走专用原生通道，按需读取有界原始字节，由 JS ReadableStream 交给同一解析器；非流式请求、云备份及全局 HTTP 配置沿用。EOF 可结束最后一帧的分帧，但仍须明确协议终态；Responses 的 done 全文快照按内容索引校正，不能单凭任一 done 或 EOF 宣布成功。取消、原生超时、销毁和测试网络隔离均须覆盖原生通道；云端合成验证不等于手机／实际服务验收。

分别记录可搜索、搜索中、实际已搜索、未使用搜索、当前配置未接入和未完成状态；只根据工具完成事件或实际用量确认执行，不根据模型正文猜测。来源仅采用已完成工具返回的 HTTP(S) 链接，去重、限长、过滤凭据和可执行协议，不预加载来源网页或站点图标。聊天气泡不额外显示检索标志或来源列表。搜索状态及来源随对应消息和未完成检查点存储，重新回答不继承旧来源。

Responses 普通聊天使用本机显式构建的最近上下文，发送 `store: false`，不使用服务端 `previous_response_id`；服务商的数据规则仍适用。生活 AI 已开启时，聊天以点击发送为准，不再逐条弹出素材确认；关闭时保留一次启用确认，整理、周刊及账本范围仍独立确认。搜索查询由服务商处理，可能产生费用，帮助中保留说明。搜索失败不静默回退重发；账本分析、含财务分析的上下文、记账、整理和周刊不启用搜索。其他服务商或未知自定义代理继续原聊天协议，不推断其搜索能力。模拟响应／事件与多宽度浏览器回归不等于实际账号、地域和手机的百炼服务验收。

- GPT-6 Astra 不发送不支持的 `temperature`；GPT-5.6 使用默认采样和低推理强度，见 [OpenAI 模型指导](https://developers.openai.com/api/docs/guides/latest-model)。
- Kimi K3 使用低推理强度，不发送固定采样参数，见[平台重要限制](https://platform.kimi.com/docs/guide/kimi-k3-quickstart)。
- Moonshot K2.7 Code／Highspeed不能关闭思考，也不能传入固定`temperature: 0`，因此沿用服务默认参数；K2.6支持关闭思考，使用`thinking: { type: 'disabled' }`且不固定温度。见[Code参数限制](https://platform.kimi.com/docs/guide/kimi-k2-7-code-quickstart)与[K2.6参数限制](https://platform.kimi.com/docs/guide/kimi-k2-6-quickstart)。硅基K2.7 Code继续省略固定采样参数。
- DeepSeek官方当前Flash、Pro及两个兼容旧名显式使用`thinking: { type: 'disabled' }`和`temperature: 0`，使普通同步任务的低随机性设置实际生效；思考模式下温度会被服务忽略。见[思考模式](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode)。不将这个原厂字段搬到百炼或硅基接口。
- 智谱GLM-5.3／Flash／FlashX使用服务默认参数，避免继承统一固定温度；Flash／FlashX仅支持开启思考，不发送关闭指令，依据上述官方模型文档。硅基其他模型保留其兼容接口已有参数，不因模型同名就套用原厂字段，见[硅基Chat Completions](https://docs.siliconflow.cn/cn/api-reference/chat-completions/chat-completions)。
- 百炼 Qwen3.7/3.8 记账请求显式关闭思考，降低同步等待，见[深度思考文档](https://help.aliyun.com/zh/model-studio/deep-thinking)。
- 已知仅文本模型在发送截图前给出明确提示；不凭自定义模型名称猜测能力。
- 自动测试拦截模拟 AI 响应，验证分组、当前值保留、完整列表搜索、能力提示与真实出站请求参数。本轮未读取真实 Key、调用付费模型或验证所有供应商实际连通性。
