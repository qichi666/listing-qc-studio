/**
 * Agent 工具集：12 个可执行工具 + 1 个控制流工具。
 *
 * 🔴 一条总原则：**这里不实现任何判断，只做适配**。
 *    合规、词权重、模板匹配、主体抽取的逻辑全部在 `assets/` 里，本文件只负责
 *    "把 Agent 的扁平参数转成领域函数的入参，再把结果装进统一信封"。
 *    一旦在这里写了第二份判断逻辑，就会出现"界面上说合规、Agent 说不合规"，
 *    而这种不一致比功能缺失更难查。
 *
 * 🔴 等价类（equiv_class）决定谁能在失败时顶替谁：
 *    lint    —— 读文案给判断（合规 / 预校验 / 覆盖度）
 *    keyword —— 关于词的证据（词频 / 权重 / 快照 / 建议词）
 *    prompt  —— 为出图做准备（主体 / 驱动 / 模板 / 单张 / 整套）
 *    state   —— 关于过去的事实（快照对比）
 *    control —— 控制流（反问），不参与降级
 */

import { lintListing, precheckForUpload, analyzeCoverage, mineKeywords } from "../assets/listing.js";
import { composePrompt, matchTemplate, diagnoseConversionDriver } from "../assets/prompt-engine.js";
import { extractSubject, runLocalTurn } from "../assets/orchestrator.js";
import { analyzeKeywords } from "../assets/competitor-keywords.js";
import { suggest } from "../assets/amazon-suggest.js";
import { readLatest } from "../assets/keywords-store.js";
import { queryKeywords } from "../assets/keyword-vault.js";
import { EQUIV } from "./registry.mjs";
import { evidenceFromHits } from "./envelope.mjs";

/* ─────────────────────── 入参归一 ───────────────────────
 * 与 mcp/server.mjs 的 listingOf/ctxOf 同口径：MCP 的扁平参数与界面的结构体
 * 必须映射到同一组字段，否则"同一个 Listing 在两边判出不同结果"。
 */
function listingOf(a) {
  return {
    title: String(a.title || ""),
    highlights: String(a.highlights || ""),
    bullets: Array.isArray(a.bullets) ? a.bullets : String(a.bullets || "").split("\n").filter(Boolean),
    searchTerms: String(a.searchTerms || ""),
    description: String(a.description || ""),
  };
}

function ctxOf(a) {
  return {
    brand: String(a.brand || ""),
    primaryKeyword: String(a.primaryKeyword || ""),
    category: a.category ? String(a.category).toLowerCase() : undefined,
    isMedia: Boolean(a.isMedia),
  };
}

const LISTING_PROPS = {
  title: { type: "string", description: "标题" },
  highlights: { type: "string", description: "Item Highlights（≤125 字符）" },
  bullets: { type: "array", items: { type: "string" }, maxItems: 50, description: "五点" },
  searchTerms: { type: "string", description: "后台 Search Terms（按字节，≤250）" },
  description: { type: "string", description: "商品描述（可选）" },
  brand: { type: "string", description: "品牌；为空会被判硬缺口" },
  primaryKeyword: { type: "string", description: "核心关键词" },
  category: { type: "string", description: "品类，如 home / fashion" },
  isMedia: { type: "boolean", description: "图书/音乐/影像类目 → 标题上限 200" },
};

export const TOOLS = [
  /* ── 1. 合规质检 ── */
  {
    name: "lint_listing",
    title: "Listing 质检（28 条规则）",
    equiv_class: EQUIV.LINT,
    inputSchema: { type: "object", properties: LISTING_PROPS, required: [] },
    run: (a) => {
      const r = lintListing(listingOf(a), ctxOf(a));
      const hits = r.results.filter((x) => x.status === "命中");
      const unjudged = r.results.filter((x) => x.status === "跳过" || x.status === "异常");
      return {
        data: {
          conclusion: r.summary.conclusion,
          counts: {
            total: r.summary.total, hit: r.summary.hit,
            hitP: r.summary.hitP, hitC: r.summary.hitC,
            checked: r.summary.checked, skipped: r.summary.skipped, errored: r.summary.errored,
          },
          hits: hits.map((x) => ({
            id: x.id, level: x.level, scope: x.scope,
            detail: x.detail, source: x.source, why: x.why, fix: x.fix,
          })),
          unjudged: unjudged.map((x) => ({ id: x.id, status: x.status, detail: x.detail })),
          note: "checked = total - skipped - errored。跳过与异常都不计入通过。",
        },
        evidence: evidenceFromHits(hits),
      };
    },
  },

  /* ── 2. 上传前预校验 ── */
  {
    name: "precheck_upload",
    title: "上传前预校验（三层）",
    equiv_class: EQUIV.LINT,
    inputSchema: { type: "object", properties: LISTING_PROPS, required: [] },
    run: (a) => {
      const r = precheckForUpload(listingOf(a), ctxOf(a));
      return {
        data: {
          blockers: r.blockers, warnings: r.warnings, externals: r.externals,
          note: "externals 是 UPC / 类目节点 / 价格库存 / 主图 / 合规文件 —— 本地工具查不到，别当成已通过。",
        },
      };
    },
  },

  /* ── 3. 关键词覆盖度 ── */
  {
    name: "analyze_coverage",
    title: "关键词覆盖度",
    equiv_class: EQUIV.LINT,
    inputSchema: {
      type: "object",
      properties: {
        ...LISTING_PROPS,
        keywords: { type: "array", items: { type: "string" }, maxItems: 500, description: "候选关键词" },
        top: { type: "number", maximum: 500, description: "最多分析多少个词，默认 30" },
      },
      required: ["keywords"],
    },
    // 🔴 覆盖度是**判断**，必须带证据：每行的 provenance（给定词表 / 竞品标题）
    //    就是这条结论的出处。没有它，Critic 只能判"无证据"，用户也没法核验。
    run: (a) => {
      const data = analyzeCoverage(listingOf(a), {
        keywords: Array.isArray(a.keywords) ? a.keywords : [],
        top: Number(a.top) > 0 ? Number(a.top) : 30,
      });
      const rows = Array.isArray(data && data.rows) ? data.rows : [];
      return {
        data,
        // 只保留有来源的行；没来源的行本身就不该被当成证据。
        evidence: rows.filter((r) => r && r.source).slice(0, 30).map((r) => ({
          rule: `coverage:${r.term}`,
          source: String(r.source),
          level: "C",
          scope: r.action || "",
        })),
      };
    },
  },

  /* ── 4. 词频挖掘 ── */
  {
    name: "mine_keywords",
    title: "词频挖掘（本地，不联网）",
    equiv_class: EQUIV.KEYWORD,
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "竞品标题 + 五点，多段用 --- 或换行分隔" },
        top: { type: "number", maximum: 500, description: "返回前 N 个，默认 40" },
        lang: { type: "string", description: "语种代码，如 de / ja" },
        includeNgrams: { type: "boolean", description: "是否统计 2–3 词短语，默认 true" },
      },
      required: ["text"],
    },
    run: (a) => ({
      data: mineKeywords(String(a.text || ""), {
        top: Number(a.top) > 0 ? Number(a.top) : 40,
        lang: a.lang || "",
        includeNgrams: a.includeNgrams !== false,
      }),
    }),
  },

  /* ── 5. 竞品词权重 ── */
  {
    name: "keyword_weights",
    title: "竞品词权重（覆盖率 50% + 位置 30% + 精准度 20%）",
    equiv_class: EQUIV.KEYWORD,
    inputSchema: {
      type: "object",
      properties: {
        titles: { type: "array", items: { type: "string" }, maxItems: 200, description: "竞品标题（至少 2 条）" },
        productName: { type: "string", description: "自己的产品名，用于剔除自指词" },
        extraWords: { type: "array", items: { type: "string" }, maxItems: 200, description: "补充词表" },
      },
      required: ["titles"],
    },
    run: (a) => ({
      data: analyzeKeywords(Array.isArray(a.titles) ? a.titles : [], {
        productName: String(a.productName || ""),
        extraWords: Array.isArray(a.extraWords) ? a.extraWords : [],
      }),
    }),
  },

  /* ── 6. 本周词库快照（只读） ── */
  {
    name: "keyword_snapshot",
    title: "本周词库快照（只读）",
    equiv_class: EQUIV.KEYWORD,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "按词面模糊筛选" },
        limit: { type: "number", minimum: 1, maximum: 500, description: "最多返回多少条，默认 50" },
        category: { type: "string", description: "只看某个类目/分组" },
        sort: { type: "string", enum: ["roots", "new", "az"], description: "排序：roots / new / az" },
      },
      required: [],
    },
    run: (a) => {
      const r = readLatest();
      if (!r.ok) {
        // 「还没有词库」不是工具坏了，是数据还没生成 —— 返回可执行的下一步，别让它反复重试。
        return {
          data: {
            available: false,
            reason: r.reason,
            hint: "词库由每周定时任务生成；本地先跑 `node tools/collect-keywords.mjs`（约 3–5 分钟）。",
          },
          confidence: null,
        };
      }
      const snap = r.snapshot;
      const cat = String(a.category || "").trim();
      const sort = ["roots", "new", "az"].includes(String(a.sort || "")) ? String(a.sort) : "roots";
      const kw = queryKeywords(snap, { q: a.query || "", limit: Number(a.limit) || 50, group: cat, sort });
      return {
        data: {
          available: true,
          site: snap.site,
          generatedAt: snap.generatedAt,
          ageDays: r.staleness.ageDays,
          stale: r.staleness.state !== "fresh",
          counts: {
            keywords: snap.summary?.keywordCount ?? snap.keywords.length,
            asins: snap.summary?.asinCount ?? snap.asins.length,
          },
          keywordsTotal: kw.total,
          keywordsTruncated: kw.truncated,
          keywords: kw.rows,
          note: "rootCount = 被几个词根带出，不是热度；没有搜索量。",
        },
      };
    },
  },

  /* ── 7. 搜索建议词（唯一出网工具） ── */
  {
    name: "amazon_suggest",
    title: "亚马逊搜索建议词（出网）",
    equiv_class: EQUIV.KEYWORD,
    openWorld: true,
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "词根/前缀，如 ceramic mug" },
        site: { type: "string", description: "站点代码，如 US / DE / UK" },
        limit: { type: "number", minimum: 1, maximum: 11, description: "最多返回多少条，默认 11" },
      },
      required: ["prefix"],
    },
    run: (a) => suggest(String(a.prefix || ""), a.site || "US", Number(a.limit) || 11),
  },

  /* ── 8. 单张图 Prompt ── */
  {
    name: "build_image_prompt",
    title: "图片 Prompt 组装",
    equiv_class: EQUIV.PROMPT,
    inputSchema: {
      type: "object",
      properties: {
        subject: { type: "string", description: "产品主体" },
        templateId: { type: "string", description: "模板 id，默认 hero-image" },
        figure: { type: "string", description: "图型，如 main / hero / benefit / scene" },
        ratio: { type: "string", description: "画幅比例，如 1:1 / 16:9 / 2:3" },
        slot: { type: "string", enum: ["design", "main", "secondary", "aplus"], description: "投放位" },
        purpose: { type: "string", description: "这张图要解决什么" },
        headline: { type: "string", description: "图内文字，可留空" },
        evidence: { type: "array", items: { type: "string" }, maxItems: 50, description: "写进图里的证据点" },
        cta: { type: "string", description: "行动号召" },
      },
      required: ["subject"],
    },
    run: (a) => {
      const out = composePrompt({
        subject: String(a.subject),
        templateId: a.templateId || "hero-image",
        figure: a.figure,
        slot: a.slot,
        purpose: a.purpose,
        headline: a.headline,
        evidence: Array.isArray(a.evidence) ? a.evidence : [],
        cta: a.cta,
        sizeRatio: a.ratio || "1:1",
      });
      return {
        data: {
          prompt: out.prompt,
          meta: out.meta,
          note: "prompt 是给生图模型的输入；成图质量由模型决定，本工具不预测效果。",
        },
      };
    },
  },

  /* ── 9. 整套图规划 ── */
  {
    name: "plan_image_pack",
    title: "整套图规划（1 张合规首图 + 主图 + 详情页）",
    equiv_class: EQUIV.PROMPT,
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "用户原话或产品描述" },
        category: { type: "string", description: "品类（可选，影响模板选择）" },
        driver: { type: "string", enum: ["visual", "pain", "emotion"], description: "转化驱动力（可选）" },
      },
      required: ["message"],
    },
    run: (a) => {
      const out = runLocalTurn({ message: String(a.message), pack: true });
      const plan = out?.packPlan;
      if (!plan?.items?.length) {
        return { data: null, confidence: 0 };
      }
      return {
        data: {
          total: plan.items.length,
          counts: plan.counts,
          amazonMain: Boolean(plan.amazonMain),
          angleAudit: plan.angleAudit,
          items: plan.items.map((it) => ({
            code: it.code, purpose: it.purpose, ratio: it.meta?.ratio || it.size, prompt: it.prompt,
          })),
          // 机械自检结果必须一起返回：只说"规划好了"而不给自检结论，等于让人自己猜。
          audit: Array.isArray(out.audit) ? out.audit : [],
          subject: out.subject || "",
          subjectMissing: Boolean(out.subjectMissing),
        },
        confidence: out.subjectMissing ? 0.3 : 0.85,
      };
    },
  },

  /* ── 10. 主体抽取 ── */
  {
    name: "extract_subject",
    title: "产品主体抽取（带置信度，用于触发澄清）",
    equiv_class: EQUIV.PROMPT,
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "用户原话" },
      },
      required: ["message"],
    },
    run: (a) => {
      const s = extractSubject(String(a.message || ""));
      // 🔴 这是**启发式**，不是概率模型：长度 < 3 视作可能抽错，交给 ask_user 澄清。
      //    写死 0.85 是因为"抽到且长度正常"在实践中够用；不写 0.99，因为没法证明。
      const confidence = !s ? 0 : (s.length >= 3 ? 0.85 : 0.45);
      return {
        data: {
          subject: s,
          candidates: s ? [{ name: s, confidence }] : [],
          note: "confidence 是长度启发式，不是模型概率；< 0.6 应触发 ask_user。",
        },
        confidence,
      };
    },
  },

  /* ── 11. 转化驱动力诊断 ── */
  {
    name: "diagnose_driver",
    title: "转化驱动力诊断（visual / pain / emotion）",
    equiv_class: EQUIV.PROMPT,
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "产品描述或用户原话" },
      },
      required: ["text"],
    },
    run: (a) => ({ data: diagnoseConversionDriver(String(a.text || "")) }),
  },

  /* ── 12. 模板匹配 ── */
  {
    name: "match_template",
    title: "模板匹配（返回候选 + 理由）",
    equiv_class: EQUIV.PROMPT,
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "用户原话或产品描述" },
        explicitId: { type: "string", description: "用户明确点选的模板 id（可选）" },
        category: { type: "string", description: "品类（可选）" },
        driver: { type: "string", enum: ["visual", "pain", "emotion"], description: "驱动力（可选）" },
        hasReference: { type: "boolean", description: "是否带参考图" },
      },
      required: ["text"],
    },
    run: (a) => {
      const m = matchTemplate(String(a.text || ""), {
        explicitId: a.explicitId || undefined,
        context: { category: a.category, driver: a.driver, hasReference: Boolean(a.hasReference) },
      });
      return {
        data: m,
        // 显式指定 = 1；词证据命中 = 0.9；上下文补位 = 0.6；兜底 = 0.2
        confidence: m.source === "explicit" ? 1 : m.source === "keyword" ? 0.9 : m.source === "context" ? 0.6 : 0.2,
      };
    },
  },

  /* ── 13. 反问（控制流，不参与降级） ── */
  {
    name: "ask_user",
    title: "向用户反问（问题 + 3 候选 + 都不是）",
    equiv_class: EQUIV.CONTROL,
    requires_confirmation: false,
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "一句人话问题" },
        options: { type: "array", items: { type: "string" }, maxItems: 3, description: "候选（最多 3 个）" },
        allowNone: { type: "boolean", description: "是否给「都不是」出口，默认 true" },
      },
      required: ["question"],
    },
    run: (a) => ({
      data: {
        question: String(a.question || ""),
        options: (Array.isArray(a.options) ? a.options : []).slice(0, 3),
        // 🔴 必须给「都不是」：只有 3 个候选而没有否定路径，用户被迫在错选项里选一个，
        //    这比不问更糟（会把错误前提写进会话记忆）。
        allowNone: a.allowNone !== false,
      },
      confidence: 1,
    }),
  },
];

export const TOOL_NAMES = TOOLS.map((t) => t.name);
