/**
 * 统一信封（Agent 层与所有工具的唯一边界）。
 *
 * 为什么要有它：
 *   没有信封时，每个工具各返回一种形状 —— 有的 `{ok, result}`、有的直接返回数组、
 *   有的抛异常。于是 Planner 要写 N 个分支去猜，Critic 没法统一判断"这条结论有没有证据"，
 *   trace 也没法统一记字段。信封的作用是把"每个工具一种格式"收敛成"一种格式 × N 个工具"。
 *
 * 🔴 铁律：
 *   1. `cost_ms` 由 registry 计时后写入，**不许工具自己填** —— 自己填的耗时是自述，不是测量。
 *   2. `confidence` 只在工具真的算得出来时给；算不出来给 `null`，不许给 0.8 这种"看起来合理"的数。
 *   3. `evidence` 必须是**结构化引用**（rule + source + level），不是一句自然语言解释。
 *      Critic 要能拿它去比对规则表，字符串解释做不到这一点。
 *   4. 失败时 `data` 为 null，`error` 必填；成功时 `error` 为 null。二者互斥，不许同时有值。
 */

/** 四类错误码：与 trace 的失败归因一一对应，不许再发明第五类。 */
export const ERR = Object.freeze({
  /** 工具内部报错（解析失败、文件不存在、上游 5xx） */
  TOOL: "tool_error",
  /** 参数不合法（缺必填、类型错、超范围） */
  ARG: "arg_error",
  /** 被规则拦下（合规红线、权限、写操作未确认） */
  RULE: "rule_blocked",
  /** 模型或网络超时 */
  TIMEOUT: "model_timeout",
  /** 工具不在白名单（只有 registry 会产出这一种） */
  NOT_FOUND: "tool_not_found",
});

export const ERROR_CODES = Object.freeze(Object.values(ERR));

/**
 * 成功信封。
 * @param {unknown} data
 * @param {{evidence?: Array, confidence?: number|null, equiv_class?: string, handle?: string}} extra
 */
export function okEnvelope(data, extra = {}) {
  return {
    ok: true,
    data: data === undefined ? null : data,
    evidence: Array.isArray(extra.evidence) ? extra.evidence : [],
    confidence: normalizeConfidence(extra.confidence),
    cost_ms: 0,                       // 由 registry 覆盖
    equiv_class: extra.equiv_class || "",
    handle: extra.handle || null,
    error: null,
  };
}

/**
 * 失败信封。
 * @param {string} code ERR 里的值
 * @param {string} message 给人看的
 * @param {string} [hint] 给模型看的下一步（SWE-agent 的 ACI 思路：错误要可操作）
 */
export function failEnvelope(code, message, hint = "") {
  return {
    ok: false,
    data: null,
    evidence: [],
    confidence: null,
    cost_ms: 0,
    equiv_class: "",
    handle: null,
    error: { code, message, ...(hint ? { hint } : {}) },
  };
}

/** 0–1 之外的一律当"没算出来"，不夹取 —— 夹取会把脏数据洗成看起来合法的值。 */
export function normalizeConfidence(v) {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1) return null;
  return Math.round(n * 1000) / 1000;
}

/**
 * 信封自检：返回问题列表，空数组 = 合格。
 * 用途有两个：registry 出包前跑一遍；selftest 用它证明"没有工具能绕过信封"。
 */
export function checkEnvelope(env) {
  const bad = [];
  if (!env || typeof env !== "object") return ["信封不是对象"];
  if (typeof env.ok !== "boolean") bad.push("ok 必须是布尔");
  if (!("data" in env)) bad.push("缺 data");
  if (!Array.isArray(env.evidence)) bad.push("evidence 必须是数组");
  if (env.confidence !== null && (typeof env.confidence !== "number" || env.confidence < 0 || env.confidence > 1)) {
    bad.push("confidence 必须是 0–1 或 null");
  }
  if (typeof env.cost_ms !== "number" || !Number.isFinite(env.cost_ms) || env.cost_ms < 0) {
    bad.push("cost_ms 必须是非负数");
  }
  if (typeof env.equiv_class !== "string") bad.push("equiv_class 必须是字符串");

  const hasErr = env.error !== null && env.error !== undefined;
  if (env.ok === true && hasErr) bad.push("成功信封不许带 error");
  if (env.ok === false) {
    if (!hasErr) bad.push("失败信封必须带 error");
    else if (!ERROR_CODES.includes(env.error.code)) bad.push(`error.code 不在四类里：${env.error.code}`);
    if (env.data !== null) bad.push("失败信封的 data 必须是 null");
  }
  return bad;
}

/**
 * 从 lint / precheck 的命中项里提取结构化证据。
 * 🔴 只认带 `source` 的条目：没有出处的结论不进 evidence，因为 Critic 无法核验它。
 */
export function evidenceFromHits(hits, { limit = 200 } = {}) {
  if (!Array.isArray(hits)) return [];
  return hits
    .filter((h) => h && h.source)
    .slice(0, limit)
    .map((h) => ({
      rule: String(h.id || h.rule || ""),
      source: String(h.source),
      level: h.level === "P" || h.level === "C" ? h.level : "C",
      scope: h.scope ? String(h.scope) : undefined,
    }));
}
