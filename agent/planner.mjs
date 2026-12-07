/**
 * Planner：把一句需求变成一张**可校验的 DAG**，而不是一段自由文本。
 *
 * 三条设计约束（都来自踩坑，不是为了好看）：
 *
 *   1. **纯函数优先**。`extractJSON` / `validatePlan` / `planByRules` 全部可在 Node 里直接
 *      import 并断言，不碰网络、不读环境变量。模型调用由外部注入 `callModel`。
 *      —— 否则"离线能跑、线上不一样"这类分叉会再次出现。
 *   2. **校验不过就报错，不猜**。模型漏字段、工具名幻觉、依赖成环、参数类型不对，
 *      一律返回 problems 列表，由调用方决定是重试还是降级到规则计划。
 *      **不做"尽力修复"**：把 `"top": "12abc"` 修成 12 会让参数错误伪装成业务结论。
 *   3. **规则计划是兜底，不是残废版**。没配模型时（本项目默认状态）必须照样能跑，
 *      只是覆盖面窄一些 —— 而不是整条链路不可用。
 *
 * 🔴 本文件不许 import 任何会写盘的模块，也不许直接 fetch。
 */

import { validateArgs, EQUIV } from "./registry.mjs";
import { ERR, failEnvelope } from "./envelope.mjs";

/** prompt 版本号：改了 system prompt 就改这里，评测报表按版本分组对比。 */
export const PROMPT_VERSION = "plan@1";

/** 单张计划最多几步。超过这个数，人已经看不懂了，出错也定位不了。 */
export const MAX_STEPS = 12;

/** 出网工具最多几个。出网 = 慢 + 可能被限流 + 可能花钱。 */
export const MAX_OPENWORLD = 3;

/* ─────────────────────── 模型侧：prompt 与解析 ─────────────────────── */

/**
 * @param {{goal:string, ctx?:object, registry:object}} p
 * @returns {{system:string, user:string}}
 */
export function buildPlannerPrompt({ goal, ctx = {}, registry }) {
  const tools = registry.describe().map((t) => ({
    name: t.name,
    cls: t.equiv_class,
    desc: t.title,
    openWorld: t.openWorld || false,
    schema: t.inputSchema,
  }));

  const system = [
    "你是一个跨境电商 Listing 工具的**任务规划器**。",
    "你的唯一输出是一张 JSON 任务图，不要解释、不要 markdown 围栏、不要多余文字。",
    "",
    "输出格式：",
    '{"goal":"<一句话复述目标>","steps":[{"id":"s1","tool":"<工具名>","args":{...},"deps":[],"why":"<为什么需要这一步>"}]}',
    "",
    "硬性规则：",
    `1. 只能使用工具清单里的名字，不许自创；步骤数 ≤ ${MAX_STEPS}。`,
    "2. id 形如 s1、s2，唯一；deps 只能引用前面出现过的 id。",
    "3. args 必须符合该工具的 inputSchema；缺必填参数时，用 ask_user 反问，不要瞎填。",
    "4. 参数可以引用上游结果：字符串 \"@s1.terms[*].term\" 表示取 s1 输出（data）里 terms 数组每项的 term。",
    "5. 合规/规则判断只由工具给出，你不许在 why 里写结论（例如不许写\"标题超了 12 个字符\"）。",
    "6. 不确定就少写几步。宁可 2 步做对，不要 8 步猜。",
  ].join("\n");

  const user = [
    `需求：${goal}`,
    "",
    "工具清单（name / 等价类 / 说明 / 入参 schema）：",
    JSON.stringify(tools, null, 1),
    "",
    "可用上下文（可能为空；里面的值可以直接用）：",
    JSON.stringify(ctx || {}, null, 1).slice(0, 4000),
  ].join("\n");

  return { system, user };
}

/**
 * 从模型输出里取出 JSON。只做两件**无损**的事：剥 ``` 围栏、取首个 { 到末个 }。
 * 不做尾逗号修复、不做单引号替换 —— 那些"修复"会让坏输出看起来像好输出。
 * @returns {{ok:true, value:any} | {ok:false, error:string}}
 */
export function extractJSON(text) {
  if (typeof text !== "string" || !text.trim()) return { ok: false, error: "模型返回空内容" };
  let s = text.trim();
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) s = fence[1].trim();
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return { ok: false, error: "模型输出里没有 JSON 对象" };
  try {
    return { ok: true, value: JSON.parse(s.slice(a, b + 1)) };
  } catch (e) {
    return { ok: false, error: `JSON 解析失败：${e.message}` };
  }
}

/* ─────────────────────── 计划校验（纯函数） ─────────────────────── */

const ID_RE = /^[A-Za-z][A-Za-z0-9_]{0,23}$/;

/** 值里有没有 `@s1...` 引用（含嵌套）。 */
function hasRef(v) {
  if (typeof v === "string") return v.startsWith("@");
  if (Array.isArray(v)) return v.some(hasRef);
  if (v && typeof v === "object") return Object.values(v).some(hasRef);
  return false;
}

/** 拓扑排序；有环返回 null。稳定：同层按原顺序。 */
function topo(steps) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const indeg = new Map(steps.map((s) => [s.id, s.deps.length]));
  const out = [];
  const queue = steps.filter((s) => s.deps.length === 0).map((s) => s.id);
  while (queue.length) {
    const id = queue.shift();
    out.push(byId.get(id));
    for (const s of steps) {
      if (s.deps.includes(id)) {
        const n = indeg.get(s.id) - 1;
        indeg.set(s.id, n);
        if (n === 0) queue.push(s.id);
      }
    }
  }
  return out.length === steps.length ? out : null;
}

/**
 * 校验并归一化一张计划。
 * @returns {{ok:boolean, plan:object|null, problems:string[], order:string[]|null}}
 */
export function validatePlan(raw, { registry } = {}) {
  const problems = [];
  const push = (m) => problems.push(m);

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, plan: null, problems: ["计划必须是 JSON 对象"], order: null };
  }
  const rawSteps = raw.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return { ok: false, plan: null, problems: ["steps 必须是非空数组"], order: null };
  }
  if (rawSteps.length > MAX_STEPS) push(`步骤数 ${rawSteps.length} 超过上限 ${MAX_STEPS}`);

  const steps = [];
  const seen = new Set();
  let openWorld = 0;
  let controls = 0;

  for (let i = 0; i < rawSteps.length; i++) {
    const s = rawSteps[i];
    const at = `第 ${i + 1} 步`;
    if (!s || typeof s !== "object" || Array.isArray(s)) { push(`${at} 不是对象`); continue; }

    const id = typeof s.id === "string" ? s.id.trim() : "";
    if (!ID_RE.test(id)) { push(`${at} 的 id 不合法：${JSON.stringify(s.id)}（要求字母开头，字母数字下划线，≤24 字符）`); continue; }
    if (seen.has(id)) { push(`${at} 的 id 重复：${id}`); continue; }
    seen.add(id);

    const tool = typeof s.tool === "string" ? s.tool : "";
    if (!tool) { push(`${at}（${id}）缺少 tool`); continue; }
    if (registry && !registry.has(tool)) {
      // 幻觉工具名是最常见的失败模式，报错时把可用名单带上，重试才有意义。
      push(`${at}（${id}）的工具不存在：${tool}；可用：${registry.names.join(", ")}`);
      continue;
    }

    const desc = registry ? registry.describe().find((t) => t.name === tool) : null;
    if (desc && desc.openWorld) openWorld++;
    if (desc && desc.equiv_class === EQUIV.CONTROL) controls++;

    const args = s.args === undefined ? {} : s.args;
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      push(`${at}（${id}）的 args 必须是对象`);
      continue;
    }
    // 🔴 引用了上游的字符串到执行期才有值，这里不能整段跳过校验 ——
    //    那会让"带一个 @ 引用"变成绕过 schema 的后门。做法是：
    //    必填只看"键在不在"，类型/枚举/上限只查**字面量**部分。
    if (desc) {
      const required = desc.inputSchema.required || [];
      for (const k of required) {
        if (!(k in args)) push(`${at}（${id}）缺少必填参数：${k}`);
      }
      const literal = {};
      const refKeys = new Set();
      for (const [k, v] of Object.entries(args)) {
        if (hasRef(v)) refKeys.add(k); else literal[k] = v;
      }
      for (const p of validateArgs(desc.inputSchema, literal)) {
        if (/^缺少必填参数：/.test(p) && refKeys.has(p.split("：")[1])) continue;
        push(`${at}（${id}）${p}`);
      }
    }

    const deps = s.deps === undefined ? [] : s.deps;
    if (!Array.isArray(deps) || deps.some((d) => typeof d !== "string")) {
      push(`${at}（${id}）的 deps 必须是字符串数组`);
      continue;
    }
    if (deps.includes(id)) push(`${at}（${id}）不能依赖自己`);
    // 🔴 写操作**不是**"计划非法"，是"要先给用户看一眼"。
    //    早先这里直接判失败，导致预览这条路根本走不通（计划进不来，界面拿不到预览）。
    //    真正的执行拦截在 executor：没确认的写操作会被挡成 rule_blocked。
    const needsConfirm = Boolean(desc && desc.requires_confirmation && s.confirmed !== true);

    steps.push({
      id, tool, args, deps: [...new Set(deps)],
      why: typeof s.why === "string" ? s.why.slice(0, 200) : "",
      confirmed: s.confirmed === true,
      needs_confirmation: needsConfirm,
    });
  }

  if (openWorld > MAX_OPENWORLD) push(`出网步骤 ${openWorld} 个，超过上限 ${MAX_OPENWORLD}`);
  if (controls > 1) push(`反问步骤 ${controls} 个，最多 1 个`);

  // 依赖必须指向已存在的 id（允许指向后面的 id，但那样更容易写错，这里一并接受，靠 topo 兜）
  for (const s of steps) {
    for (const d of s.deps) {
      if (!seen.has(d)) push(`${s.id} 依赖了不存在的步骤 ${d}`);
    }
  }
  const order = problems.length ? null : topo(steps);

  // 反问必须是终点：它没有数据产出，后面还挂步骤等于假装能往下走。
  if (order) {
    for (const s of steps) {
      const desc = registry ? registry.describe().find((t) => t.name === s.tool) : null;
      if (desc && desc.equiv_class === EQUIV.CONTROL && steps.some((o) => o.deps.includes(s.id))) {
        push(`反问步骤 ${s.id} 后面还有步骤依赖它 —— 反问必须是终点`);
      }
    }
  }
  if (!order && !problems.length) push("步骤依赖成环");

  const ok = problems.length === 0;
  return {
    ok,
    problems,
    order: ok ? order.map((s) => s.id) : null,
    plan: ok ? { goal: typeof raw.goal === "string" ? raw.goal.slice(0, 300) : "", steps, prompt_version: PROMPT_VERSION } : null,
  };
}

/** 解析模型原文 → 计划。两步失败都归成 `arg_error`（模型给的东西不合规）。 */
export function parsePlan(text, opts = {}) {
  const j = extractJSON(text);
  if (!j.ok) return { ok: false, plan: null, problems: [j.error], order: null };
  return validatePlan(j.value, opts);
}

/* ─────────────────────── 规则兜底计划（不依赖模型） ─────────────────────── */

const INTENT = [
  // 「超长 / 字数 / 字符」也算质检：用户不会先说"质检"，他只会说"标题是不是太长了"。
  // 这几个词在别处（关键词/出图）不会出现，加上不会误吞其它意图。
  { key: "lint", re: /质检|检查|合规|审一下|过一遍|有没有问题|超长|太长|超字数|字数|字符|lint|check/i },
  { key: "coverage", re: /覆盖|漏了|关键词够|coverage/i },
  { key: "keyword", re: /词频|挖掘|高频词|关键词|keyword/i },
  { key: "image", re: /出图|生图|图片|主图|prompt|提示词|image/i },
];

/** 从上下文里挑出能直接喂给工具的值，避免规则计划全是空参。 */
function ctxListing(ctx) {
  const l = ctx && typeof ctx.listing === "object" && ctx.listing ? ctx.listing : {};
  const out = {};
  for (const k of ["title", "highlights", "bullets", "searchTerms", "description", "brand", "primaryKeyword", "category"]) {
    if (typeof l[k] === "string" && l[k]) out[k] = l[k];
    else if (Array.isArray(l[k]) && l[k].length) out[k] = l[k];
  }
  if (typeof l.isMedia === "boolean") out.isMedia = l.isMedia;
  return out;
}

/**
 * 确定性计划：同样的 (goal, ctx) 永远得到同一张图。
 * 覆盖四类最常见需求；命中不了就返回 null，由调用方如实说"没听懂"，**不硬凑一个计划**。
 * @returns {object|null} 已通过 validatePlan 的计划
 */
export function planByRules(goal, ctx = {}, { registry } = {}) {
  const g = String(goal || "");
  const hit = INTENT.filter((i) => i.re.test(g)).map((i) => i.key);
  if (!hit.length) return null;

  const listing = ctxListing(ctx);
  const hasListing = Object.keys(listing).length > 0;
  const steps = [];

  if (hit.includes("lint")) {
    if (!hasListing) return null; // 没文案就没得质检，别编一个空计划
    steps.push({ id: "s1", tool: "lint_listing", args: { ...listing }, deps: [], why: "先看现有文案违反了哪些规则" });
    steps.push({ id: "s2", tool: "precheck_upload", args: { ...listing }, deps: ["s1"], why: "再看上传前会不会被拦（标题/图片/类目三层）" });
  }

  if (hit.includes("keyword") || hit.includes("coverage")) {
    const text = [listing.title, ...(Array.isArray(listing.bullets) ? listing.bullets : []), listing.description]
      .filter(Boolean).join("\n");
    if (text) {
      steps.push({ id: "k1", tool: "mine_keywords", args: { text, top: 40 }, deps: [], why: "从自己的文案里挖词频" });
      steps.push({
        id: "k2", tool: "analyze_coverage",
        args: { ...listing, keywords: "@k1.terms[*].term", top: 30 },
        deps: ["k1"], why: "拿挖出来的词反查覆盖度，找出漏用的高价值词",
      });
    }
  }

  if (hit.includes("image")) {
    steps.push({ id: "i1", tool: "extract_subject", args: { message: g }, deps: [], why: "先确认要拍的是什么产品" });
    steps.push({
      id: "i2", tool: "plan_image_pack", args: { message: g }, deps: ["i1"],
      why: "主体确认后出整套图规划（首图合规 + 主图 + 详情页）",
    });
  }

  if (!steps.length) return null;
  const v = validatePlan({ goal: g, steps }, { registry });
  return v.ok ? v.plan : null;
}

/* ─────────────────────── 组合入口 ─────────────────────── */

/**
 * 先问模型，失败就退规则，规则也不行就如实失败。
 *
 * @param {object} p
 * @param {string} p.goal
 * @param {object} [p.ctx]
 * @param {object} p.registry
 * @param {(system:string,user:string)=>Promise<string|{text:string,usage:object|null,model:string|null}>} [p.callModel] 不给就只走规则
 * @param {()=>number} [p.now]
 * @returns {Promise<{ok:boolean, plan:object|null, source:"model"|"rules"|"none",
 *                    problems:string[], fallback_reason:string|null, cost_ms:number, prompt_version:string,
 *                    llm_calls:Array<{model:string|null, usage:object|null, durationMs:number}>}>}
 */
export async function plan({ goal, ctx = {}, registry, callModel, now = Date.now }) {
  const t0 = now();
  const g = String(goal || "").trim();
  // 🔴 每次模型调用都记一笔（含 usage 与耗时），供 loop 落盘。
  //    没有这一层，"这一轮花了多少 token"就只能靠猜 —— 而猜出来的账目比没有账目更坏。
  const llmCalls = [];
  const done = (o) => ({ cost_ms: Math.max(0, now() - t0), prompt_version: PROMPT_VERSION, llm_calls: llmCalls.slice(), ...o });

  if (!g) return done({ ok: false, plan: null, source: "none", problems: ["需求为空"], fallback_reason: null });

  let modelProblems = [];
  if (typeof callModel === "function") {
    const callT0 = now();
    try {
      const { system, user } = buildPlannerPrompt({ goal: g, ctx, registry });
      const r = await callModel(system, user);
      // 🔴 零破坏解包（关键）：callModel 有**两种**合法返回值 ——
      //    ① 裸字符串（11 处测试替身就是这么写的：tools/agent-selftest.mjs 多处 + tools/agent-eval.mjs）
      //    ② { text, usage, model }（真实服务端，为了把 usage 传下去才扩的）
      //    把契约改成只接受②，会让那 11 处**本来是对的**替身一起炸 ——
      //    而它们只关心"给我一段文本"。所以这里两种都认。
      const text = typeof r === "string" ? r : (r?.text ?? "");
      const usage = typeof r === "string" ? null : (r?.usage ?? null);
      const model = typeof r === "string" ? null : (r?.model ?? null);
      llmCalls.push({ model, usage, durationMs: Math.max(0, now() - callT0) });
      const v = parsePlan(text, { registry });
      if (v.ok) return done({ ok: true, plan: v.plan, source: "model", problems: [], fallback_reason: null });
      modelProblems = v.problems;
    } catch (e) {
      // 模型超时/断网：记原因，退规则。**不把模型错误包装成"计划失败"**。
      modelProblems = [`模型调用失败：${e && e.message ? e.message : e}`];
    }
  }

  const rp = planByRules(g, ctx, { registry });
  if (rp) {
    return done({
      ok: true, plan: rp, source: "rules", problems: [],
      fallback_reason: modelProblems.length ? modelProblems.join("；") : "未配置模型，走确定性规则计划",
    });
  }
  return done({
    ok: false, plan: null, source: "none",
    problems: modelProblems.length ? modelProblems : ["需求没命中任何已知意图，且没有模型可用"],
    fallback_reason: null,
  });
}

/** 计划失败时给调用方的统一信封（与工具层同口径）。 */
export function planFailEnvelope(problems, hint = "把需求说具体一点，或在设置里配置 AI 模型") {
  return failEnvelope(ERR.ARG, problems.join("；"), hint);
}
