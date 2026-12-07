/**
 * 工具注册表：白名单、参数校验、信封包装、等价类。
 *
 * 存在的理由（三条，都是踩过或预见的坑）：
 *   1. **白名单**：Agent 只能调注册表里的工具。没有这一层，Planner 幻觉出一个工具名，
 *      Executor 就得抛 "not a function"，错误会冒到用户面前。
 *   2. **统一包装**：工具只返回裸数据，信封由这里加。避免"每个工具各写一套返回结构"。
 *   3. **等价类**：降级时只允许同类替换。跨类降级会**静默改变语义** ——
 *      `lint_listing` 失败后拿 `mine_keywords` 顶上，返回的是词频，不是合规结论，
 *      但调用方看到的都是 ok:true，这就成了最难查的一类 bug。
 *
 * 🔴 铁律：本文件不许 import 任何会写盘的模块。它只做分发与校验，不产生副作用。
 */

import { ERR, okEnvelope, failEnvelope, checkEnvelope, normalizeConfidence } from "./envelope.mjs";

/** 等价类：只有同类才能互相降级。新增类要先想清楚"它跟谁等价"。 */
export const EQUIV = Object.freeze({
  /** 合规/预校验/覆盖度 —— 都是"读文案给判断" */
  LINT: "lint",
  /** 词频/词权重/词库快照/建议词 —— 都是"关于词的证据" */
  KEYWORD: "keyword",
  /** 模板/主体/驱动/提示词/整套规划 —— 都是"为出图做准备" */
  PROMPT: "prompt",
  /** 读历史、比快照 —— 都是"关于过去的事实" */
  STATE: "state",
  /** 控制流（反问）。不参与降级，也不参与 DAG 的普通步骤。 */
  CONTROL: "control",
});

export const EQUIV_CLASSES = Object.freeze(Object.values(EQUIV));

/* ─────────────────────── 最小 JSON Schema 校验 ───────────────────────
 * 只支持本项目用得到的子集：type / required / enum / items / maxItems / maximum / minimum。
 * 为什么不引 ajv：零依赖是这个项目的可移植性前提；而完整 JSON Schema 的边界
 * （$ref、oneOf、patternProperties）在这里用不上，支持它只会让"校验器本身"成为新的 bug 来源。
 * 不支持的关键字**静默忽略**，但 `describeLimits()` 会把子集写出来，避免有人以为它全支持。
 */
const SUPPORTED = Object.freeze(["type", "required", "properties", "items", "enum", "maxItems", "maximum", "minimum", "description"]);

function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (Number.isInteger(v)) return "integer";
  return typeof v;
}

function matchesType(v, want) {
  const t = typeOf(v);
  if (want === "number") return t === "number" || t === "integer";
  if (want === "integer") return t === "integer";
  return t === want;
}

/**
 * 校验入参，返回问题数组（空 = 通过）。
 * 注意：不做类型强转 —— 强转会把 "12abc" 悄悄变成 12，让参数错误变成业务错误。
 */
export function validateArgs(schema, args) {
  const bad = [];
  if (!schema || typeof schema !== "object") return ["工具缺少 inputSchema"];
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};

  for (const key of schema.required || []) {
    if (a[key] === undefined || a[key] === null || a[key] === "") bad.push(`缺少必填参数：${key}`);
  }
  const props = schema.properties || {};
  for (const [key, sub] of Object.entries(props)) {
    if (a[key] === undefined) continue;
    if (sub.type && !matchesType(a[key], sub.type)) {
      bad.push(`参数 ${key} 类型应为 ${sub.type}，实际是 ${typeOf(a[key])}`);
      continue;
    }
    if (Array.isArray(sub.enum) && !sub.enum.includes(a[key])) {
      bad.push(`参数 ${key} 必须是 ${sub.enum.join(" / ")} 之一`);
    }
    if (typeof a[key] === "number") {
      if (typeof sub.maximum === "number" && a[key] > sub.maximum) bad.push(`参数 ${key} 不得超过 ${sub.maximum}`);
      if (typeof sub.minimum === "number" && a[key] < sub.minimum) bad.push(`参数 ${key} 不得小于 ${sub.minimum}`);
    }
    if (Array.isArray(a[key]) && typeof sub.maxItems === "number" && a[key].length > sub.maxItems) {
      bad.push(`参数 ${key} 最多 ${sub.maxItems} 项，实际 ${a[key].length} 项`);
    }
    if (Array.isArray(a[key]) && sub.items?.type) {
      const wrong = a[key].findIndex((x) => !matchesType(x, sub.items.type));
      if (wrong >= 0) bad.push(`参数 ${key}[${wrong}] 类型应为 ${sub.items.type}`);
    }
  }
  return bad;
}

export function describeLimits() {
  return { supported: [...SUPPORTED], note: "未列出的 JSON Schema 关键字会被忽略；需要新关键字时先补 validateArgs 的断言。" };
}

/* ─────────────────────── 注册表 ─────────────────────── */

/**
 * @param {Array<{name:string,title:string,equiv_class:string,openWorld?:boolean,
 *               requires_confirmation?:boolean,inputSchema:object,
 *               run:(args:object,ctx:object)=>any}>} tools
 */
export function createRegistry(tools) {
  if (!Array.isArray(tools) || tools.length === 0) throw new Error("注册表至少要有一个工具");

  const byName = new Map();
  for (const t of tools) {
    if (!t || typeof t.name !== "string" || !/^[a-z][a-z0-9_]{1,48}$/.test(t.name)) {
      throw new Error(`工具名不合法：${JSON.stringify(t?.name)}（要求小写字母开头，只含 a-z0-9_）`);
    }
    if (byName.has(t.name)) throw new Error(`工具名重复：${t.name}`);
    if (!EQUIV_CLASSES.includes(t.equiv_class)) {
      throw new Error(`工具 ${t.name} 的等价类不合法：${t.equiv_class}`);
    }
    if (typeof t.run !== "function") throw new Error(`工具 ${t.name} 缺少 run()`);
    if (!t.inputSchema || t.inputSchema.type !== "object") {
      throw new Error(`工具 ${t.name} 的 inputSchema 必须是 object`);
    }
    byName.set(t.name, t);
  }

  const names = [...byName.keys()];

  /** 白名单判定。单独暴露是为了让 selftest 能直接测"不存在的工具名被拒"。 */
  function has(name) {
    return byName.has(name);
  }

  /** 同类才可降级；跨类一律 false，由调用方记 trace 而不是静默替换。 */
  function canDowngrade(from, to) {
    const a = byName.get(from);
    const b = byName.get(to);
    if (!a || !b) return false;
    if (a.equiv_class === EQUIV.CONTROL || b.equiv_class === EQUIV.CONTROL) return false;
    return a.equiv_class === b.equiv_class;
  }

  /** 按等价类取候选（Planner 的"单轮候选 ≤5"靠它裁剪）。 */
  function candidatesOf(cls, limit = 5) {
    return names.filter((n) => byName.get(n).equiv_class === cls).slice(0, limit);
  }

  /**
   * 唯一调用入口。
   * @param {string} name
   * @param {object} args
   * @param {{now?:()=>number}} [opts] now 可注入，让 selftest 能构造确定的耗时
   */
  async function invoke(name, args = {}, opts = {}) {
    const now = typeof opts.now === "function" ? opts.now : Date.now;
    const t0 = now();

    if (!byName.has(name)) {
      return failEnvelope(ERR.NOT_FOUND, `没有这个工具：${name}`, `可用工具：${names.join(", ")}`);
    }
    const tool = byName.get(name);

    const argProblems = validateArgs(tool.inputSchema, args);
    if (argProblems.length) {
      return failEnvelope(ERR.ARG, argProblems.join("；"), "按 inputSchema 修正参数后重试；不要改工具名。");
    }

    let raw;
    try {
      raw = await tool.run(args, { now });
    } catch (e) {
      const msg = e && e.message ? String(e.message) : String(e);
      const code = /timeout|timed out|ETIMEDOUT/i.test(msg) ? ERR.TIMEOUT : ERR.TOOL;
      const env = failEnvelope(code, `${name} 执行失败：${msg}`, "这属于工具内部错误，不要用同名参数重试超过 1 次。");
      env.cost_ms = Math.max(0, now() - t0);
      return env;
    }

    // 工具可以返回 `{ data, evidence, confidence, handle }` 或直接返回数据本身。
    const isBoxed = raw && typeof raw === "object" && !Array.isArray(raw) && ("data" in raw || "evidence" in raw || "confidence" in raw);
    const env = okEnvelope(isBoxed ? raw.data : raw, {
      evidence: isBoxed ? raw.evidence : [],
      confidence: isBoxed ? raw.confidence : null,
      equiv_class: tool.equiv_class,
      handle: isBoxed ? raw.handle : undefined,
    });
    env.cost_ms = Math.max(0, now() - t0);

    const problems = checkEnvelope(env);
    if (problems.length) {
      const bad = failEnvelope(ERR.TOOL, `工具 ${name} 返回的信封不合格：${problems.join("；")}`, "这是实现缺陷，不要重试。");
      bad.cost_ms = env.cost_ms;
      return bad;
    }
    return env;
  }

  return {
    names,
    has,
    canDowngrade,
    candidatesOf,
    invoke,
    get size() { return names.length; },
    /** 对外描述（给 Planner 的 prompt 用），不含 run，避免被误当成可直接执行。 */
    describe() {
      return names.map((n) => {
        const t = byName.get(n);
        return {
          name: t.name,
          title: t.title,
          equiv_class: t.equiv_class,
          openWorld: Boolean(t.openWorld),
          requires_confirmation: Boolean(t.requires_confirmation),
          inputSchema: t.inputSchema,
        };
      });
    },
  };
}

/** 供 Planner prompt 用的紧凑清单：一行一个，控制上下文长度。 */
export function compactToolList(reg) {
  return reg.describe().map((t) => `- ${t.name}（${t.equiv_class}）：${t.title}${t.openWorld ? " [出网]" : ""}`).join("\n");
}

export { normalizeConfidence };
