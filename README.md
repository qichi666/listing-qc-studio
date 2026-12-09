# 跨境 Listing 质检工作台 · Cross-border Listing QC Studio

> 面向跨境电商卖家的 **Listing 质检 + 图片 Prompt 创作 + 关键词挖掘** 单机工作台。
> 把电商图片创作的行业规则（30KB Skill 文档）**逐条翻译成可执行、可断言的代码**，
> 而不是交给大模型"自觉遵守"。

**零 npm 依赖 · 零构建步骤 · 零 API Key 可用**（无 Key 时全功能可用，只出 Prompt 不出真图）。

**线上演示**：<https://ai-ecommerce-portfolio.app.workbuddy.host/?sharecode=YWNFWYNUOL>

只读模式：不出真图、不写配置；模板匹配 / Prompt 组装 / Listing 质检 / 词库全功能可体验。
⚠️ 链接需**整条复制**（含 `?sharecode=`），缺参数会提示「链接不完整」。

![创作台：一句话进，可执行 Prompt 出；右侧是 25 个场景模板，命中依据可见](docs/screenshots/01-studio.png)

![词库：2,075 条真实采集词、670 个 ASIN，按同根词聚合](docs/screenshots/02-keywords.png)

本地运行：`node server.mjs` → 打开 `http://127.0.0.1:8787/`

---

## 功能全景

### ① 创作台：一句话 → 可用的图片 Prompt

- **25 个场景模板**（场景图 / 信息图 / 对比图 / 买家秀…），最长匹配 > 位置 > trigger_phrase 的确定性排序，**不猜**
- **六条视觉铁律代码化**：产品占比 20–25%、留白 ≥50%、hex 色板、否定清单、画幅、角度——每条都能断言
- 9 种画幅直说直出；「整套」模式一次产出多角度组图；说"不要出图"就只出 Prompt
- 模板选择给出**依据**（命中了哪个词、位置在哪），不是黑盒

### ② 图片生成与图生图

- OpenAI 兼容同步式 + apimart 异步式（task_id 轮询）双适配，分辨率 1k/2k/4k
- **图生图能力诚实判定**：上游接口不接受图片输入时（实测智谱 `/images/generations` 只收文本），
  系统不发图、明确告知「生成结果不会保持原产品外观」，绝不假装"参考图已生效"——
  配置 `IMG_IMG2IMG_FIELD` 后才把参考图按真实字段发出
- 识图（Vision）失败时场景描述逐级退让，不产出假数字、假引用

### ③ Listing 质检：28 条规则

- **2026-07 标题新规口径**：标题 75 字符 / Item Highlights 125 / 合计 200，溢出自动搬进 Highlights
- 官方合规词表（禁用词 / 敏感词 / 医疗声明）、词边界匹配、media 类目例外
- **Rufus / Alexa 信息架构检查**：8 个类目的属性表与问题矩阵，检验"文案里有没有 AI 助手引用得到的答案"，宁低不许高的出处分级
- 关键词覆盖度分析：区分「真缺口」与「噪声线索」
- 后台字段导出 + Amazon Flat File CSV；导出单文件 HTML 体检报告

![Listing 质检：素材中心 / 文案编辑 / 进阶与规则三模式，质检是机械判定不是模型意见](docs/screenshots/03-listing-qc.png)

### ④ 竞品与词库

- 亚马逊 Best Sellers 榜单抓取（21 个 Marketplace，3 页上限，改版即如实报错不出假数据）
- 多竞品对比 → 关键词权重（覆盖率×50% + 位置×30% + 精准度×20%，是**结构指标不是搜索量**）
- 竞品关键词 → 文案提示词（与质检同一份 LIMITS，反向锁）
- 每周词库：GitHub Actions 定时采集，词根表 / 陈旧四态 / 多语种停用词（中英德法西意荷日 7 套）

### ⑤ Agent 层（`agent/` 七文件）：规划 → 执行 → 评审闭环

- **planner**：LLM 拆解执行计划；规划失败时规则兜底（`planByRules`），所以不配 Key 整条链路照样跑通
- **executor**：拓扑执行、步骤间数据绑定、失败重试；**有下游就不降级**；未确认写操作挡成 `blocked`
- **critic**：rubric 评审，弱计划触发**最多一次**重规划（有界）；听不懂就 `ask_user` 反问，不硬猜
- 全程可观测：SSE 事件流逐步推送；`decisions` 决策轨迹 / `llm_calls` 模型台账 / `image_calls` 出图台账落盘
- 统一信封 `{ok, data, evidence, confidence, cost_ms}`：**证据必须带 `source`，confidence 算不出给 `null` 不夹取，cost_ms 必须是测量值**
- AI 的调用点被刻意收窄：生图、识图、润色、规划四类；**判断层（模板匹配 / 28 条规则 / 关键词权重）全是确定性代码，一个 token 不花**

### ⑥ 接进你自己的 AI 助手（MCP）

`mcp/` 提供本地 stdio MCP 服务：8 个工具（词库摘要 / Listing 质检 / 关键词挖掘 / 快照对比…），
零依赖手写 JSON-RPC，含 initialize / tools 列表 / 错误路径全套协议自检（248 条断言）。

---

## 快速开始

```bash
git clone https://github.com/qichi666/listing-qc-studio.git
cd listing-qc-studio
node server.mjs          # 无需 npm install（零依赖）
```

配置 API Key（可选）：复制 `.env.example` 为 `.env.local`，填入生图 / 识图 / 对话模型即可解锁真出图。
不配 Key：全部质检与 Prompt 功能照常可用。

---

## 质量与测试

| 套件 | 条数 | 覆盖 |
|---|---:|---|
| `npm test` | 764 | 纯函数行为：规则、Prompt、导出、状态语义、图生图适用性、失败模式反查表 |
| `npm run test:server` | 357 | 真起服务的安全回归：SSRF / Host 校验 / 目录穿越 / 配置原子写 / SSE 契约 |
| `npm run test:browser` | 218 (+16 联网附加) | 真起无头浏览器（零依赖 CDP）：渲染、IndexedDB、DOM 交互闭环 |
| `npm run test:mcp` | 248 | MCP 协议往返 |
| `npm run test:keywords` | 144 | 词库链路：词根表 / 合并口径 / 陈旧四态 / 采集器 dry-run |
| `npm run test:agent` | 275 | Agent 契约：白名单 / 信封 / 证据出处 / 等价类降级 / 计划校验 |

**六套合计 2,006 条，全部通过**（`npm run test:all` 顺序执行）。含反向测试：故意破坏 Prompt /
故意算错后自检必须报错。条数由 `tools/expected-counts.json` 守住：**少了算失败，多了只提示**。

安全护栏：SSRF 判据（协议白名单 + DNS 解析钉死 IP + 禁自动重定向）、Host 头校验、静态目录白名单、
配置原子写、上传按文件头魔数校验、外部数据源门禁。

---

## 设计取舍（为什么有些事"看起来该用 AI"却没用）

| 决策 | 理由 |
|---|---|
| 模板匹配用确定性排序，不换向量检索 | 「为什么选这张模板」必须可解释、可断言；语义相似度会把依据变成不可复现的分数 |
| 质检是 28 条机械规则，不打分 | 打分表无法反向断言"这条为什么没过" |
| 上游不收图时如实降级，不伪装成功 | 界面显示成功但模型没见过参考图，比直接失败更坏（实测踩过） |
| 成本未知显示「未返回」，绝不写 0 | `cost ?? 0` 是把未知写成已知 |
| 榜单≠销量 | 亚马逊不公开销量，评论数只是代理指标，界面按这个措辞写 |

`docs/` 里保留了三份工程契约文档：`SPEC-P0-1-rufus.md`（15 条 EARS 验收标准，规格即契约）、
`decisions/`（两份架构决策记录 ADR）、`测试盲区清单.md`（全绿不等于对：按「坏了会怎样」排序的边界清单）。

---

## 目录结构

```
├── agent/            # Agent 层七文件：planner / executor / critic / registry / memory / runlog / loop
├── assets/           # 前端与纯函数层：规则引擎、编排、Listing 质检、采集、store（IndexedDB）、zip
├── docs/             # 工程契约：SPEC + ADR + 测试盲区清单
├── mcp/              # MCP 服务（8 工具，零依赖 JSON-RPC）
├── tools/            # 六套自检 + 生成器（模板构建 / 源码合集 / 分享包）+ 每周采集
├── server.mjs        # 本地服务（26 个接口）
├── server-public.mjs # 公网演示入口（只读，写路由全关 + 前端提前禁用）
└── index.html        # 单页 5 视图
```

技术栈：原生 ESM + Node 内置模块（`node:http` / `node:zlib` / WebSocket），前端零框架、手写 CSS。
规定：**判断逻辑一律放可在 Node 里 import 的纯函数**，服务端与浏览器共用同一份实现。

---

## 来源说明

视觉创作规则体系（模板 / 铁律 / Campaign Style Lock）复刻自
[`liangdabiao/ecom-details-image`](https://github.com/liangdabiao/ecom-details-image) 的 Skill 数据（同源同构）；
文案生成、平台合规质检、竞品抓取、词库与 Agent 层为本项目新增。
