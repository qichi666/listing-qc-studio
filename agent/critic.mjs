/**
 * Critic：跑完之后**自己给自己挑毛病**，并给出下一步能执行的动作。
 *
 * 为什么需要它：Executor 只知道"这一步成功了"，不知道"这次整体交付是否成立"。
 * 典型失败是**所有步骤都 ok、结论却不能用**：
 *   · 质检跑完了，但证据一条都没有 → 用户没法核验；
 *   · 覆盖度跑完了，但 top30 全是自家词 → 结论是"没漏"，其实是没比；
 *   · 计划里少了本该有的一步 → 少了判断，不是少了数据。
 * 这些都不该让用户自己发现。
 *
 * 三条设计约束：
 *   1. **纯函数**。不调模型、不写盘、不 fetch —— 所有断言都能在 Node 里直接跑。
 *      "让模型当裁判"会把不确定性叠到最后一层，评测就没法复现。
 *   2. **只报能定位的问题**。每条 failed_check 必须带 `step_id` 或 `check` 名，
 *      说"结果不太好"等于没说。
 *   3. **fix_ops 有界且可执行**。最多 3 条，每条都是 Planner/Executor 真认识的指令；
 *      给不出动作就明说 `none`，不假装能修。
 *
 * 🔴 本文件不许 import 任何会写盘的模块。
 */

/** 失败原因分类。评测报表按这个维度聚合，所以**新增值要谨慎**（历史数据会断档）。 */
export const CAUSE = Object.freeze({
  /** 计划本身不合法：幻觉工具、成环、超步数 */
  PLAN: "plan_invalid",
  /** 参数/绑定不对：缺必填、类型错、@ 引用取不到 */
  ARG: "arg_mismatch",
  /** 工具内部失败：抛异常、超时 */
  TOOL: "tool_error",
  /** 上游没产出，下游被迫跳过 */
  DATA: "upstream_missing",
  /** 规则拦截：合规/白名单不通过（不是 bug，是设计） */
  RULE: "rule_blocked",
  /** 模型输出不合规（JSON 坏、字段缺） */
  MODEL: "model_output",
  /** 跑通了，但产出不满足任务要求（缺证据/缺字段/样本太少） */
  QUALITY: "quality_gap",
  /** 没发现问题 */
  NONE: "none",
});

/** 单次 critique 最多给几条修复动作。多了执行不完，也没人看得懂。 */
export const MAX_FIX_OPS = 3;

/** 证据少于这个数就算"没证据"。1 条证据撑不起一个结论。 */
export const MIN_EVIDENCE = 1;

/* ─────────────────────── 任务级 rubric ─────────────────────── */

/**
 * 从"用户要什么"推出"这次交付要满足什么"。
 * 只做**能从 plan/result 里验证**的条目；验证不了的（比如"文案写得好不好"）不写进来，
 * 否则 Critic 会开始编结论。
 *
 * @param {{goal:string, plan?:object, expect?:object}} task
 * @returns {{require_evidence:boolean, min_steps:number, require_fields:string[],
 *            min_confidence:number|null, forbid_tools:string[]}}
 */
export function buildRubric(task = {}) {
  const goal = String(task.goal || "");
  const expect = task.expect && typeof task.expect === "object" ? task.expect : {};

  // 判断类需求必须有证据；纯出图/出词的"生成类"不强制（它们产出的是素材，不是结论）。
  const judgement = /质检|检查|合规|覆盖|漏|风险|审|判断|lint|check/i.test(goal);
  // 默认要求：判断类至少 2 步（先读后判），生成类 1 步即可。
  const minSteps = Number.isFinite(expect.min_steps) ? Number(expect.min_steps) : (judgement ? 2 : 1);

  return {
    require_evidence: expect.require_evidence === undefined ? judgement : Boolean(expect.require_evidence),
    min_steps: Math.max(0, minSteps),
    require_fields: Array.isArray(expect.require_fields) ? expect.require_fields.filter((x) => typeof x === "string") : [],
    // 阈值不给默认值：没要求就是 null，避免"0.5 分也算过"的假标准。
    min_confidence: Number.isFinite(expect.min_confidence) ? Number(expect.min_confidence) : null,
    forbid_tools: Array.isArray(expect.forbid_tools) ? expect.forbid_tools.filter((x) => typeof x === "string") : [],
  };
}

/* ─────────────────────── 判定 ─────────────────────── */

/** 错误码 → 原因分类。映射表比一堆 if 好查，也方便评测按类聚合。 */
function causeOf(code) {
  switch (code) {
    case "arg_error": return CAUSE.ARG;
    case "tool_error": return CAUSE.TOOL;
    case "model_timeout": return CAUSE.TOOL;
    case "rule_blocked": return CAUSE.RULE;
    case "tool_not_found": return CAUSE.PLAN;
    default: return CAUSE.TOOL;
  }
}

/** 深层取字段，支持 `a.b.0.c`；取不到返回 undefined。 */
function pick(obj, path) {
  let cur = obj;
  for (const seg of String(path).split(".")) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[seg];
  }
  return cur;
}

/**
 * 评审一次执行结果。
 *
 * @param {object} result runPlan 的返回值
 * @param {object} opts
 * @param {object} [opts.rubric] 不给就用 buildRubric({goal})
 * @param {object} [opts.plan] 用来查"本该有几步""有没有被禁止的工具"
 * @param {object} [opts.registry] 用来判断有没有同类替身可换
 * @param {string} [opts.goal]
 * @param {number} [opts.replanCount] 已经重规划过几次（用于有界重规划）
 * @returns {{ok:boolean, cause_class:string, failed_checks:Array, fix_ops:Array,
 *            summary:string, stats:object}}
 */
export function critique(result, { rubric, plan, registry, goal = "", replanCount = 0 } = {}) {
  const r = result && typeof result === "object" ? result : {};
  const steps = Array.isArray(r.steps) ? r.steps : [];
  const rb = rubric || buildRubric({ goal });
  const failed_checks = [];
  const fix_ops = [];
  const add = (check, severity, detail, stepId = null) => {
    failed_checks.push({ check, severity, detail: String(detail || ""), step_id: stepId });
  };

  const failed = steps.filter((s) => s.status === "failed");
  const skipped = steps.filter((s) => s.status === "skipped");
  const okSteps = steps.filter((s) => s.status === "ok" || s.status === "degraded");
  const evidence = Array.isArray(r.evidence) ? r.evidence : [];

  /* 1. 硬失败：有步骤挂了 */
  for (const s of failed) {
    const code = s.error && s.error.code ? s.error.code : "tool_error";
    add("step_failed", "P", s.error && s.error.message ? s.error.message : `${s.tool} 未产出`, s.id);
    if (code === "arg_error") {
      // 绑定/参数错：不是换工具能解决的，必须改参数或补上游字段。
      fix_ops.push({ op: "supply_arg", step_id: s.id, tool: s.tool, reason: "参数或 @ 引用不可用" });
    } else if (code === "rule_blocked") {
      // 规则拦截是设计，不是故障 —— 明确不给"绕过"的动作。
      fix_ops.push({ op: "report_blocked", step_id: s.id, tool: s.tool, reason: "规则拦截，不重试" });
    } else {
      const desc = registry && registry.has(s.tool) ? registry.describe().find((t) => t.name === s.tool) : null;
      const alts = desc && registry ? registry.candidatesOf(desc.equiv_class, 5).filter((n) => n !== s.tool) : [];
      fix_ops.push(alts.length
        ? { op: "switch_tool", step_id: s.id, from: s.tool, to: alts[0], reason: "同类替身可用" }
        : { op: "retry_step", step_id: s.id, tool: s.tool, reason: "无同类替身，只能重试一次" });
    }
  }

  /* 2. 连带跳过：上游挂了才跳，别重复报 */
  for (const s of skipped) {
    add("step_skipped", "P", s.reason || "上游未产出", s.id);
  }

  /* 3. 计划层面：步数不够 / 用了禁止的工具 */
  const planSteps = plan && Array.isArray(plan.steps) ? plan.steps : steps;
  if (rb.min_steps && planSteps.length < rb.min_steps) {
    add("too_few_steps", "P", `只有 ${planSteps.length} 步，判断类任务至少要 ${rb.min_steps} 步（少了判断，不是少了数据）`);
    fix_ops.push({ op: "replan", reason: "步骤不足，需要补一步判断" });
  }
  for (const t of rb.forbid_tools) {
    if (planSteps.some((s) => s.tool === t)) {
      add("forbidden_tool", "P", `计划里用了本任务禁止的工具：${t}`, null);
      fix_ops.push({ op: "replan", reason: `去掉 ${t}` });
    }
  }

  /* 4. 产出质量：证据 / 必填字段 / 置信度 */
  if (rb.require_evidence && evidence.length < MIN_EVIDENCE) {
    add("no_evidence", "P", "判断类任务一条证据都没有，结论无法核验");
    // 没证据通常意味着"该跑的判断工具没跑"，不是重试能救的。
    fix_ops.push({ op: "replan", reason: "缺证据，需要补一次带证据的判断" });
  }
  for (const f of rb.require_fields) {
    const hit = Object.values(r.outputs || {}).some((v) => pick(v, f) !== undefined);
    if (!hit) {
      add("missing_field", "P", `所有步骤产出里都没有字段 ${f}`, null);
      fix_ops.push({ op: "supply_arg", reason: `补 ${f} 的来源` });
    }
  }
  if (rb.min_confidence !== null && (r.confidence === null || r.confidence === undefined)) {
    // 置信度算不出来是**正常**的（工具没给），不当作缺陷；只在"要求了阈值"时提示。
    add("confidence_missing", "C", "要求了置信度阈值，但本次没有可用的置信度");
  } else if (rb.min_confidence !== null && r.confidence < rb.min_confidence) {
    add("low_confidence", "C", `置信度 ${r.confidence} 低于要求 ${rb.min_confidence}`);
  }

  /* 5. 全部成功但一步都没跑（空计划）*/
  if (!steps.length) {
    add("empty_run", "P", "一步都没执行");
    fix_ops.push({ op: "replan", reason: "计划为空" });
  }

  /* 归类：P 级优先；同级按"最靠前的原因"取，避免一次运行报出两个互斥原因 */
  const pChecks = failed_checks.filter((c) => c.severity === "P");
  let cause = CAUSE.NONE;
  if (pChecks.length) {
    if (failed.length) {
      cause = causeOf(failed[0].error && failed[0].error.code);
    } else if (skipped.length) {
      cause = CAUSE.DATA;
    } else if (pChecks.some((c) => c.check === "empty_run")) {
      cause = CAUSE.PLAN;
    } else if (pChecks.some((c) => c.check === "forbidden_tool")) {
      // 用了本任务禁止的工具 = 违反约束，不是"数据不够"。
      cause = CAUSE.RULE;
    } else {
      cause = CAUSE.QUALITY;
    }
  }

  // 有界：重规划最多 1 次（与 executor 的 replan_count 对齐）。
  const ops = dedupeOps(fix_ops).slice(0, MAX_FIX_OPS);
  const bounded = replanCount >= 1 ? ops.filter((o) => o.op !== "replan") : ops;

  const ok = pChecks.length === 0;
  return {
    ok,
    cause_class: cause,
    failed_checks,
    fix_ops: bounded,
    summary: ok
      ? `通过：${okSteps.length} 步产出，证据 ${evidence.length} 条`
      : `${pChecks.length} 项 P 级问题（${cause}）：${pChecks.map((c) => c.check).join("、")}`,
    stats: {
      steps: steps.length,
      ok: okSteps.length,
      failed: failed.length,
      skipped: skipped.length,
      degraded: steps.filter((s) => s.status === "degraded").length,
      evidence: evidence.length,
    },
  };
}

/** 同一个 (op, step_id, to) 只留一条：Executor 不需要两份一样的指令。 */
function dedupeOps(ops) {
  const seen = new Set();
  const out = [];
  for (const o of ops) {
    const k = `${o.op}|${o.step_id || ""}|${o.to || ""}|${o.reason || ""}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(o);
  }
  return out;
}
