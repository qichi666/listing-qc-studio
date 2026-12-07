/**
 * Executor：按 DAG 顺序执行计划，失败时**只做三种有据可查的处理**：
 *   重试 1 次 → 同类降级（且仅当没人依赖它的产出）→ 如实上报。
 *
 * 为什么不做"自动修参数再试"：那是拿猜测替代证据。参数错就是参数错，
 * 让 Planner 带着具体 problems 重规划一次，比在这里瞎改靠谱。
 *
 * 为什么不做并行：本项目的步骤是**顺序高耦合**的（质检结论要进 Prompt、
 * 词频结果要进覆盖度）。并行只在步骤之间无依赖时成立，而那种情况下
 * 用户等待时间本来就由最慢那一步决定 —— 收益接近零，状态却难复现。
 *
 * 🔴 不写盘、不 fetch、不读环境变量。所有副作用都在 registry 里的工具内部。
 */

import { validatePlan } from "./planner.mjs";
import { ERR, failEnvelope } from "./envelope.mjs";
import { validateArgs, EQUIV } from "./registry.mjs";

/** 重试次数上限。工具是确定性的，重试 2 次以上只是把同一段失败跑三遍。 */
export const MAX_RETRY = 1;

/** 每个失败步骤最多尝试几个同类替身。多了等于乱试。 */
export const MAX_DEGRADE_TRIES = 2;

/* ─────────────────────── 数据绑定 ─────────────────────── */

/**
 * 解析 `@s1.data.terms[*].term` 这类引用。
 * 解析不到就抛错 —— **绝不把 "@s1.data.x" 原样传给工具**，那会让参数校验
 * 报一个看起来毫无关系的类型错误，排查时根本想不到是绑定坏了。
 */
export function resolvePath(root, path) {
  const segs = path.split(".").filter((x) => x !== "");
  let cur = root;
  for (const seg of segs) {
    if (seg === "*") continue; // 通配由上一层负责展开
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) {
        throw new Error(`路径 ${path} 在 ${seg} 处越界（数组长度 ${cur.length}）`);
      }
      cur = cur[idx];
    } else if (cur && typeof cur === "object") {
      if (!(seg in cur)) throw new Error(`路径 ${path} 在 ${seg} 处不存在`);
      cur = cur[seg];
    } else {
      throw new Error(`路径 ${path} 在 ${seg} 处无法继续（当前值不是对象）`);
    }
  }
  return cur;
}

/** 支持 `a[*].b` 这种展开：把数组里每项的 b 取出来组成新数组。 */
export function resolveRef(expr, outputs) {
  const s = String(expr);
  if (!s.startsWith("@")) return expr;
  const body = s.slice(1);
  const m = body.match(/^([A-Za-z][A-Za-z0-9_]{0,23})(?:\.(.*))?$/);
  if (!m) throw new Error(`引用格式不对：${s}（应形如 @s1 或 @s1.data.x）`);
  const [, id, rest] = m;
  if (!(id in outputs)) throw new Error(`引用了还没产出的步骤：${id}`);
  const root = outputs[id];
  if (!rest) return root;
  // `[*]` 只允许出现在最后一段之前，且只展开一层 —— 够用，且行为可预测。
  const star = rest.match(/^(.*)\[\*\]\.([A-Za-z0-9_.]+)$/);
  if (star) {
    const arr = resolvePath(root, star[1]);
    if (!Array.isArray(arr)) throw new Error(`引用 ${s} 的 ${star[1]} 不是数组`);
    return arr.map((it) => resolvePath(it, star[2]));
  }
  return resolvePath(root, rest);
}

/** 递归替换 args 里的引用。解析失败抛错，由调用方转成 arg_error。 */
export function bindArgs(args, outputs) {
  if (typeof args === "string") {
    return args.startsWith("@") ? resolveRef(args, outputs) : args;
  }
  if (Array.isArray(args)) return args.map((a) => bindArgs(a, outputs));
  if (args && typeof args === "object") {
    const out = {};
    for (const [k, v] of Object.entries(args)) out[k] = bindArgs(v, outputs);
    return out;
  }
  return args;
}

/* ─────────────────────── 执行 ─────────────────────── */

/** 可重试的错误码：工具内部错误与超时。参数错/规则拦截重试无意义。 */
const RETRYABLE = new Set([ERR.TOOL, ERR.TIMEOUT]);

/** 证据去重：同一条规则同一个出处只留一条。 */
function mergeEvidence(list, add) {
  const seen = new Set(list.map((e) => `${e.rule}|${e.source}`));
  for (const e of add || []) {
    const k = `${e.rule}|${e.source}`;
    if (!seen.has(k)) { seen.add(k); list.push(e); }
  }
  return list;
}

/**
 * @param {object} plan 已通过 validatePlan 的计划
 * @param {object} p
 * @param {object} p.registry
 * @param {object} [p.ctx]
 * @param {number} [p.maxRetry]
 * @param {boolean} [p.allowDegrade]
 * @param {(ev:object)=>void} [p.onEvent] 事件回调（给 SSE 用）；抛错不影响执行
 * @param {()=>number} [p.now]
 * @returns {Promise<{ok:boolean, steps:Array, outputs:object, evidence:Array,
 *                    confidence:number|null, cost_ms:number, awaiting_user:object|null,
 *                    error:object|null}>}
 */
export async function runPlan(plan, {
  registry, ctx = {}, maxRetry = MAX_RETRY, allowDegrade = true, onEvent, now = Date.now,
} = {}) {
  const t0 = now();
  const emit = (ev) => { try { if (typeof onEvent === "function") onEvent(ev); } catch { /* 回调坏了不该拖垮执行 */ } };

  const v = validatePlan(plan, { registry });
  if (!v.ok) {
    return {
      ok: false, steps: [], outputs: {}, evidence: [], confidence: null,
      cost_ms: Math.max(0, now() - t0), awaiting_user: null,
      error: failEnvelope(ERR.ARG, `计划不合法：${v.problems.join("；")}`, "先修计划再执行；不要跳过校验").error,
    };
  }

  const steps = v.order.map((id) => plan.steps.find((s) => s.id === id));
  const outputs = {};
  const trace = [];
  const evidence = [];
  const failed = new Set();
  let awaiting = null;

  for (const step of steps) {
    const desc = registry.describe().find((t) => t.name === step.tool);
    const base = { id: step.id, tool: step.tool, why: step.why };

    // 上游没产出 → 跳过。**不带着半截数据继续跑**，那会产出一个看起来正常的错结论。
    const deadDeps = step.deps.filter((d) => failed.has(d));
    if (deadDeps.length) {
      failed.add(step.id);
      trace.push({ ...base, status: "skipped", reason: `上游 ${deadDeps.join(",")} 失败，本步没有可用输入`, cost_ms: 0 });
      emit({ type: "step_skipped", step_id: step.id, tool: step.tool, reason: `上游 ${deadDeps.join(",")} 失败` });
      continue;
    }

    let args;
    try {
      args = bindArgs(step.args, outputs);
    } catch (e) {
      failed.add(step.id);
      const err = failEnvelope(ERR.ARG, `参数绑定失败：${e.message}`, "上游产出里没有这个字段，检查计划里的 @ 引用");
      trace.push({ ...base, status: "failed", error: err.error, cost_ms: 0 });
      emit({ type: "step_failed", step_id: step.id, tool: step.tool, error: err.error });
      continue;
    }

    // 🔴 纵深防御：即使调用方漏了预览，写操作没确认也不许执行。
    if (step.needs_confirmation) {
      failed.add(step.id);
      const err = failEnvelope(ERR.RULE, `${step.tool} 是写操作，未确认不执行`, "先给用户看预览，确认后带 confirm:true 重跑").error;
      trace.push({ ...base, status: "blocked", error: err, cost_ms: 0 });
      emit({ type: "step_blocked", step_id: step.id, tool: step.tool, reason: "写操作未确认" });
      continue;
    }

    emit({ type: "step_start", step_id: step.id, tool: step.tool, why: step.why });

    // 🔴 invoke 的契约是"永不抛"，但边界上仍然兜一层：第三方/替身注册表真抛了，
    //    也不能让整次运行 500 —— 转成 tool_error 至少还留得下 trace。
    const safeInvoke = async (name, a) => {
      try {
        return await registry.invoke(name, a, { now });
      } catch (e) {
        return failEnvelope(ERR.TOOL, `${name} 执行失败：${e && e.message ? e.message : e}`, "工具内部错误，最多重试 1 次。");
      }
    };
    let env = await safeInvoke(step.tool, args);
    let retried = 0;
    while (!env.ok && RETRYABLE.has(env.error.code) && retried < maxRetry) {
      retried++;
      emit({ type: "step_retry", step_id: step.id, tool: step.tool, attempt: retried });
      env = await safeInvoke(step.tool, args);
    }

    // 降级：同类、且**没有任何下游依赖它的产出**（否则替身的数据形状不同，下游会炸）。
    let degradedTo = null;
    const hasDownstream = steps.some((o) => o.deps.includes(step.id));
    if (!env.ok && allowDegrade && desc && desc.equiv_class !== EQUIV.CONTROL && !hasDownstream) {
      const cands = registry.candidatesOf(desc.equiv_class, MAX_DEGRADE_TRIES + 1)
        .filter((n) => n !== step.tool);
      for (const cand of cands.slice(0, MAX_DEGRADE_TRIES)) {
        const cd = registry.describe().find((t) => t.name === cand);
        if (!cd) continue;
        const bad = validateArgs(cd.inputSchema, args);
        if (bad.length) continue; // 参数对不上就不试 —— 硬塞参数等于制造第二个错误
        const alt = await safeInvoke(cand, args);
        if (alt.ok) {
          env = alt;
          degradedTo = cand;
          emit({ type: "step_degraded", step_id: step.id, from: step.tool, to: cand, reason: "原工具失败，同类替身接管" });
          break;
        }
      }
    }

    if (env.ok) {
      outputs[step.id] = env.data;
      mergeEvidence(evidence, env.evidence);
      trace.push({
        ...base, status: degradedTo ? "degraded" : "ok",
        degraded_to: degradedTo, confidence: env.confidence, cost_ms: env.cost_ms,
      });
      emit({
        type: "step_ok", step_id: step.id, tool: degradedTo || step.tool, degraded_from: degradedTo ? step.tool : null,
        cost_ms: env.cost_ms, confidence: env.confidence,
      });
      if (desc && desc.equiv_class === EQUIV.CONTROL) {
        // 反问是终点：拿到问题就停，等用户回答后由调用方决定是否重规划。
        awaiting = { step_id: step.id, ...env.data };
        emit({ type: "awaiting_user", step_id: step.id, question: env.data && env.data.question });
        break;
      }
      continue;
    }

    failed.add(step.id);
    trace.push({ ...base, status: "failed", error: env, cost_ms: env.cost_ms, retried });
    emit({ type: "step_failed", step_id: step.id, tool: step.tool, error: env.error && env.error.message });
  }

  const okCount = trace.filter((t) => t.status === "ok" || t.status === "degraded").length;
  const failedCount = trace.filter((t) => t.status === "failed" || t.status === "skipped").length;
  // 置信度：只在"全部步骤都成功且每个都给了置信度"时才算，
  // 有一步没给就返回 null —— 平均一个"不知道"进去只会得到假的确定感。
  const confs = trace.filter((t) => t.status === "ok" || t.status === "degraded").map((t) => t.confidence);
  const confidence = okCount > 0 && confs.every((c) => typeof c === "number")
    ? Math.round((confs.reduce((a, b) => a + b, 0) / confs.length) * 1000) / 1000
    : null;

  const result = {
    ok: failedCount === 0,
    steps: trace,
    outputs,
    evidence,
    confidence,
    cost_ms: Math.max(0, now() - t0),
    awaiting_user: awaiting,
    error: failedCount === 0 ? null : failEnvelope(
      ERR.TOOL,
      `${failedCount} 个步骤未产出（${trace.filter((t) => t.status === "failed").map((t) => t.id).join(",") || "被跳过"}）`,
      "看 steps 里每步的 error；不要在缺数据的情况下给结论",
    ).error,
  };
  emit({ type: "done", ok: result.ok, cost_ms: result.cost_ms, confidence });
  return result;
}
