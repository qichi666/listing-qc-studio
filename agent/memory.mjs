/**
 * 记忆层：三层各管一件事，**绝不混用**。
 *
 *   run     一次运行的快照（计划、每步状态、产出摘要）—— 供断线续跑与复盘
 *   session 同一会话的多轮（用户说过什么、答过什么）—— 供"反问之后接着做"
 *   pref    用户偏好（常用站点/类目/语种）—— 只影响默认值，**不进任何分数**
 *
 * 🔴 历史兼容（零迁移、零回填）：
 *    run 里后加的两个字段（`decisions` 决策轨迹、`llm_calls` 模型调用台账）
 *    在旧记录里根本不存在。读侧一律用 `run.decisions ?? []` / `run.llm_calls ?? []`，
 *    **不回写历史文件** —— 回写就等于"为了迁就新代码去改旧事实"，那是另一种说谎。
 *    同样地，旧记录的 steps 里没有 `why`，读侧用 `step.why ?? ""`。
 *
 * 为什么要把 pref 单独拎出来并写死"不进分数"：
 *   偏好是"用户习惯"，不是"结果好坏"。一旦让它进置信度或评测指标，
 *   同一个结果会因为"这人常用 de 站"而拿到不同分数 —— 指标立刻失去可比性。
 *
 * 为什么不是数据库：这是本地优先项目，一条 JSON 够用；引入 sqlite 会让
 * "双击就能跑"变成"先装依赖"。上限也写死：run 20 条、session 20 轮、pref 50 键，
 * 超了丢最旧的 —— 宁可少记，不要无界增长。
 *
 * 🔴 落盘只在 `createMemory` 里发生；核心逻辑 `createMemoryCore` 不碰 fs，
 *    所以自检可以直接注入一个内存 store，不产生任何文件。
 */

import fs from "node:fs";
import path from "node:path";

export const LIMITS = Object.freeze({ runs: 20, turns: 20, prefs: 50, imageCalls: 100 });

/* ─────────────────────── 纯逻辑核心（可注入） ─────────────────────── */

/**
 * @param {{load:()=>object, save:(state:object)=>void, now?:()=>number}} io
 */
export function createMemoryCore({ load, save, now = Date.now }) {
  const readState = () => {
    const s = load();
    return s && typeof s === "object" ? s : {};
  };
  const writeState = (s) => save(s);

  /** 只留复盘需要的字段：不要把整份 outputs 存下来（可能很大，且含业务数据）。 */
  function recordRun({ runId, goal, planSource, promptVersion, ok, steps, evidence, confidence, costMs, cause, decisions, llmCalls }) {
    if (!runId) throw new Error("recordRun 需要 runId");
    const s = readState();
    const runs = Array.isArray(s.runs) ? s.runs : [];
    const item = {
      run_id: String(runId),
      ts: now(),
      goal: String(goal || "").slice(0, 200),
      plan_source: planSource || "unknown",
      prompt_version: promptVersion || "",
      ok: Boolean(ok),
      cause: cause || "none",
      // 每步只留"是什么、成没成、为什么、多久"，不留产出内容。
      // 🔴 `why` 是决策轨迹的**最小单位**：executor 的 trace 里本来就有（step.why），
      //    这里以前只挑了 5 个字段把它丢了 —— 于是落盘之后完全看不出"为什么这么做"，
      //    复盘只剩"做了什么"。补上，但**限量**（每条截断），与 evidence_count
      //    「只留数量不留内容」是同一种克制。
      steps: (Array.isArray(steps) ? steps : []).map((x) => ({
        id: x.id, tool: x.tool, status: x.status,
        why: String(x.why || "").slice(0, 120),
        degraded_to: x.degraded_to || null, cost_ms: Number(x.cost_ms) || 0,
      })),
      // 🔴 决策轨迹：**限量**（≤10 条 / 每条 ≤120 字）。
      //    为什么要留：一次 Agent 运行往往有好几个"为什么走这条路"的判断，
      //    落盘后能复盘"它在哪儿判断错了"。为什么不留更多：记忆文件是**长期**存的，
      //    无限量写入会让它变成日志，而不是记忆。
      decisions: (Array.isArray(decisions) ? decisions : [])
        .map((d) => String(d || "").trim().slice(0, 120))
        .filter(Boolean)
        .slice(0, 10),
      // 🔴 模型调用台账：上游返的 usage **原样存**，没返就 null。
      //    不许估算 token/成本 —— 估算值一旦落盘就成了"账目"，比没有账目更坏。
      llm_calls: (Array.isArray(llmCalls) ? llmCalls : []).map((c) => ({
        model: c?.model || null,
        usage: c?.usage ?? null,
        durationMs: Number(c?.durationMs) || 0,
      })),
      evidence_count: Array.isArray(evidence) ? evidence.length : 0,
      confidence: typeof confidence === "number" ? confidence : null,
      cost_ms: Number(costMs) || 0,
    };
    const next = [item, ...runs.filter((r) => r.run_id !== item.run_id)].slice(0, LIMITS.runs);
    writeState({ ...s, runs: next });
    return item;
  }

  /**
   * 读侧归一化：旧 run 里根本没有 `decisions` / `llm_calls` / `steps.why`
   * （这三个字段是后加的）。
   *
   * 🔴 归一化只发生在**读的时候**，**不回写文件** ——
   *    回写等于"为了迁就新代码去改旧事实"，那是另一种说谎。
   *    代价是每次读多一层 map（run 最多 20 条 × 步骤十几条），换来的是
   *    "旧记忆文件永远不用动"这条硬约束。
   */
  function normalizeRun(r) {
    if (!r || typeof r !== "object") return r;
    return {
      ...r,
      steps: Array.isArray(r.steps)
        ? r.steps.map((s) => (s && typeof s === "object" ? { ...s, why: typeof s.why === "string" ? s.why : "" } : s))
        : [],
      decisions: Array.isArray(r.decisions) ? r.decisions : [],
      llm_calls: Array.isArray(r.llm_calls) ? r.llm_calls : [],
    };
  }

  function getRun(runId) {
    const runs = readState().runs;
    if (!Array.isArray(runs)) return null;
    const hit = runs.find((r) => r.run_id === runId);
    return hit ? normalizeRun(hit) : null;
  }

  function listRuns(limit = LIMITS.runs) {
    const runs = readState().runs;
    return Array.isArray(runs) ? runs.slice(0, Math.max(1, limit)).map(normalizeRun) : [];
  }

  /**
   * 出图台账：**每次真的调了一次生图上游**就记一条。
   *
   * 🔴 为什么单独一本账，不塞进 run：出图走的是 `/api/chat`，**不产生 run**。
   *    硬塞进 run 只能造出"半条记录"（有成本没计划、有耗时没步骤），
   *    以后按 run 统计就会得到一堆残废行。账目要能对得上，就不能凑。
   *
   * 字段全部是**测量值或 null**，没有估算：
   *   mode       txt2img / img2img（如实标，被拒时是 txt2img）
   *   cost       上游给了就照实给；没给就是 null（**不写 0**）
   *   elapsedMs  本地计时
   *   ratio/size 实际请求的画幅
   *   ok/failed  失败也要记 —— 失败的那次同样烧了额度或至少烧了时间
   */
  function recordImageCall({ mode, cost = null, elapsedMs = 0, ratio = "", size = "", ok = true, error = "" } = {}) {
    const s = readState();
    const prev = Array.isArray(s.image_calls) ? s.image_calls : [];
    const item = {
      ts: now(),
      mode: mode === "img2img" ? "img2img" : "txt2img",
      cost: typeof cost === "number" && Number.isFinite(cost) ? cost : null,
      elapsed_ms: Math.max(0, Math.round(Number(elapsedMs) || 0)),
      ratio: String(ratio || "").slice(0, 12),
      size: String(size || "").slice(0, 20),
      ok: Boolean(ok),
      error: String(error || "").slice(0, 160),
    };
    // 环形缓冲：只留最近 N 条，不做无界增长（与 runs 同一套克制）
    writeState({ ...s, image_calls: [item, ...prev].slice(0, LIMITS.imageCalls) });
    return item;
  }

  function listImageCalls(limit = LIMITS.imageCalls) {
    const arr = readState().image_calls;
    return Array.isArray(arr) ? arr.slice(0, Math.max(1, limit)) : [];
  }

  /** 追加一轮会话。答案也存 —— 否则反问之后再问一遍用户，就是没记住。 */
  function appendTurn(sessionId, turn) {
    if (!sessionId) throw new Error("appendTurn 需要 sessionId");
    const s = readState();
    const sessions = s.sessions && typeof s.sessions === "object" ? s.sessions : {};
    const prev = Array.isArray(sessions[sessionId]) ? sessions[sessionId] : [];
    const item = {
      ts: now(),
      goal: String(turn.goal || "").slice(0, 200),
      answers: turn.answers && typeof turn.answers === "object" ? turn.answers : null,
      run_id: turn.runId || null,
      ok: turn.ok === undefined ? null : Boolean(turn.ok),
    };
    sessions[sessionId] = [...prev, item].slice(-LIMITS.turns);
    writeState({ ...s, sessions });
    return item;
  }

  function getSession(sessionId) {
    const sessions = readState().sessions;
    const t = sessions && typeof sessions === "object" ? sessions[sessionId] : null;
    return Array.isArray(t) ? t : [];
  }

  /** 从会话里取出最近一次答案：多轮反问靠它续上，而不是让用户重说一遍。 */
  function lastAnswers(sessionId) {
    const turns = getSession(sessionId);
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].answers) return turns[i].answers;
    }
    return null;
  }

  function setPref(key, value) {
    const k = String(key || "").slice(0, 40);
    if (!k) throw new Error("setPref 需要 key");
    const s = readState();
    const prefs = s.prefs && typeof s.prefs === "object" ? s.prefs : {};
    const next = { ...prefs, [k]: value };
    const keys = Object.keys(next);
    if (keys.length > LIMITS.prefs) {
      // 丢最旧的：pref 里带 ts，没有 ts 的按插入顺序。
      keys.sort((a, b) => (Number(next[a]?.ts) || 0) - (Number(next[b]?.ts) || 0));
      for (const old of keys.slice(0, keys.length - LIMITS.prefs)) delete next[old];
    }
    writeState({ ...s, prefs: next });
    return next[k];
  }

  function getPrefs() {
    const p = readState().prefs;
    return p && typeof p === "object" ? p : {};
  }

  /**
   * 给评分/评测用的输入：**只有事实，没有偏好**。
   * 这个函数存在的意义是让"偏好不进分数"变成一条可被断言的实现约束，
   * 而不是一句写在文档里的口号。
   */
  function forScoring() {
    const s = readState();
    return {
      runs: Array.isArray(s.runs) ? s.runs.map(normalizeRun) : [],
      sessions: s.sessions && typeof s.sessions === "object" ? s.sessions : {},
      // 注意：这里**故意**不返回 prefs。
    };
  }

  function clear() {
    writeState({});
  }

  return { recordRun, getRun, listRuns, appendTurn, getSession, lastAnswers, setPref, getPrefs, forScoring, clear, recordImageCall, listImageCalls };
}

/* ─────────────────────── 落盘适配器 ─────────────────────── */

/**
 * @param {{dir:string}} p dir 必须由调用方给（服务端给 data/agent，自检给临时目录）。
 *   🔴 不给默认值：默认值会让人在自检里"不小心写到真实数据"。
 */
export function createMemory({ dir, now = Date.now } = {}) {
  if (!dir) throw new Error("createMemory 需要 dir（自检请用临时目录）");
  const file = path.join(dir, "memory.json");

  const load = () => {
    try {
      const raw = fs.readFileSync(file, "utf8");
      const j = JSON.parse(raw);
      return j && typeof j === "object" ? j : {};
    } catch {
      // 读坏/不存在都当空。**不抛** —— 记忆坏了不该让整个 Agent 起不来。
      return {};
    }
  };
  const save = (state) => {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmp, file);   // 原子替换：半个文件比没文件更难查
  };

  return { ...createMemoryCore({ load, save, now }), file };
}
