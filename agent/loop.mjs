/**
 * Agent 主循环：规划 → 执行 → 评审 →（最多一次）重规划 → 交付。
 *
 * 为什么把循环单独放一个文件：server.mjs 只该做"收请求、发事件"，
 * 而"失败之后要不要再来一次"是**业务判断**，必须能在 Node 里直接断言。
 *
 * 三条硬规则：
 *   1. **重规划最多 1 次**（`MAX_REPLAN`）。第二次重规划通常意味着问题不在计划，
 *      而在工具或数据 —— 再试只是把同一个失败跑第三遍，还多花一次模型额度。
 *   2. **反问即暂停**。计划产出 `ask_user` 时立刻返回 `awaiting_user`，
 *      不带答案就往下跑等于自己替用户编一个答案。
 *   3. **Critic 说不过就如实说不过**。不把"有 P 级问题"包装成"部分成功"。
 */

import { plan as planTask, PROMPT_VERSION } from "./planner.mjs";
import { runPlan } from "./executor.mjs";
import { critique, buildRubric } from "./critic.mjs";

/** 重规划上限。改这个值要同时改评测报表里的口径说明。 */
export const MAX_REPLAN = 1;

/**
 * @param {object} p
 * @param {string} p.goal
 * @param {object} [p.ctx]
 * @param {object} [p.answers] 上一轮反问的回答；给了就并进 ctx
 * @param {object} [p.expect] 任务级 rubric 覆盖（评测用）
 * @param {string} [p.sessionId]
 * @param {string} [p.runId]
 * @param {object} p.registry
 * @param {(system:string,user:string)=>Promise<string>} [p.callModel]
 * @param {object} [p.memory] createMemory 的实例；不给就不记
 * @param {(ev:object)=>void} [p.onEvent]
 * @param {()=>number} [p.now]
 */
export async function runAgent({
  goal, ctx = {}, answers = null, expect = null, sessionId = "", runId = "", confirm = false,
  registry, callModel, memory = null, onEvent, now = Date.now,
}) {
  const t0 = now();
  const emit = (ev) => { try { if (typeof onEvent === "function") onEvent(ev); } catch { /* 事件坏了不该拖垮执行 */ } };
  const g = String(goal || "").trim();
  const baseCtx = { ...(ctx && typeof ctx === "object" ? ctx : {}) };
  if (answers && typeof answers === "object") baseCtx.answers = answers;

  const rubric = buildRubric({ goal: g, expect: expect || baseCtx.expect });

  if (!g) {
    return {
      ok: false, stage: "plan", error: { code: "arg_error", message: "需求为空", hint: "说一句要做什么" },
      plan: null, plan_source: "none", steps: [], outputs: {}, evidence: [],
      confidence: null, awaiting_user: null, critique: null, replan_count: 0,
      prompt_version: PROMPT_VERSION, cost_ms: Math.max(0, now() - t0),
    };
  }

  let planCost = 0;
  // 🔴 模型调用台账：初次规划 + 可能的重规划，两次都记（重规划也是真金白银的一次调用）。
  const llmCalls = [];
  let p = await planTask({ goal: g, ctx: baseCtx, registry, callModel, now });
  planCost += p.cost_ms;
  if (Array.isArray(p.llm_calls)) llmCalls.push(...p.llm_calls);

  if (!p.ok) {
    emit({ type: "plan_failed", problems: p.problems, source: p.source });
    const out = {
      ok: false, stage: "plan", plan: null, plan_source: p.source, steps: [], outputs: {},
      evidence: [], confidence: null, awaiting_user: null, replan_count: 0,
      critique: { ok: false, cause_class: "plan_invalid", failed_checks: p.problems.map((x) => ({ check: "plan_invalid", severity: "P", detail: x, step_id: null })), fix_ops: [], summary: "计划没生成出来", stats: {} },
      prompt_version: PROMPT_VERSION,
      // problems 单独给一份：界面要按条展示，比从 error.message 里切分靠谱。
      problems: p.problems.slice(),
      error: { code: "arg_error", message: p.problems.join("；"), hint: "把需求说具体一点，或在设置里配置 AI 模型" },
      cost_ms: Math.max(0, now() - t0),
    };
    if (memory && runId) {
      try {
        // 🔴 规划失败也要落决策轨迹：失败的原因本身就是最值得复盘的东西。
        memory.recordRun({
          runId, goal: g, planSource: p.source, promptVersion: PROMPT_VERSION, ok: false,
          steps: [], evidence: [], confidence: null, costMs: out.cost_ms, cause: "plan_invalid",
          decisions: (p.problems || []).slice(0, 10),
          llmCalls,
        });
      } catch { /* 记忆失败不影响主流程 */ }
    }
    return out;
  }

  emit({ type: "plan_ready", plan: p.plan, source: p.source, fallback_reason: p.fallback_reason, cost_ms: p.cost_ms });

  // 写操作预览：先把"要动什么"摊开给用户看，确认了再执行。
  // confirm=true 时把计划里所有步骤标成已确认（用户在界面上点过一次）。
  const writeSteps = (p.plan.steps || []).filter((st) => st.needs_confirmation);
  if (writeSteps.length && !confirm) {
    const preview = writeSteps.map((st) => ({ id: st.id, tool: st.tool, args: st.args }));
    emit({ type: "awaiting_confirmation", steps: preview });
    // 🔴 预览也必须发 run_done：SSE 里没有终止事件，前端就只能停在"规划中…"，
    //    用户既看不到"在等你确认"，也没有可点的按钮 —— 功能等于没做。
    emit({ type: "run_done", ok: true, stage: "awaiting_confirmation", cause: "none", awaiting_confirmation: true, preview_count: preview.length, replan_count: 0, confidence: null, evidence_count: 0, cost_ms: Math.max(0, now() - t0) });
    return {
      ok: true, stage: "awaiting_confirmation", plan: p.plan, plan_source: p.source,
      fallback_reason: p.fallback_reason, steps: [], outputs: {}, evidence: [],
      confidence: null, awaiting_user: null, replan_count: 0,
      preview,
      critique: { ok: true, cause_class: "none", failed_checks: [], fix_ops: [], summary: `有 ${writeSteps.length} 个写操作等你确认`, stats: {} },
      prompt_version: PROMPT_VERSION,
      error: null, cost_ms: Math.max(0, now() - t0),
    };
  }

  // 用户已确认：把标记落到计划上，executor 才肯执行写操作。
  if (confirm) {
    p = { ...p, plan: { ...p.plan, steps: p.plan.steps.map((st) => ({ ...st, confirmed: true, needs_confirmation: false })) } };
  }

  let result = await runPlan(p.plan, { registry, ctx: baseCtx, onEvent });
  let c = critique(result, { rubric, plan: p.plan, registry, goal: g, replanCount: 0 });
  let replanCount = 0;

  // 有界重规划：只在 Critic 明确给了 replan 动作时才做。
  const wantsReplan = c.fix_ops.some((o) => o.op === "replan");
  if (!c.ok && wantsReplan && replanCount < MAX_REPLAN) {
    replanCount++;
    emit({ type: "replan", attempt: replanCount, cause: c.cause_class, problems: c.failed_checks.map((x) => x.detail) });
    // 把问题带进 prompt：不带的话模型会原样再生成一遍同样的计划。
    const p2 = await planTask({
      goal: g,
      ctx: { ...baseCtx, prior_problems: c.failed_checks.map((x) => x.detail) },
      registry, callModel, now,
    });
    planCost += p2.cost_ms;
    if (Array.isArray(p2.llm_calls)) llmCalls.push(...p2.llm_calls);
    if (p2.ok) {
      p = p2;
      result = await runPlan(p.plan, { registry, ctx: baseCtx, onEvent });
      c = critique(result, { rubric, plan: p.plan, registry, goal: g, replanCount });
    }
  }

  const out = {
    ok: result.ok && c.ok,
    stage: result.awaiting_user ? "awaiting_user" : "run",
    plan: p.plan,
    plan_source: p.source,
    fallback_reason: p.fallback_reason,
    steps: result.steps,
    outputs: result.outputs,
    evidence: result.evidence,
    confidence: result.confidence,
    awaiting_user: result.awaiting_user,
    critique: c,
    replan_count: replanCount,
    prompt_version: PROMPT_VERSION,
    error: result.error || (c.ok ? null : { code: "quality_gap", message: c.summary, hint: "看 critique.failed_checks" }),
    cost_ms: planCost + result.cost_ms,
  };

  if (memory) {
    try {
      if (runId) {
        // 🔴 决策轨迹 = 计划里每一步的「为什么」+ Critic 的归因。
        //    两者都是**判断**的产物：前者说明"打算怎么做"，后者说明"结果差在哪"。
        //    少了 why 就只剩"做了什么"，复盘时看不出它在哪一步判断错了。
        const decisions = [];
        for (const st of (p.plan?.steps || [])) {
          if (st?.why) decisions.push(String(st.why));
        }
        if (c?.cause_class && c.cause_class !== "none") decisions.push(`归因：${c.cause_class}`);
        memory.recordRun({
          runId, goal: g, planSource: p.source, promptVersion: PROMPT_VERSION,
          ok: out.ok, steps: out.steps, evidence: out.evidence,
          confidence: out.confidence, costMs: out.cost_ms, cause: c.cause_class,
          decisions,
          llmCalls,
        });
      }
      if (sessionId) {
        // 答案进会话：下一轮再问同一件事时不必让用户重说。
        memory.appendTurn(sessionId, { goal: g, answers, runId: runId || null, ok: out.ok });
      }
    } catch { /* 记忆失败不影响主流程 */ }
  }

  emit({
    type: "run_done", ok: out.ok, stage: out.stage, cause: c.cause_class,
    replan_count: replanCount, confidence: out.confidence,
    evidence_count: out.evidence.length, awaiting_user: out.awaiting_user,
    cost_ms: out.cost_ms,
  });
  return out;
}
