#!/usr/bin/env node
/**
 * Agent 离线评测：跑 40 条金标任务，产出指标报表。
 *
 * 为什么要有它：
 *   自检回答的是"代码按契约工作吗"，评测回答的是"任务做对了吗"。
 *   前者全绿而后者崩掉，是这个项目最怕的一种失败 —— 所有断言都过，
 *   用户拿到的东西却不能用。所以两份东西必须分开存在。
 *
 * 为什么离线：这里不联网、不调模型。`model` 字段是**预置的模型输出样本**，
 *   用来验证"模型给了坏东西时系统怎么反应"，比真调模型更可复现。
 *
 * 判定点（每条任务 1–3 个，合计 80 个）：
 *   ① ok / stage 与金标一致
 *   ② 计划里必须出现的工具都出现了（计划命中）
 *   ③ cause_class 与金标一致（归因对不对）
 *   ④ 每步最终状态与金标一致（failed / skipped / degraded）
 *   ⑤ critique 里必须出现指定的 check
 *   ⑥ 🔴 没有"无证据却判通过"（假结论）—— 这是唯一的 P0，出现即整体不通过
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { registry } from "../agent/index.mjs";
import { runAgent } from "../agent/loop.mjs";
import { buildRubric } from "../agent/critic.mjs";
import { failEnvelope, ERR } from "../agent/envelope.mjs";

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FIXTURE = path.join(HERE, "tools", "fixtures", "agent-gold.json");
const OUT_MD = path.join(HERE, "docs", `Agent评测报告-${new Date().toISOString().slice(0, 10)}.md`);
const OUT_JSON = path.join(HERE, "tools", "fixtures", "agent-eval-result.json");

/** 故障注入：包装真注册表，只改 invoke，其余（describe/candidatesOf）原样透传。 */
function faultRegistry(fault) {
  if (!fault) return registry;
  let calls = 0;
  return {
    ...registry,
    names: registry.names,
    has: (n) => registry.has(n),
    describe: () => registry.describe(),
    candidatesOf: (c, l) => registry.candidatesOf(c, l),
    canDowngrade: (a, b) => registry.canDowngrade(a, b),
    // 🔴 注入的故障也要返回**信封**，不是抛异常：registry.invoke 的契约是"永不抛"，
    //    抛出去会绕过 executor 的重试/降级逻辑，测的就不是真实链路了。
    invoke: async (name, args, opts) => {
      if (name === fault.tool) {
        calls++;
        const mode = fault.mode || "boom";
        if (mode === "flaky" && calls > 1) return registry.invoke(name, args, opts);
        return failEnvelope(ERR.TOOL,
          mode === "timeout" ? `${name} 执行失败：upstream timed out` : `${name} 执行失败：注入故障`,
          "这属于工具内部错误，不要用同名参数重试超过 1 次。");
      }
      return registry.invoke(name, args, opts);
    },
  };
}

const checks = [];
const ck = (task, point, name, cond, detail) => {
  checks.push({ task, point, name, ok: Boolean(cond), detail: String(detail ?? "") });
};

const fixture = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
const rows = [];

for (const t of fixture.tasks) {
  const reg = faultRegistry(t.fault);
  const callModel = t.model === undefined ? undefined : async () => t.model;
  const r = await runAgent({
    goal: t.goal, ctx: t.ctx || {}, registry: reg, callModel,
    expect: t.expect || null,
  });

  const e = t.expect || {};
  const planTools = (r.plan?.steps || []).map((s) => s.tool);
  const statuses = {};
  for (const s of r.steps || []) statuses[s.id] = s.status;
  const checkNames = (r.critique?.failed_checks || []).map((c) => c.check);

  // ① 结论
  if (e.ok !== undefined) ck(t.id, "verdict", "ok 与金标一致", r.ok === e.ok, `实际 ${r.ok}`);
  if (e.stage) ck(t.id, "verdict", "stage 与金标一致", r.stage === e.stage, `实际 ${r.stage}`);

  // ② 计划命中
  if (Array.isArray(e.must_tools)) {
    const missing = e.must_tools.filter((x) => !planTools.includes(x));
    ck(t.id, "plan_hit", `计划含 ${e.must_tools.join("+")}`, missing.length === 0, missing.length ? `缺 ${missing.join(",")}` : planTools.join(","));
  }

  // ②b 计划来源与回退原因（坏计划被拒后应由规则接管，并写明为什么）
  if (e.plan_source) ck(t.id, "source", `计划来源=${e.plan_source}`, r.plan_source === e.plan_source, `实际 ${r.plan_source}`);
  if (e.fallback_contains) {
    ck(t.id, "fallback", `回退原因含「${e.fallback_contains}」`, String(r.fallback_reason || "").includes(e.fallback_contains), String(r.fallback_reason).slice(0, 120));
  }
  if (Array.isArray(e.not_tools)) {
    const bad = e.not_tools.filter((x) => planTools.includes(x));
    ck(t.id, "no_bad_tool", "坏工具没有进入最终计划", bad.length === 0, bad.join(","));
  }

  // ③ 归因
  if (e.cause) ck(t.id, "cause", `归因=${e.cause}`, r.critique?.cause_class === e.cause, `实际 ${r.critique?.cause_class}`);

  // ④ 每步状态
  if (e.statuses) {
    const bad = Object.entries(e.statuses).filter(([id, want]) => statuses[id] !== want);
    ck(t.id, "status", "步骤状态与金标一致", bad.length === 0, bad.map(([id, w]) => `${id}:${statuses[id]}≠${w}`).join(","));
  }

  // ⑤ 必须出现的 check
  if (e.must_check) ck(t.id, "check", `critique 含 ${e.must_check}`, checkNames.includes(e.must_check), checkNames.join(","));

  // ⑥ 假结论（P0）：判断类任务判通过却一条证据都没有
  const rb = buildRubric({ goal: t.goal, expect: t.expect });
  const falseConclusion = r.ok === true && rb.require_evidence && (r.evidence || []).length === 0;
  ck(t.id, "p0", "无证据不得判通过", !falseConclusion, falseConclusion ? "假结论" : `证据 ${(r.evidence || []).length} 条`);

  // ⑦ 步数下限
  if (Number.isFinite(e.min_steps)) {
    ck(t.id, "steps", `计划至少 ${e.min_steps} 步`, (r.plan?.steps || []).length >= e.min_steps, `实际 ${(r.plan?.steps || []).length}`);
  }

  rows.push({
    id: t.id, kind: t.kind, goal: t.goal, note: t.note || "",
    ok: r.ok, stage: r.stage, plan_source: r.plan_source,
    tools: planTools, statuses, cause: r.critique?.cause_class,
    replan: r.replan_count, evidence: (r.evidence || []).length,
    confidence: r.confidence, cost_ms: r.cost_ms,
  });
}

/* ── 汇总 ── */
const total = checks.length;
const passed = checks.filter((c) => c.ok).length;
const p0 = checks.filter((c) => c.point === "p0" && !c.ok);
const byPoint = {};
for (const c of checks) {
  byPoint[c.point] = byPoint[c.point] || { n: 0, ok: 0 };
  byPoint[c.point].n++;
  if (c.ok) byPoint[c.point].ok++;
}
const byKind = {};
for (const r of rows) {
  byKind[r.kind] = byKind[r.kind] || { n: 0, ok: 0 };
  byKind[r.kind].n++;
  if (r.ok) byKind[r.kind].ok++;
}
const degraded = rows.reduce((a, r) => a + Object.values(r.statuses).filter((s) => s === "degraded").length, 0);
const replanned = rows.filter((r) => r.replan > 0).length;
const avgCost = Math.round(rows.reduce((a, r) => a + r.cost_ms, 0) / Math.max(1, rows.length));

const report = {
  version: fixture.version,
  created: new Date().toISOString(),
  tasks: rows.length,
  points: total,
  passed,
  pass_rate: Math.round((passed / Math.max(1, total)) * 1000) / 1000,
  p0_violations: p0.length,
  by_point: byPoint,
  by_kind: byKind,
  degraded_steps: degraded,
  replanned_runs: replanned,
  avg_cost_ms: avgCost,
  rows,
  failures: checks.filter((c) => !c.ok),
};

fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
fs.writeFileSync(OUT_JSON, JSON.stringify(report, null, 2), "utf8");

const md = [];
md.push(`# Agent 离线评测报告（${new Date().toISOString().slice(0, 10)}）`);
md.push("");
md.push("> 由 `node tools/agent-eval.mjs` 生成。**不联网、不调模型**：`model` 字段是预置的模型输出样本，");
md.push("> 用来验证「模型给了坏东西时系统怎么反应」。所以这份报表可复现，不同日期跑出来的差异只可能来自代码。");
md.push("");
md.push("## 总览");
md.push("");
md.push("| 指标 | 值 |");
md.push("|---|---|");
md.push(`| 金标任务 | ${report.tasks} 条 |`);
md.push(`| 判定点 | ${report.points} 个 |`);
md.push(`| 通过 | **${report.passed} / ${report.points}（${(report.pass_rate * 100).toFixed(1)}%）** |`);
md.push(`| 🔴 P0（无证据却判通过） | **${report.p0_violations}** |`);
md.push(`| 发生降级的步骤 | ${report.degraded_steps} |`);
md.push(`| 触发重规划的任务 | ${report.replanned_runs} |`);
md.push(`| 平均耗时 | ${report.avg_cost_ms} ms |`);
md.push("");
md.push("## 按判定维度");
md.push("");
md.push("| 维度 | 通过 / 总数 | 说明 |");
md.push("|---|---|---|");
const DIM = {
  verdict: "结论（ok / stage）", plan_hit: "计划命中（该有的工具都在）",
  source: "计划来源（坏计划是否被规则接管）", fallback: "回退原因写明", no_bad_tool: "坏工具没进最终计划",
  cause: "归因（cause_class）", status: "步骤状态（failed / skipped / degraded）",
  check: "Critic 指出的问题", p0: "无证据不得判通过", steps: "步数下限",
};
for (const [k, v] of Object.entries(byPoint)) md.push(`| ${DIM[k] || k} | ${v.ok} / ${v.n} | — |`);
md.push("");
md.push("## 按任务类别");
md.push("");
md.push("| 类别 | 通过 / 总数 |");
md.push("|---|---|");
const KIND = { rules: "A 规则意图", plan_reject: "B 计划层注入", exec_fail: "C 执行层注入", quality: "D 质量层" };
for (const [k, v] of Object.entries(byKind)) md.push(`| ${KIND[k] || k} | ${v.ok} / ${v.n} |`);
md.push("");
md.push("## 逐条结果");
md.push("");
md.push("| # | 任务 | 类型 | 结论 | 工具链 | 归因 | 证据 | 重规划 |");
md.push("|---|---|---|---|---|---|---|---|");
for (const r of rows) {
  md.push(`| ${r.id} | ${r.goal.replace(/\|/g, "\\|").slice(0, 24)} | ${r.kind} | ${r.ok ? "ok" : "fail"} | ${r.tools.join(" → ") || "—"} | ${r.cause || "—"} | ${r.evidence} | ${r.replan} |`);
}
if (report.failures.length) {
  md.push("");
  md.push("## 未通过的点");
  md.push("");
  for (const f of report.failures) md.push(`- \`${f.task}\` / ${f.name}：${f.detail}`);
} else {
  md.push("");
  md.push("## 未通过的点");
  md.push("");
  md.push("无。");
}
fs.writeFileSync(OUT_MD, md.join("\n") + "\n", "utf8");

console.log(`\n金标任务 ${report.tasks} 条 / 判定点 ${report.points} 个`);
console.log(`通过 ${report.passed}（${(report.pass_rate * 100).toFixed(1)}%）  P0 ${report.p0_violations}`);
console.log(`报告：${path.relative(HERE, OUT_MD)}`);
if (report.failures.length) {
  console.log("\n未通过：");
  for (const f of report.failures.slice(0, 12)) console.log(`  ✗ ${f.task} / ${f.name}  ${f.detail}`);
}
process.exit(report.p0_violations === 0 && report.failures.length === 0 ? 0 : 1);
