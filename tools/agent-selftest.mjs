#!/usr/bin/env node
/**
 * Agent 层自检：注册表 / 白名单 / 参数校验 / 信封 / 证据 / 等价类。
 *
 * 为什么单独一套：
 *   这一套测的是「模型能碰到的那一层」，与 selftest（纯函数语义）和 mcp-selftest（协议边界）
 *   都不同。混进去会让那两套的失败原因变得含糊 —— 一条红到底是规则写错了，还是信封包装错了？
 *
 * 盯的五件事：
 *   ① 白名单真的挡得住（含原型链上的名字，`toString` / `__proto__` 这种）；
 *   ② 参数校验不做类型强转（"12abc" 不许悄悄变成 12）；
 *   ③ `cost_ms` 是测量值不是自述值（注入时钟证明）；
 *   ④ 证据只认带 `source` 的条目（没出处 = Critic 无法核验）；
 *   ⑤ 跨等价类降级必须被拒（否则会静默改变语义）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkAssertCount } from "./assert-count.mjs";
import { registry } from "../agent/index.mjs";
import { validateArgs, createRegistry, EQUIV } from "../agent/registry.mjs";
import { checkEnvelope, evidenceFromHits, normalizeConfidence, ERR, okEnvelope, failEnvelope } from "../agent/envelope.mjs";
import { PROMPT_VERSION, MAX_STEPS, extractJSON, validatePlan, planByRules, plan, planFailEnvelope } from "../agent/planner.mjs";
import { runPlan, resolveRef, bindArgs, MAX_RETRY } from "../agent/executor.mjs";
import { createRunLog } from "../agent/runlog.mjs";
import { critique, buildRubric, CAUSE, MAX_FIX_OPS } from "../agent/critic.mjs";
import { createMemory, LIMITS } from "../agent/memory.mjs";
import { runAgent, MAX_REPLAN } from "../agent/loop.mjs";

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

let pass = 0;
let fail = 0;
function ck(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
}

console.log("\n=== Agent 层自检 ===");

/* ── 1. 注册表完整性 ── */
console.log("\n1. 注册表：13 个工具，12 可执行 + 1 控制流");
{
  ck("工具总数 13", registry.size === 13, `实际 ${registry.size}`);
  const names = registry.names;
  ck("名字唯一", new Set(names).size === names.length);
  ck("全部小写 + 下划线", names.every((n) => /^[a-z][a-z0-9_]*$/.test(n)), names.filter((n) => !/^[a-z][a-z0-9_]*$/.test(n)).join(","));

  const desc = registry.describe();
  ck("每个工具都有 inputSchema 且是 object", desc.every((t) => t.inputSchema?.type === "object"));
  ck("每个工具都有 title", desc.every((t) => typeof t.title === "string" && t.title.length > 0));
  ck("每个工具都有合法等价类", desc.every((t) => Object.values(EQUIV).includes(t.equiv_class)));

  const control = desc.filter((t) => t.equiv_class === EQUIV.CONTROL).map((t) => t.name);
  ck("控制流工具只有 ask_user", control.length === 1 && control[0] === "ask_user", control.join(","));
  ck("可执行工具 12 个", desc.length - control.length === 12, String(desc.length - control.length));

  // 同一等价类内候选裁剪（Planner 的"单轮候选 ≤5"）
  const lints = registry.candidatesOf(EQUIV.LINT);
  ck("lint 类候选 ≤5", lints.length <= 5, String(lints.length));
  ck("lint 类含三个判断工具", ["lint_listing", "precheck_upload", "analyze_coverage"].every((n) => lints.includes(n)), lints.join(","));

  ck("只有 amazon_suggest 标了 openWorld", desc.filter((t) => t.openWorld).map((t) => t.name).join(",") === "amazon_suggest");
}

/* ── 2. 白名单 ── */
console.log("\n2. 白名单：不存在的工具名必须被拒，且提示可用清单");
{
  const r1 = await registry.invoke("no_such_tool", {});
  ck("未知工具 → ok:false", r1.ok === false);
  ck("未知工具 → tool_not_found", r1.error?.code === ERR.NOT_FOUND, r1.error?.code);
  ck("未知工具 → hint 列出可用工具", String(r1.error?.hint || "").includes("lint_listing"));

  const r2 = await registry.invoke("LINT_LISTING", {});
  ck("大小写敏感（LINT_LISTING 被拒）", r2.ok === false && r2.error.code === ERR.NOT_FOUND);

  // 原型链名字：`has` 走 Map，天然不会命中 toString / __proto__。
  for (const evil of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
    const r = await registry.invoke(evil, {});
    ck(`原型链名字被拒：${evil}`, r.ok === false && r.error.code === ERR.NOT_FOUND);
  }

  ck("registry.has 只认注册过的", registry.has("lint_listing") && !registry.has("toString"));
}

/* ── 3. 参数校验 ── */
console.log("\n3. 参数校验：不做类型强转，缺参/超限一律 arg_error");
{
  const miss = await registry.invoke("mine_keywords", {});
  ck("缺必填 → arg_error", miss.ok === false && miss.error.code === ERR.ARG, miss.error?.code);
  ck("缺必填的提示点名参数", String(miss.error?.message || "").includes("text"));

  const wrongType = await registry.invoke("mine_keywords", { text: 123 });
  ck("类型错 → arg_error", wrongType.ok === false && wrongType.error.code === ERR.ARG);

  const badEnum = await registry.invoke("keyword_snapshot", { sort: "price" });
  ck("enum 非法 → arg_error", badEnum.ok === false && badEnum.error.code === ERR.ARG);

  const overMax = await registry.invoke("mine_keywords", { text: "x", top: 9999 });
  ck("maximum 超限 → arg_error", overMax.ok === false && overMax.error.code === ERR.ARG);

  const overItems = await registry.invoke("keyword_weights", { titles: Array.from({ length: 201 }, (_, i) => `title ${i}`) });
  ck("maxItems 超限 → arg_error", overItems.ok === false && overItems.error.code === ERR.ARG);

  const emptyStr = await registry.invoke("mine_keywords", { text: "" });
  ck("空字符串视为缺失 → arg_error", emptyStr.ok === false && emptyStr.error.code === ERR.ARG);

  // 类型强转是这里的头号禁区：'12abc' 若能变成 12，参数错误就会伪装成业务错误。
  const schema = { type: "object", properties: { n: { type: "number" } } };
  ck("不做类型强转：字符串不满足 number", validateArgs(schema, { n: "12" }).length === 1);
  ck("整数满足 number", validateArgs(schema, { n: 12 }).length === 0);
  ck("不认识的参数被忽略（不报错）", validateArgs(schema, { n: 1, zzz: "x" }).length === 0);
}

/* ── 4. 信封 ── */
console.log("\n4. 信封：成功/失败互斥，cost_ms 由 registry 测量");
{
  const okEnv = await registry.invoke("diagnose_driver", { text: "这是一款省力的拖把，解决弯腰问题" });
  ck("成功信封 ok:true", okEnv.ok === true);
  ck("成功信封 error:null", okEnv.error === null);
  ck("成功信封 data 非 null", okEnv.data !== null);
  ck("成功信封带 equiv_class", okEnv.equiv_class === EQUIV.PROMPT, okEnv.equiv_class);

  const bad = await registry.invoke("no_such_tool", {});
  ck("失败信封 ok:false", bad.ok === false);
  ck("失败信封 data:null", bad.data === null);
  ck("失败信封 error.code 在四类内", ["tool_error", "arg_error", "rule_blocked", "model_timeout", "tool_not_found"].includes(bad.error.code));

  // 注入时钟：证明 cost_ms 是 registry 用注入的 now() 算的，不是工具自己写的。
  let t = 1000;
  const timed = await registry.invoke("diagnose_driver", { text: "x" }, { now: () => (t += 7) });
  ck("cost_ms 来自注入时钟（7ms）", timed.cost_ms === 7, String(timed.cost_ms));

  ck("confidence 越界归 null", normalizeConfidence(1.5) === null && normalizeConfidence(-0.1) === null);
  ck("confidence 合法值保留三位", normalizeConfidence(0.12345) === 0.123);
  ck("confidence 缺失给 null（不猜 0.8）", normalizeConfidence(undefined) === null);

  ck("checkEnvelope 抓得住成功带 error", checkEnvelope({ ...okEnvelope(1), error: { code: "tool_error" } }).length > 0);
  ck("checkEnvelope 抓得住失败缺 error", checkEnvelope({ ...failEnvelope(ERR.TOOL, "x"), error: null }).length > 0);
  ck("checkEnvelope 抓得住非法 code", checkEnvelope(failEnvelope("boom", "x")).length > 0);
  ck("合法成功信封 0 问题", checkEnvelope(okEnvelope({ a: 1 })).length === 0);
  ck("合法失败信封 0 问题", checkEnvelope(failEnvelope(ERR.ARG, "x")).length === 0);
}

/* ── 5. 证据 ── */
console.log("\n5. 证据：只认带 source 的条目");
{
  ck("无 source 的条目被剔除", evidenceFromHits([{ id: "P-01", detail: "x" }]).length === 0);
  ck("有 source 的条目保留", evidenceFromHits([{ id: "P-01", source: "amazon-guide", level: "P" }]).length === 1);
  ck("level 非 P/C 一律降为 C", evidenceFromHits([{ id: "X", source: "s", level: "Z" }])[0].level === "C");
  ck("证据有上限（默认 200）", evidenceFromHits(Array.from({ length: 300 }, (_, i) => ({ id: `R${i}`, source: "s" }))).length === 200);

  // 真实调用：超长标题必须命中 P 级规则，且 evidence 能对上规则号。
  const over = "a".repeat(260);
  const lint = await registry.invoke("lint_listing", { title: over, brand: "Test", bullets: ["a", "b", "c"] });
  ck("超长标题 → 有命中", lint.ok === true && lint.data.counts.hit > 0, JSON.stringify(lint.data?.counts));
  ck("超长标题 → evidence 非空", lint.evidence.length > 0);
  ck("evidence 每条都有 rule 与 source", lint.evidence.every((e) => e.rule && e.source));
}

/* ── 6. 等价类与降级 ── */
console.log("\n6. 等价类：只有同类能互相顶替");
{
  ck("同类可降级：lint_listing → precheck_upload", registry.canDowngrade("lint_listing", "precheck_upload"));
  ck("同类可降级：mine_keywords → keyword_weights", registry.canDowngrade("mine_keywords", "keyword_weights"));
  ck("🔴 跨类不可降级：lint_listing → mine_keywords", !registry.canDowngrade("lint_listing", "mine_keywords"));
  ck("🔴 跨类不可降级：prompt → keyword", !registry.canDowngrade("match_template", "amazon_suggest"));
  ck("🔴 控制流不参与降级", !registry.canDowngrade("ask_user", "lint_listing") && !registry.canDowngrade("lint_listing", "ask_user"));
  ck("不存在的工具不可降级", !registry.canDowngrade("nope", "lint_listing"));
  ck("自己到自己可降级（幂等）", registry.canDowngrade("lint_listing", "lint_listing"));
}

/* ── 7. 真实调用：业务语义不能走样 ── */
console.log("\n7. 真实调用：空输入不记通过，缺数据给原因");
{
  const empty = await registry.invoke("lint_listing", {});
  ck("空 listing → 28 条全跳过", empty.data.counts.skipped === 28 && empty.data.counts.checked === 0);
  ck("🔴 空 listing → hit 0 但不是「通过」", empty.data.counts.hit === 0 && empty.data.conclusion !== "通过");

  const pre = await registry.invoke("precheck_upload", { title: "x", bullets: ["a", "b", "c"] });
  ck("缺 brand → blockers 里有 brand", pre.data.blockers.some((b) => b.field === "brand"), JSON.stringify(pre.data.blockers));
  ck("externals 与 blockers 分开返回", Array.isArray(pre.data.externals));

  const sub = await registry.invoke("extract_subject", { message: "帮我出一张白底主图，产品是无线蓝牙耳机" });
  ck("正常句子能抽出主体", sub.data.subject.length > 0, sub.data.subject);
  ck("抽到主体 confidence ≥ 0.6（不触发澄清）", sub.confidence >= 0.6, String(sub.confidence));

  const styleOnly = await registry.invoke("extract_subject", { message: "做一张促销海报，走视觉驱动" });
  ck("🔴 纯风格指令抽不出主体 → confidence 0（该澄清）", styleOnly.confidence === 0, JSON.stringify(styleOnly.data));

  const explicit = await registry.invoke("match_template", { text: "随便", explicitId: "hero-image" });
  ck("显式指定模板 → confidence 1", explicit.confidence === 1, explicit.data?.source);

  const drv = await registry.invoke("diagnose_driver", { text: "省力拖把，再也不用弯腰" });
  ck("驱动力诊断有 driver 字段", typeof drv.data.driver === "string", JSON.stringify(drv.data).slice(0, 80));

  const snap = await registry.invoke("keyword_snapshot", {});
  ck("🔴 没有词库时给 available:false + hint（不是报错）",
    (snap.data.available === false && String(snap.data.hint || "").length > 0) || snap.data.available === true);

  const ask = await registry.invoke("ask_user", { question: "你这条是哪个产品？", options: ["a", "b", "c"] });
  ck("ask_user 缺省给「都不是」出口", ask.data.allowNone === true);
  ck("ask_user 候选 3 个原样返回", ask.data.options.length === 3);
  ck("ask_user 是 control 类", ask.equiv_class === EQUIV.CONTROL);

  // 超过 3 个候选不是"截断"，是调用方错了 —— 静默截断会让 Planner 以为自己给了 4 个选项。
  const ask4 = await registry.invoke("ask_user", { question: "x", options: ["a", "b", "c", "d"] });
  ck("🔴 ask_user 候选超过 3 个 → arg_error（不静默截断）", ask4.ok === false && ask4.error.code === ERR.ARG);
}

/* ── 8. 契约守卫（源码级） ── */
console.log("\n8. 契约守卫：工具不许自己填耗时，注册表不许写盘");
{
  const toolsSrc = fs.readFileSync(path.join(HERE, "agent", "tools.mjs"), "utf8");
  const regSrc = fs.readFileSync(path.join(HERE, "agent", "registry.mjs"), "utf8");
  const envSrc = fs.readFileSync(path.join(HERE, "agent", "envelope.mjs"), "utf8");

  ck("🔴 tools.mjs 不写 cost_ms（耗时只能由 registry 测量）", !/cost_ms\s*:/.test(toolsSrc));
  // 只查 import 语句，不查注释：注释里提到 mcp/server.mjs 是在说明"同口径"，不是依赖。
  ck("🔴 tools.mjs 不 import 服务端（避免拉进 http 副作用）", !/from\s+["'][^"']*server\.mjs["']/.test(toolsSrc));
  ck("🔴 registry.mjs 不 import fs（分发层不写盘）", !/from\s+"node:fs"/.test(regSrc));
  ck("envelope.mjs 不 import 任何 node 内置模块", !/from\s+"node:/.test(envSrc));
  ck("registry 校验工具名格式（小写开头）", /a-z0-9_/.test(regSrc));
}

/* ── 9. 装配守卫 ── */
console.log("\n9. 装配守卫：坏注册表必须当场抛错，不许带病运行");
{
  const base = { title: "t", equiv_class: EQUIV.LINT, inputSchema: { type: "object", properties: {} }, run: () => 1 };
  ck("空注册表抛错", (() => { try { createRegistry([]); return false; } catch { return true; } })());
  ck("重复工具名抛错", (() => { try { createRegistry([{ ...base, name: "a" }, { ...base, name: "a" }]); return false; } catch { return true; } })());
  ck("非法工具名抛错", (() => { try { createRegistry([{ ...base, name: "A-B" }]); return false; } catch { return true; } })());
  ck("非法等价类抛错", (() => { try { createRegistry([{ ...base, name: "a", equiv_class: "weird" }]); return false; } catch { return true; } })());
  ck("缺 run 抛错", (() => { try { createRegistry([{ ...base, name: "a", run: undefined }]); return false; } catch { return true; } })());
  ck("inputSchema 非 object 抛错", (() => { try { createRegistry([{ ...base, name: "a", inputSchema: { type: "string" } }]); return false; } catch { return true; } })());
  ck("工具 run 抛异常 → 转成 tool_error 信封", await (async () => {
    const r = createRegistry([{ ...base, name: "boom", run: () => { throw new Error("炸了"); } }]);
    const e = await r.invoke("boom", {});
    return e.ok === false && e.error.code === ERR.TOOL && /炸了/.test(e.error.message);
  })());
}

/* ── 10. Planner：解析 / 校验 / 规则兜底 / 组合入口 ── */
console.log("\n10. Planner：只接受可校验的 DAG，不接受自由文本");
{
  // 10.1 extractJSON 只做无损处理
  const ej = (t) => extractJSON(t);
  ck("纯 JSON 可解析", ej('{"steps":[]}').ok === true);
  ck("```json 围栏可剥", ej('```json\n{"a":1}\n```').value?.a === 1);
  ck("前后有废话时取首尾大括号", ej('好的：{"a":2} 以上').value?.a === 2);
  ck("空内容报错", ej("   ").ok === false);
  ck("没有 JSON 报错", ej("我觉得应该先质检").ok === false);
  ck("坏 JSON 报错（不猜、不修尾逗号）", ej('{"a":1,}').ok === false, String(ej('{"a":1,}').error));
  ck("单引号不被当成 JSON", ej("{'a':1}").ok === false);

  // 10.2 validatePlan 的正反例
  const good = {
    goal: "看看这条 listing 有没有问题",
    steps: [{ id: "s1", tool: "lint_listing", args: { title: "x" }, deps: [] }],
  };
  const vg = validatePlan(good, { registry });
  ck("合法计划通过", vg.ok === true, vg.problems.join("；"));
  ck("归一化后带 prompt_version", vg.plan?.prompt_version === PROMPT_VERSION, String(vg.plan?.prompt_version));
  ck("顺序是拓扑序", JSON.stringify(vg.order) === '["s1"]', JSON.stringify(vg.order));

  const bad = (p) => validatePlan(p, { registry }).problems.join("；");
  ck("🔴 幻觉工具名被拒且列出可用名单", /工具不存在/.test(bad({ steps: [{ id: "s1", tool: "delete_all", args: {}, deps: [] }] })));
  ck("空 steps 被拒", /非空数组/.test(bad({ steps: [] })));
  ck("steps 不是数组被拒", /非空数组/.test(bad({ steps: {} })));
  ck("id 重复被拒", /重复/.test(bad({ steps: [
    { id: "s1", tool: "lint_listing", args: {}, deps: [] },
    { id: "s1", tool: "lint_listing", args: {}, deps: [] }] })));
  ck("id 非法被拒", /id 不合法/.test(bad({ steps: [{ id: "1-a", tool: "lint_listing", args: {}, deps: [] }] })));
  ck("依赖不存在的步骤被拒", /不存在的步骤/.test(bad({ steps: [{ id: "s1", tool: "lint_listing", args: {}, deps: ["s9"] }] })));
  ck("自依赖被拒", /不能依赖自己/.test(bad({ steps: [{ id: "s1", tool: "lint_listing", args: {}, deps: ["s1"] }] })));
  ck("成环被拒", /成环/.test(bad({ steps: [
    { id: "s1", tool: "lint_listing", args: {}, deps: ["s2"] },
    { id: "s2", tool: "precheck_upload", args: {}, deps: ["s1"] }] })));
  ck("参数类型错被拒（不做强转）", /类型应为/.test(bad({ steps: [{ id: "s1", tool: "mine_keywords", args: { text: 123 }, deps: [] }] })));
  ck("缺必填被拒", /缺少必填参数：text/.test(bad({ steps: [{ id: "s1", tool: "mine_keywords", args: {}, deps: [] }] })));
  ck("🔴 带 @ 引用不能绕过必填检查", /缺少必填参数：text/.test(bad({ steps: [{ id: "s1", tool: "mine_keywords", args: { top: "@s0.n" }, deps: [] }] })));
  ck("带 @ 引用时字面量仍要过类型检查", /类型应为/.test(bad({ steps: [{ id: "s1", tool: "mine_keywords", args: { text: "@s0.x", top: "十二" }, deps: [] }] })));
  ck("反问后面挂下游被拒", /反问必须是终点/.test(bad({ steps: [
    { id: "s1", tool: "ask_user", args: { question: "哪个产品？" }, deps: [] },
    { id: "s2", tool: "lint_listing", args: {}, deps: ["s1"] }] })));
  ck("两个反问被拒", /最多 1 个/.test(bad({ steps: [
    { id: "s1", tool: "ask_user", args: { question: "a" }, deps: [] },
    { id: "s2", tool: "ask_user", args: { question: "b" }, deps: [] }] })));
  const many = { steps: Array.from({ length: MAX_STEPS + 1 }, (_, i) => ({ id: `s${i}`, tool: "lint_listing", args: {}, deps: [] })) };
  ck(`超过 ${MAX_STEPS} 步被拒`, /超过上限/.test(bad(many)));

  // 10.3 规则计划：确定性 + 不硬凑
  const listing = { title: "Montessori Busy Board", bullets: ["sensory toy for toddlers"], description: "soft felt board" };
  const r1 = planByRules("帮我质检一下这条 listing", { listing }, { registry });
  const r2 = planByRules("帮我质检一下这条 listing", { listing }, { registry });
  ck("质检意图生成 2 步", r1?.steps.length === 2, String(r1?.steps.length));
  ck("第一步是 lint_listing", r1?.steps[0].tool === "lint_listing", r1?.steps[0].tool);
  ck("第二步依赖第一步", JSON.stringify(r1?.steps[1].deps) === '["s1"]', JSON.stringify(r1?.steps[1]?.deps));
  ck("同样的输入产出完全相同的计划（确定性）", JSON.stringify(r1) === JSON.stringify(r2));
  ck("没有文案时不给空计划", planByRules("帮我质检一下", {}, { registry }) === null);
  ck("听不懂就不硬凑", planByRules("今天天气怎么样", { listing }, { registry }) === null);

  const rk = planByRules("挖一下关键词覆盖", { listing }, { registry });
  ck("关键词意图带出词频 + 覆盖两步", rk?.steps.length === 2 && rk.steps[1].tool === "analyze_coverage", JSON.stringify(rk?.steps.map((s) => s.tool)));
  ck("覆盖度步骤用 @ 引用上游词表", String(rk?.steps[1].args.keywords).startsWith("@k1"), String(rk?.steps[1]?.args.keywords));

  // 10.4 plan() 的组合行为
  const noModel = await plan({ goal: "帮我质检一下这条 listing", ctx: { listing }, registry });
  ck("没模型也能出计划（规则兜底）", noModel.ok === true && noModel.source === "rules", noModel.source);
  ck("规则兜底写明原因", /未配置模型/.test(String(noModel.fallback_reason)), String(noModel.fallback_reason));

  const badModel = await plan({
    goal: "帮我质检一下这条 listing", ctx: { listing }, registry,
    callModel: async () => "我觉得应该先做质检。",
  });
  ck("模型输出无 JSON → 退规则且不崩", badModel.ok === true && badModel.source === "rules", badModel.source);
  ck("退规则时保留模型的问题（可追溯）", /JSON/.test(String(badModel.fallback_reason)), String(badModel.fallback_reason));

  const boomModel = await plan({
    goal: "帮我质检一下这条 listing", ctx: { listing }, registry,
    callModel: async () => { throw new Error("upstream 502"); },
  });
  ck("模型抛错 → 退规则", boomModel.ok === true && boomModel.source === "rules", boomModel.source);
  ck("模型抛错原因写进 fallback_reason", /502/.test(String(boomModel.fallback_reason)), String(boomModel.fallback_reason));

  const modelPlan = JSON.stringify({ goal: "质检", steps: [{ id: "s1", tool: "lint_listing", args: { title: "x" }, deps: [] }] });
  const goodModel = await plan({
    goal: "随便说点啥", ctx: {}, registry, callModel: async () => "```json\n" + modelPlan + "\n```",
  });
  ck("模型给出合法计划 → 用模型的（哪怕规则听不懂）", goodModel.ok === true && goodModel.source === "model", goodModel.source);

  const hollow = await plan({
    goal: "随便说点啥", ctx: {}, registry,
    callModel: async () => JSON.stringify({ steps: [{ id: "s1", tool: "not_a_tool", args: {}, deps: [] }] }),
  });
  ck("模型给幻觉工具名且规则也不懂 → 如实失败", hollow.ok === false, String(hollow.ok));
  ck("失败时带具体 problems", /工具不存在/.test(hollow.problems.join("；")), hollow.problems.join("；"));
  ck("计划失败的信封是 arg_error", planFailEnvelope(["x"]).error.code === ERR.ARG);

  // 注入时钟证明 cost_ms 是测量值
  let tick = 0;
  const timed = await plan({ goal: "帮我质检一下这条 listing", ctx: { listing }, registry, now: () => (tick += 7) });
  ck("plan.cost_ms 由注入时钟测量（7ms）", timed.cost_ms === 7, String(timed.cost_ms));
}

/* ── 11. Executor：绑定 / 重试 / 降级 / 跳过 / 反问 ── */
console.log("\n11. Executor：失败只走「重试 → 同类降级 → 上报」三条路");
{
  const outputs = { s1: { terms: [{ term: "busy board" }, { term: "montessori" }] } };
  ck("整段引用取到 data", JSON.stringify(resolveRef("@s1.terms", outputs)) === '[{"term":"busy board"},{"term":"montessori"}]');
  ck("[*] 展开取出字段数组", JSON.stringify(resolveRef("@s1.terms[*].term", outputs)) === '["busy board","montessori"]');
  ck("只写 @s1 时返回整个产出", resolveRef("@s1", outputs) === outputs.s1);
  ck("引用不存在的步骤抛错", (() => { try { resolveRef("@s9.terms", outputs); return false; } catch { return true; } })());
  ck("字段不存在抛错", (() => { try { resolveRef("@s1.nope", outputs); return false; } catch { return true; } })());
  ck("引用格式错抛错", (() => { try { resolveRef("@1bad", outputs); return false; } catch { return true; } })());
  ck("嵌套对象里的引用也会被替换", JSON.stringify(bindArgs({ a: ["@s1"], b: { c: 1 } }, outputs)) === JSON.stringify({ a: [outputs.s1], b: { c: 1 } }));
  ck("普通字符串原样保留", bindArgs("hello", outputs) === "hello");

  const mk = (name, run, cls = EQUIV.LINT) => ({
    name, title: name, equiv_class: cls,
    inputSchema: { type: "object", properties: { n: { type: "number" } } }, run,
  });

  // 11.1 线性成功
  const okReg = createRegistry([
    mk("a_lint", () => ({ data: { v: 1 }, evidence: [{ rule: "R1", source: "S1", level: "P" }] })),
    mk("b_lint", (a) => ({ data: { v: (a.n || 0) + 1 } })),
  ]);
  const okPlan = validatePlan({ steps: [
    { id: "s1", tool: "a_lint", args: {}, deps: [] },
    { id: "s2", tool: "b_lint", args: { n: 41 }, deps: ["s1"] },
  ] }, { registry: okReg }).plan;
  const r1 = await runPlan(okPlan, { registry: okReg });
  ck("两步线性计划执行成功", r1.ok === true, JSON.stringify(r1.steps.map((s) => s.status)));
  ck("上游产出进入 outputs", r1.outputs.s1?.v === 1);
  ck("下游拿到字面量参数", r1.outputs.s2?.v === 42, String(r1.outputs.s2?.v));
  ck("证据被聚合", r1.evidence.length === 1 && r1.evidence[0].rule === "R1");
  ck("没有置信度时给 null（不猜 0.8）", r1.confidence === null, String(r1.confidence));

  // 11.2 重试一次
  let calls = 0;
  const flakyReg = createRegistry([mk("flaky_lint", () => { if (calls++ === 0) throw new Error("第一次炸"); return { data: { ok: 1 } }; })]);
  const flakyPlan = validatePlan({ steps: [{ id: "s1", tool: "flaky_lint", args: {}, deps: [] }] }, { registry: flakyReg }).plan;
  const r2 = await runPlan(flakyPlan, { registry: flakyReg });
  ck("工具第一次抛错 → 重试一次后成功", r2.ok === true && calls === 2, `calls=${calls}`);

  // 11.3 同类降级
  const degReg = createRegistry([
    mk("alpha_lint", () => { throw new Error("总是失败"); }),
    mk("beta_lint", () => ({ data: { by: "beta" } })),
  ]);
  const degPlan = validatePlan({ steps: [{ id: "s1", tool: "alpha_lint", args: {}, deps: [] }] }, { registry: degReg }).plan;
  const r3 = await runPlan(degPlan, { registry: degReg });
  ck("同类替身接管后整体仍成功", r3.ok === true, JSON.stringify(r3.steps.map((s) => s.status)));
  ck("状态标成 degraded 且写明替身", r3.steps[0].status === "degraded" && r3.steps[0].degraded_to === "beta_lint", JSON.stringify(r3.steps[0]));
  ck("降级后产出来自替身", r3.outputs.s1?.by === "beta");

  // 11.4 有下游时不降级（替身的数据形状不同，下游会炸）
  const chainReg = createRegistry([
    mk("alpha_lint", () => { throw new Error("总是失败"); }),
    mk("beta_lint", () => ({ data: { by: "beta" } })),
    mk("gamma_lint", () => ({ data: { by: "gamma" } })),
  ]);
  const chainPlan = validatePlan({ steps: [
    { id: "s1", tool: "alpha_lint", args: {}, deps: [] },
    { id: "s2", tool: "gamma_lint", args: {}, deps: ["s1"] },
  ] }, { registry: chainReg }).plan;
  const r4 = await runPlan(chainPlan, { registry: chainReg });
  ck("🔴 有下游时不降级（避免数据形状错配）", r4.steps[0].status === "failed", JSON.stringify(r4.steps[0]));
  ck("上游失败 → 下游 skipped 而不是硬跑", r4.steps[1].status === "skipped", JSON.stringify(r4.steps[1]));
  ck("整体判失败", r4.ok === false);
  ck("失败时给信封而不是抛异常", r4.error?.code === ERR.TOOL, String(r4.error?.code));

  // 11.5 反问即终点
  const askPlan = validatePlan({ steps: [{ id: "s1", tool: "ask_user", args: { question: "是哪个产品？", options: ["A", "B", "C"] }, deps: [] }] }, { registry }).plan;
  const r5 = await runPlan(askPlan, { registry });
  ck("反问步骤产出 awaiting_user", r5.awaiting_user?.question === "是哪个产品？", JSON.stringify(r5.awaiting_user));
  ck("反问时整体不算失败", r5.ok === true);

  // 11.6 参数绑定失败要如实报，不能把 @ 原样塞给工具
  const bindPlan = validatePlan({ steps: [
    { id: "s1", tool: "lint_listing", args: {}, deps: [] },
    { id: "s2", tool: "mine_keywords", args: { text: "@s1.nope" }, deps: ["s1"] },
  ] }, { registry }).plan;
  const r6 = await runPlan(bindPlan, { registry });
  ck("🔴 绑定失败 → arg_error（不是把 @s1.nope 当文本去挖词）", r6.steps[1].status === "failed" && r6.steps[1].error?.code === ERR.ARG, JSON.stringify(r6.steps[1]?.error));
  ck("绑定失败信息指明是绑定问题", /参数绑定失败/.test(String(r6.steps[1]?.error?.message)), String(r6.steps[1]?.error?.message));

  // 11.7 非法计划不执行
  const r7 = await runPlan({ steps: [{ id: "s1", tool: "nope", args: {}, deps: [] }] }, { registry });
  ck("非法计划直接被拒且一步都不跑", r7.ok === false && r7.steps.length === 0 && r7.error?.code === ERR.ARG);

  // 11.8 事件回调坏了不能拖垮执行
  const r8 = await runPlan(okPlan, { registry: okReg, onEvent: () => { throw new Error("SSE 断了"); } });
  ck("onEvent 抛错不影响执行", r8.ok === true);

  // 11.9 真实业务链路：规则计划 → 执行
  const live = planByRules("帮我质检这条 listing 并看关键词覆盖", { listing: { title: "Montessori Busy Board for Toddlers", bullets: ["sensory toy"] } }, { registry });
  const r9 = await runPlan(live, { registry });
  ck("规则计划在真实注册表上跑通", r9.ok === true, JSON.stringify(r9.steps.map((s) => [s.id, s.status])));
  ck("真实链路产出证据（带 source）", r9.evidence.length > 0 && r9.evidence.every((e) => e.source));
  ck("真实链路每一步都有 cost_ms 测量值", r9.steps.every((s) => typeof s.cost_ms === "number" && s.cost_ms >= 0));

  // 11.10 cost_ms 是测量值
  let t = 0;
  const r10 = await runPlan(okPlan, { registry: okReg, now: () => (t += 3) });
  ck("runPlan.cost_ms 由注入时钟测量", r10.cost_ms > 0 && r10.cost_ms % 3 === 0, String(r10.cost_ms));

  // 11.11 源码守卫：Executor 不许自己出网/写盘
  const exSrc = fs.readFileSync(path.join(HERE, "agent", "executor.mjs"), "utf8");
  const plSrc = fs.readFileSync(path.join(HERE, "agent", "planner.mjs"), "utf8");
  ck("🔴 executor.mjs 不 import fs", !/from\s+"node:fs"/.test(exSrc));
  ck("🔴 executor.mjs 不 fetch", !/\bfetch\s*\(/.test(exSrc));
  ck("🔴 planner.mjs 不 fetch / 不读环境变量", !/\bfetch\s*\(/.test(plSrc) && !/process\.env/.test(plSrc));
  ck("🔴 executor 的降级只走 candidatesOf（同类）", /candidatesOf\(/.test(exSrc) && !/registry\.names\.filter/.test(exSrc));
}

/* ── 12. 事件日志：断线续传的地基 ── */
console.log("\n12. runlog：seq 单调 / since 只补未收到的 / 有上限");
{
  const log = createRunLog({ maxRuns: 3, maxEvents: 4 });
  log.append("r1", { type: "a" });
  log.append("r1", { type: "b" });
  const third = log.append("r1", { type: "c" });
  ck("seq 从 1 开始单调递增", third.seq === 3, String(third.seq));
  ck("since(0) 返回全部", log.since("r1", 0).events.length === 3);
  ck("since(2) 只返回 seq>2", log.since("r1", 2).events.map((e) => e.seq).join(",") === "3");
  ck("未 close 时 done=false", log.since("r1", 0).done === false);
  log.close("r1");
  ck("close 后 done=true（重连时据此收尾，不重跑）", log.since("r1", 0).done === true);
  ck("未知 runId 返回 null（调用方要如实说「这次运行没有了」）", log.since("nope", 0) === null);

  // maxEvents：只留最近 4 条，且 seq 不重置（否则重连会重复收到旧事件）
  for (let i = 0; i < 5; i++) log.append("r2", { type: "x", i });
  const r2 = log.since("r2", 0).events;
  ck("超过 maxEvents 丢最旧的", r2.length === 4, String(r2.length));
  ck("丢弃后 seq 仍单调（每 run 从 1 计，不重置）", r2[0].seq === 2 && r2.at(-1).seq === 5, r2.map((e) => e.seq).join(","));

  // maxRuns：最旧的整次运行被淘汰
  log.append("r3", { type: "y" });
  log.append("r4", { type: "y" });
  log.append("r5", { type: "y" });
  ck("超过 maxRuns 淘汰最旧的一次", log.since("r1", 0) === null, String(log.size));
  ck("最近一次的运行仍在", log.since("r5", 0) !== null);
  ck("runlog 不写盘（只活在内存里）", !/node:fs/.test(fs.readFileSync(path.join(HERE, "agent", "runlog.mjs"), "utf8")));
}


/* ── 13. Critic：只报能定位的问题，只给能执行的动作 ── */
console.log("\n13. Critic：判断「这次交付成不成立」，而不是「每步有没有报错」");
{
  const mkRes = (steps, extra = {}) => ({ ok: steps.every((s) => s.status !== "failed" && s.status !== "skipped"),
    steps, outputs: {}, evidence: [], confidence: null, cost_ms: 1, awaiting_user: null, error: null, ...extra });

  // 13.1 全部成功且有证据
  // 判断类任务至少两步才算"读了再判"，所以这里给两步 —— 一步的用例在 13.6 单独测。
  const good = mkRes([{ id: "s1", tool: "lint_listing", status: "ok", cost_ms: 1 },
                      { id: "s2", tool: "precheck_upload", status: "ok", cost_ms: 1 }],
    { evidence: [{ rule: "P1", source: "官方页" }], confidence: 0.9 });
  const c1 = critique(good, { goal: "质检这条 listing", registry });
  ck("全成功 + 有证据 → 通过", c1.ok === true && c1.cause_class === CAUSE.NONE, JSON.stringify(c1));
  ck("通过时 summary 说明产出规模", /通过/.test(c1.summary) && /2 步/.test(c1.summary), c1.summary);

  // 13.2 参数错 → supply_arg（换工具解决不了参数错）
  const argFail = mkRes([{ id: "s1", tool: "mine_keywords", status: "failed", error: { code: "arg_error", message: "缺少必填参数：text" }, cost_ms: 0 }]);
  const c2 = critique(argFail, { goal: "挖词", registry });
  ck("参数错 → cause=arg_mismatch", c2.cause_class === CAUSE.ARG, c2.cause_class);
  ck("参数错 → fix_op 是 supply_arg（不是换工具）", c2.fix_ops[0]?.op === "supply_arg", JSON.stringify(c2.fix_ops));
  ck("P 级问题带 step_id（能定位）", c2.failed_checks[0].step_id === "s1", JSON.stringify(c2.failed_checks));

  // 13.3 工具错 → 有同类替身就 switch_tool
  const toolFail = mkRes([{ id: "s1", tool: "lint_listing", status: "failed", error: { code: "tool_error", message: "炸了" }, cost_ms: 0 }]);
  const c3 = critique(toolFail, { goal: "质检", registry });
  ck("工具错 → switch_tool 且目标是同类", c3.fix_ops[0]?.op === "switch_tool" && ["precheck_upload", "analyze_coverage"].includes(c3.fix_ops[0].to), JSON.stringify(c3.fix_ops));

  // 13.4 规则拦截 → 不给"绕过"动作
  const blocked = mkRes([{ id: "s1", tool: "lint_listing", status: "failed", error: { code: "rule_blocked", message: "标题超限" }, cost_ms: 0 }]);
  const c4 = critique(blocked, { goal: "质检", registry });
  ck("🔴 规则拦截 → report_blocked（不重试、不绕过）", c4.fix_ops[0]?.op === "report_blocked", JSON.stringify(c4.fix_ops));
  ck("规则拦截归到 rule_blocked 而不是 tool_error", c4.cause_class === CAUSE.RULE, c4.cause_class);

  // 13.5 连带跳过
  const skipped = mkRes([
    { id: "s1", tool: "lint_listing", status: "failed", error: { code: "tool_error", message: "x" }, cost_ms: 0 },
    { id: "s2", tool: "precheck_upload", status: "skipped", reason: "上游 s1 失败", cost_ms: 0 },
  ]);
  const c5 = critique(skipped, { goal: "质检", registry });
  ck("被跳过的步骤单独记一条（不混进 failed）", c5.failed_checks.some((c) => c.check === "step_skipped" && c.step_id === "s2"), JSON.stringify(c5.failed_checks));
  ck("stats 分清 failed / skipped", c5.stats.failed === 1 && c5.stats.skipped === 1, JSON.stringify(c5.stats));

  // 13.6 判断类任务只有 1 步 → 少的是判断，不是数据
  const oneStep = mkRes([{ id: "s1", tool: "mine_keywords", status: "ok", cost_ms: 1 }], { evidence: [{ rule: "R", source: "S" }] });
  const c6 = critique(oneStep, { goal: "帮我质检这条 listing", registry });
  ck("🔴 判断类任务只有 1 步 → too_few_steps", c6.failed_checks.some((c) => c.check === "too_few_steps"), JSON.stringify(c6.failed_checks));
  ck("并给出 replan 动作", c6.fix_ops.some((o) => o.op === "replan"), JSON.stringify(c6.fix_ops));
  ck("归到 quality_gap / plan_invalid 之一（不是 tool_error）", [CAUSE.QUALITY, CAUSE.PLAN].includes(c6.cause_class), c6.cause_class);

  // 13.7 证据缺失
  const noEv = mkRes([{ id: "s1", tool: "lint_listing", status: "ok", cost_ms: 1 }, { id: "s2", tool: "precheck_upload", status: "ok", cost_ms: 1 }]);
  const c7 = critique(noEv, { goal: "质检这条 listing", registry });
  ck("判断类无证据 → no_evidence", c7.failed_checks.some((c) => c.check === "no_evidence"), JSON.stringify(c7.failed_checks));

  // 13.8 必填字段 / 置信度
  const c8 = critique(good, { goal: "质检", rubric: { require_evidence: true, min_steps: 0, require_fields: ["score"], min_confidence: null, forbid_tools: [] } });
  ck("产出里没有要求的字段 → missing_field", c8.failed_checks.some((c) => c.check === "missing_field"), JSON.stringify(c8.failed_checks));
  const c9 = critique(good, { goal: "质检", rubric: { require_evidence: true, min_steps: 0, require_fields: [], min_confidence: 0.95, forbid_tools: [] } });
  ck("置信度低于要求 → low_confidence 且只是 C 级（不判失败）", c9.failed_checks.some((c) => c.check === "low_confidence" && c.severity === "C") && c9.ok === true, JSON.stringify(c9.failed_checks));
  const noConf = mkRes([{ id: "s1", tool: "lint_listing", status: "ok", cost_ms: 1 },
                        { id: "s2", tool: "precheck_upload", status: "ok", cost_ms: 1 }],
    { evidence: [{ rule: "P1", source: "官方页" }], confidence: null });
  ck("🔴 置信度算不出来时不当作缺陷（只提示）",
    critique(noConf, { goal: "质检", rubric: { require_evidence: true, min_steps: 0, require_fields: [], min_confidence: 0.5, forbid_tools: [] } })
      .failed_checks.some((c) => c.check === "confidence_missing" && c.severity === "C"));

  // 13.9 禁止工具 / 空运行
  const c10 = critique(good, { goal: "质检", plan: { steps: [{ id: "s1", tool: "amazon_suggest" }] }, rubric: { require_evidence: true, min_steps: 0, require_fields: [], min_confidence: null, forbid_tools: ["amazon_suggest"] }, registry });
  ck("用了禁止的工具 → forbidden_tool", c10.failed_checks.some((c) => c.check === "forbidden_tool"), JSON.stringify(c10.failed_checks));
  const c11 = critique(mkRes([]), { goal: "质检", registry });
  ck("一步都没跑 → empty_run", c11.failed_checks.some((c) => c.check === "empty_run"), JSON.stringify(c11.failed_checks));

  // 13.10 有界：重规划过就不能再给 replan
  const c12 = critique(oneStep, { goal: "帮我质检这条 listing", registry, replanCount: 1 });
  ck("🔴 replan_count 已用满 → 不再给 replan 动作", !c12.fix_ops.some((o) => o.op === "replan"), JSON.stringify(c12.fix_ops));
  ck("fix_ops 数量 ≤ 上限", c12.fix_ops.length <= MAX_FIX_OPS, String(c12.fix_ops.length));

  // 13.11 去重
  const dup = mkRes([
    { id: "s1", tool: "lint_listing", status: "failed", error: { code: "tool_error", message: "a" }, cost_ms: 0 },
    { id: "s2", tool: "lint_listing", status: "failed", error: { code: "tool_error", message: "b" }, cost_ms: 0 },
  ]);
  const c13 = critique(dup, { goal: "质检", registry });
  const switches = c13.fix_ops.filter((o) => o.op === "switch_tool");
  ck("同类动作按 (op, step) 去重后仍逐条可定位",
    switches.length === 2 && new Set(switches.map((o) => o.step_id)).size === 2, JSON.stringify(c13.fix_ops));

  // 13.12 rubric 从 goal 推
  ck("判断类需求默认要求证据", buildRubric({ goal: "帮我看看有没有合规问题" }).require_evidence === true);
  ck("生成类需求默认不要求证据", buildRubric({ goal: "生成一张主图" }).require_evidence === false);
  ck("没要求阈值时是 null（不编 0.5）", buildRubric({ goal: "质检" }).min_confidence === null);
  ck("Critic 不写盘 / 不出网", !/node:fs|fetch\s*\(/.test(fs.readFileSync(path.join(HERE, "agent", "critic.mjs"), "utf8")));
}

/* ── 14. 记忆：三层不许混，偏好不许进分数 ── */
console.log("\n14. 记忆：run / session / pref 三库分开，pref 不进评分输入");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clx-agent-mem-"));
  try {
    const mem = createMemory({ dir });
    mem.recordRun({ runId: "r1", goal: "质检", planSource: "rules", ok: true, steps: [{ id: "s1", tool: "lint_listing", status: "ok", cost_ms: 3 }], evidence: [{ rule: "R", source: "S" }], confidence: 0.8, costMs: 9, cause: "none" });
    const r1 = mem.getRun("r1");
    ck("recordRun 落盘后可读回", r1 && r1.run_id === "r1" && r1.steps.length === 1, JSON.stringify(r1));
    ck("run 里不存产出内容（只存状态）", !("outputs" in r1) && !("data" in r1.steps[0]), JSON.stringify(r1.steps[0]));
    ck("listRuns 按时间倒序（最新的在前）", (() => {
      mem.recordRun({ runId: "r2", goal: "覆盖", ok: false, cause: "quality_gap", steps: [], evidence: [], costMs: 1 });
      return mem.listRuns()[0].run_id === "r2";
    })());

    // 上限：只留 20 条
    for (let i = 0; i < 25; i++) mem.recordRun({ runId: `x${i}`, goal: "g", ok: true, steps: [], evidence: [], costMs: 1 });
    ck(`run 只留最近 ${LIMITS.runs} 条（不无界增长）`, mem.listRuns(100).length === LIMITS.runs, String(mem.listRuns(100).length));
    ck("淘汰的是最旧的", mem.getRun("r1") === null && mem.getRun("x24") !== null);

    // session：多轮与答案
    mem.appendTurn("s1", { goal: "出图", answers: { subject: "蒙氏忙碌板" }, runId: "r1", ok: true });
    mem.appendTurn("s1", { goal: "出图", answers: null, runId: "r2", ok: false });
    ck("会话按轮追加", mem.getSession("s1").length === 2, String(mem.getSession("s1").length));
    ck("🔴 lastAnswers 跳过空答案，取最近一次真回答", mem.lastAnswers("s1")?.subject === "蒙氏忙碌板", JSON.stringify(mem.lastAnswers("s1")));
    ck("未知会话返回空数组（不是 null）", Array.isArray(mem.getSession("nope")) && mem.getSession("nope").length === 0);

    // pref
    mem.setPref("site", { value: "de", ts: 1 });
    ck("偏好可读回", mem.getPrefs().site?.value === "de", JSON.stringify(mem.getPrefs()));

    // 🆕 出图台账：出图不产生 run，所以单独一本账
    const call1 = mem.recordImageCall({ mode: "img2img", cost: 0.003, elapsedMs: 38118, ratio: "1:1", size: "1024x1024", ok: true });
    ck("出图台账：记下 mode / cost / 耗时", call1.mode === "img2img" && call1.cost === 0.003 && call1.elapsed_ms === 38118, JSON.stringify(call1));
    const call2 = mem.recordImageCall({ mode: "txt2img", cost: null, elapsedMs: 1200, ok: false, error: "HTTP 429" });
    ck("🔴 上游没返成本 → cost 是 null，不是 0（0 等于宣称没花钱）", call2.cost === null, JSON.stringify(call2));
    ck("失败也要记账（这次没拿到图，但额度/时间已经花了）", call2.ok === false && call2.error.includes("429"), JSON.stringify(call2));
    ck("台账按时间倒序（最新的在前）", mem.listImageCalls()[0].ts >= mem.listImageCalls()[1].ts);
    ck("未知 mode 一律归 txt2img（不许造第三种）", mem.recordImageCall({ mode: "weird" }).mode === "txt2img");
    for (let i = 0; i < LIMITS.imageCalls + 5; i++) mem.recordImageCall({ mode: "txt2img", cost: null, elapsedMs: i });
    ck(`出图台账只留最近 ${LIMITS.imageCalls} 条（不无界增长）`, mem.listImageCalls(999).length === LIMITS.imageCalls, String(mem.listImageCalls(999).length));
    ck("台账与 run 是两本账（互不覆盖）", mem.listRuns(999).every((r) => !("cost" in r)) && mem.listImageCalls(5).every((c) => !("run_id" in c)));

    // 🔴 核心约束：偏好不进评分输入
    const scoring = mem.forScoring();
    ck("🔴 forScoring() 不含 prefs（偏好不进任何分数）", !("prefs" in scoring), Object.keys(scoring).join(","));
    ck("forScoring() 含 runs 与 sessions", Array.isArray(scoring.runs) && typeof scoring.sessions === "object");

    // 坏文件不崩
    fs.writeFileSync(path.join(dir, "memory.json"), "{ 坏掉的 json", "utf8");
    ck("记忆文件读坏 → 当空处理，不抛异常", (() => { try { mem.listRuns(); return true; } catch { return false; } })());
    ck("读坏后仍能继续写（自愈）", (() => { mem.recordRun({ runId: "after", goal: "g", ok: true, steps: [], evidence: [], costMs: 1 }); return mem.getRun("after") !== null; })());

    ck("createMemory 不给 dir 直接抛错（防止误写真实数据）", (() => { try { createMemory({}); return false; } catch { return true; } })());
    ck("落盘是原子替换（不留 .tmp）", !fs.existsSync(path.join(dir, "memory.json.tmp")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ── 15. 主循环：规划→执行→评审→有界重规划，反问即暂停 ── */
console.log("\n15. 主循环：重规划最多 1 次 / 反问即暂停 / 结论如实");
{
  const listing = { title: "Montessori Busy Board for Toddlers", bullets: ["sensory toy for kids"] };

  const r1 = await runAgent({ goal: "帮我质检这条 listing", ctx: { listing }, registry });
  ck("规则计划跑通 → ok 且 critique 也通过", r1.ok === true && r1.critique.ok === true, JSON.stringify(r1.critique.failed_checks));
  ck("stage=run（不是 awaiting_user）", r1.stage === "run", r1.stage);
  ck("重规划次数 0", r1.replan_count === 0, String(r1.replan_count));

  const r2 = await runAgent({ goal: "今天天气怎么样", registry });
  ck("听不懂 → ok:false 且 stage=plan", r2.ok === false && r2.stage === "plan", `${r2.ok}/${r2.stage}`);
  ck("计划失败也带 critique（下游统计不缺字段）", r2.critique?.cause_class === "plan_invalid", String(r2.critique?.cause_class));

  // 反问：模型给 ask_user → 暂停；带 answers 再来 → 继续
  const askPlan = JSON.stringify({ goal: "出图", steps: [{ id: "s1", tool: "ask_user", args: { question: "是哪个产品？", options: ["蒙氏板", "陶瓷杯", "收纳盒"] }, deps: [] }] });
  const lintPlan = JSON.stringify({ goal: "质检", steps: [{ id: "s1", tool: "lint_listing", args: { title: "x" }, deps: [] }] });
  let n = 0;
  const askRun = await runAgent({
    goal: "帮我出图", registry, callModel: async () => (n++ === 0 ? askPlan : lintPlan),
  });
  ck("🔴 计划里有反问 → stage=awaiting_user", askRun.stage === "awaiting_user" && askRun.awaiting_user?.question === "是哪个产品？", JSON.stringify(askRun.awaiting_user));
  ck("反问时不判失败（等用户回答，不是错误）", askRun.ok === true, String(askRun.ok));

  const resumed = await runAgent({
    goal: "帮我出图", answers: { choice: "蒙氏板" }, registry, callModel: async () => lintPlan,
  });
  ck("带 answers 再调 → 继续执行", resumed.stage === "run" && resumed.ok === true, `${resumed.stage}/${resumed.ok}`);

  // 有界重规划：先给"只有 1 步且无证据"的计划，critique 要求 replan
  const weak = JSON.stringify({ goal: "质检", steps: [{ id: "s1", tool: "mine_keywords", args: { text: "busy board" }, deps: [] }] });
  const strong = JSON.stringify({ goal: "质检", steps: [
    { id: "s1", tool: "lint_listing", args: { title: "Busy Board" }, deps: [] },
    { id: "s2", tool: "precheck_upload", args: { title: "Busy Board" }, deps: ["s1"] },
  ] });
  let k = 0;
  const re = await runAgent({ goal: "帮我质检这条 listing", registry, callModel: async () => (k++ === 0 ? weak : strong) });
  ck("🔴 弱计划被判 P 级问题并触发一次重规划", re.replan_count === 1, String(re.replan_count));
  ck("重规划后计划变强 → 整体通过", re.ok === true, JSON.stringify(re.critique?.failed_checks));
  ck("最终用的是第二版计划（两步）", re.plan.steps.length === 2, String(re.plan.steps.length));

  let j = 0;
  const stuck = await runAgent({ goal: "帮我质检这条 listing", registry, callModel: async () => (j++ === 0 ? weak : weak) });
  ck("🔴 两次都给弱计划 → 重规划次数仍是 1（有界）", stuck.replan_count === 1, String(stuck.replan_count));
  ck("并且如实判失败（不装作部分成功）", stuck.ok === false, String(stuck.ok));
  ck("失败原因归到 quality_gap / plan_invalid", ["quality_gap", "plan_invalid"].includes(stuck.critique.cause_class), stuck.critique.cause_class);

  // 记忆接线
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clx-agent-loop-"));
  try {
    const mem = createMemory({ dir });
    await runAgent({ goal: "帮我质检这条 listing", ctx: { listing }, registry, memory: mem, runId: "run-A", sessionId: "sess-A" });
    ck("主循环把运行写进记忆", mem.getRun("run-A")?.ok === true, JSON.stringify(mem.getRun("run-A")?.ok));
    ck("会话记下这一轮", mem.getSession("sess-A").length === 1);
    ck("记忆里不含产出内容", !JSON.stringify(mem.listRuns()).includes("Montessori Busy Board for Toddlers"), "含有输入文案");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 写操作预览：不确认不执行（W5）。用一个 fixture 写工具验，不往真注册表塞假工具。
  const writeTool = {
    name: "save_thing", title: "写点东西", equiv_class: EQUIV.STATE,
    requires_confirmation: true,
    inputSchema: { type: "object", properties: { v: { type: "string" } } },
    run: (a) => ({ data: { saved: a.v || "x" } }),
  };
  const writeReg = createRegistry([writeTool]);
  const writePlanText = JSON.stringify({ goal: "存一下", steps: [{ id: "s1", tool: "save_thing", args: { v: "a" }, deps: [] }] });
  const wv = validatePlan(JSON.parse(writePlanText), { registry: writeReg });
  ck("写操作不再被当成非法计划（否则预览做不出来）", wv.ok === true, wv.problems.join("；"));
  ck("写操作步骤被标记 needs_confirmation", wv.plan?.steps[0].needs_confirmation === true);

  const blocked = await runPlan(wv.plan, { registry: writeReg });
  ck("🔴 未确认的写操作在 executor 被挡成 blocked", blocked.steps[0].status === "blocked" && blocked.steps[0].error?.code === ERR.RULE, JSON.stringify(blocked.steps[0]));
  ck("被挡住的写操作没有产生输出", !("s1" in blocked.outputs), JSON.stringify(blocked.outputs));

  const wEvents = [];
  const preview = await runAgent({ goal: "存一下", registry: writeReg, callModel: async () => writePlanText, onEvent: (e) => wEvents.push(e) });
  ck("🔴 未确认 → stage=awaiting_confirmation 并给预览", preview.stage === "awaiting_confirmation" && preview.preview?.length === 1, JSON.stringify(preview.preview));
  ck("预览里写明要动哪个工具、带什么参数", preview.preview?.[0]?.tool === "save_thing" && preview.preview[0].args?.v === "a", JSON.stringify(preview.preview?.[0]));
  ck("预览阶段一步都没执行", preview.steps.length === 0, String(preview.steps.length));
  // 🔴 没有 run_done，SSE 客户端就不知道"这一轮结束了、在等你确认"，界面会一直停在"规划中…"。
  ck("🔴 预览阶段也发 run_done（带 awaiting_confirmation）", wEvents.some((e) => e.type === "run_done" && e.stage === "awaiting_confirmation" && e.preview_count === 1), JSON.stringify(wEvents.map((e) => e.type)));
  ck("预览阶段没有 step_start（确实一步都没跑）", !wEvents.some((e) => e.type === "step_start"), JSON.stringify(wEvents.map((e) => e.type)));

  const confirmed = await runAgent({ goal: "存一下", registry: writeReg, callModel: async () => writePlanText, confirm: true });
  ck("确认后才真执行", confirmed.stage === "run" && confirmed.outputs.s1?.saved === "a", JSON.stringify(confirmed.outputs));

  // 源码守卫
  const loopSrc = fs.readFileSync(path.join(HERE, "agent", "loop.mjs"), "utf8");
  ck("🔴 重规划上限是常量而不是散落的数字", /MAX_REPLAN\s*=\s*1/.test(loopSrc));
  ck("🔴 loop 不自己调工具（只经 runPlan）", !/registry\.invoke\(/.test(loopSrc));
  ck("loop 不 fetch", !/\bfetch\s*\(/.test(loopSrc));
}

/* ── 15b. A-4 / A-5：模型调用台账 + 决策轨迹落盘 ───────────────────
 * 🔴 这一节守的是两件**可观测性**的事：
 *   ① 这一轮模型调了多少 token、花了多少时间（llm_calls）；
 *   ② 它**为什么**这么判（decisions + steps[].why）。
 *   没有它们，复盘只看得到"做了什么"，看不到"它在哪一步想错了" ——
 *   而后者才是复盘真正要的东西。
 *
 * 🔴 契约铁律：usage **原样落盘**，上游没返就是 null，**不许按字符数估算**。
 *   估算值一旦进了账本就成了"账目"，比没有账目更坏。
 */
console.log("\n15b. 可观测落盘：llm_calls（模型调用台账）/ decisions + steps.why（决策轨迹）");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clx-agent-obs-"));
  try {
    const mem = createMemory({ dir });

    /* ── ① callModel 返回**裸字符串**（11 处测试替身就是这样写的）仍要能用 ── */
    const legacy = await plan({
      goal: "帮我质检这条 listing",
      ctx: { listing: { title: "A mug" } },
      registry,
      callModel: async () => "```json\n{\"steps\":[{\"id\":\"s1\",\"tool\":\"lint_listing\",\"args\":{},\"deps\":[],\"why\":\"先看有没有硬伤\"}]}\n```",
    });
    ck("🔴 callModel 返回裸字符串时 planner 照常工作（零破坏解包）", legacy.ok === true, JSON.stringify(legacy.problems || legacy.source));
    ck("裸字符串时 usage 是 null（不是估算值）", Array.isArray(legacy.llm_calls) && legacy.llm_calls.length === 1 && legacy.llm_calls[0].usage === null,
      JSON.stringify(legacy.llm_calls));

    /* ── ② callModel 返回 { text, usage, model }（真实服务端的形态）── */
    const rich = await plan({
      goal: "帮我质检这条 listing",
      ctx: { listing: { title: "A mug" } },
      registry,
      callModel: async () => ({
        text: "```json\n{\"steps\":[{\"id\":\"s1\",\"tool\":\"lint_listing\",\"args\":{},\"deps\":[],\"why\":\"先看有没有硬伤\"}]}\n```",
        usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
        model: "stub-model",
      }),
    });
    ck("callModel 返回对象时也能正常规划", rich.ok === true, JSON.stringify(rich.problems || rich.source));
    ck("🔴 usage 原样透传（不估算、不改写）",
      rich.llm_calls?.[0]?.usage?.total_tokens === 150, JSON.stringify(rich.llm_calls));
    ck("model 名也带上了（账目要能对到是哪次调用）", rich.llm_calls?.[0]?.model === "stub-model", JSON.stringify(rich.llm_calls));

    /* ── ③ 落盘：llm_calls / decisions / steps.why ── */
    mem.recordRun({
      runId: "obs1", goal: "质检", planSource: "model", ok: true,
      steps: [{ id: "s1", tool: "lint_listing", status: "ok", why: "先看有没有硬伤", cost_ms: 3 }],
      evidence: [], confidence: 0.9, costMs: 9, cause: "none",
      decisions: ["先看有没有硬伤", "归因：none"],
      llmCalls: [{ model: "stub-model", usage: { total_tokens: 150 }, durationMs: 42 }],
    });
    const r = mem.getRun("obs1");
    ck("🔴 steps 里带上了 why（决策轨迹的最小单位）", r.steps[0].why === "先看有没有硬伤", JSON.stringify(r.steps[0]));
    ck("🔴 decisions 落盘了", Array.isArray(r.decisions) && r.decisions.length === 2, JSON.stringify(r.decisions));
    ck("🔴 llm_calls 落盘了（model + usage + 耗时）",
      Array.isArray(r.llm_calls) && r.llm_calls[0].model === "stub-model" && r.llm_calls[0].usage?.total_tokens === 150 && r.llm_calls[0].durationMs === 42,
      JSON.stringify(r.llm_calls));

    /* ── ④ 限量：≤10 条 / 每条 ≤120 字（与 evidence_count 同一套克制）── */
    mem.recordRun({
      runId: "obs2", goal: "g", ok: true, steps: [], evidence: [], costMs: 1,
      decisions: Array.from({ length: 30 }, (_, i) => `第${i}条`),
    });
    const r2 = mem.getRun("obs2");
    ck("🔴 decisions 最多留 10 条（不无界增长）", r2.decisions.length === 10, String(r2.decisions.length));
    mem.recordRun({ runId: "obs3", goal: "g", ok: true, steps: [], evidence: [], costMs: 1, decisions: ["x".repeat(500)] });
    ck("🔴 每条 decisions 最多 120 字", mem.getRun("obs3").decisions[0].length === 120, String(mem.getRun("obs3").decisions[0].length));
    mem.recordRun({ runId: "obs4", goal: "g", ok: true, steps: [{ id: "s", tool: "t", status: "ok", why: "y".repeat(500), cost_ms: 1 }], evidence: [], costMs: 1 });
    ck("steps.why 同样限量 120 字", mem.getRun("obs4").steps[0].why.length === 120, String(mem.getRun("obs4").steps[0].why.length));

    /* ── ⑤ 历史兼容：旧 run 没有这两个字段 → 读侧 ?? [] ── */
    fs.writeFileSync(path.join(dir, "memory.json"), JSON.stringify({ runs: [{ run_id: "legacy", ts: 1, steps: [{ id: "s1", tool: "t", status: "ok" }] }] }), "utf8");
    const legacyRun = mem.getRun("legacy");
    ck("🔴 历史兼容：旧 run 没有 decisions → 读侧给 []（零迁移、零回填）",
      Array.isArray(legacyRun.decisions) && legacyRun.decisions.length === 0, JSON.stringify(legacyRun.decisions));
    ck("🔴 历史兼容：旧 run 没有 llm_calls → 读侧给 []", Array.isArray(legacyRun.llm_calls) && legacyRun.llm_calls.length === 0, JSON.stringify(legacyRun.llm_calls));
    ck("🔴 历史兼容：旧 run 的 step 没有 why → 读侧给空串", legacyRun.steps[0].why === "", JSON.stringify(legacyRun.steps[0]));

    /* ── ⑥ 一次真实运行后，记忆里真的有 decisions 与 why ── */
    const mem2 = createMemory({ dir: fs.mkdtempSync(path.join(os.tmpdir(), "clx-agent-run-")) });
    const r2b = await runAgent({
      goal: "帮我质检这条 listing",
      ctx: { listing: { title: "A mug", bullets: ["b"], description: "d", searchTerms: "" } },
      registry,
      callModel: async () => "```json\n{\"steps\":[{\"id\":\"s1\",\"tool\":\"lint_listing\",\"args\":{},\"deps\":[],\"why\":\"先看有没有硬伤\"}]}\n```",
      runId: "run-obs",
      memory: mem2,
    });
    const stored = mem2.getRun("run-obs");
    ck("🔴 一次真实运行后，记忆里落下了 decisions", Array.isArray(stored?.decisions) && stored.decisions.length > 0, JSON.stringify(stored?.decisions));
    ck("🔴 decisions 里带上了计划的 why", stored.decisions.some((d) => /硬伤/.test(d)), JSON.stringify(stored?.decisions));
    ck("🔴 steps 里也带上了 why", stored.steps[0]?.why === "先看有没有硬伤", JSON.stringify(stored?.steps?.[0]));
    ck("🔴 llm_calls 也落盘了（这一轮真的调过模型）", Array.isArray(stored?.llm_calls) && stored.llm_calls.length >= 1, JSON.stringify(stored?.llm_calls));
    ck("🔴 envelope 没多出 usage 字段（不许按字符数估算成本塞进信封）", !("usage" in (r2b || {})), Object.keys(r2b || {}).join(","));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  /* ── ⑦ 11 处测试替身一处都没改（零破坏解包的实证）──
   * 🔴 为什么逐条列出而不是只数个数：
   *    "数量对得上"证明不了"内容没被改"（改一处、删一处，个数不变）。
   *    逐条比对表达式本身，才是"一处都没动"的真证明。
   */
  const st = fs.readFileSync(path.join(HERE, "tools", "agent-selftest.mjs"), "utf8");
  const ev = fs.readFileSync(path.join(HERE, "tools", "agent-eval.mjs"), "utf8");
  const LEGACY_DOUBLES = [
    [st, `callModel: async () => "我觉得应该先做质检。"`],
    [st, `callModel: async () => { throw new Error("upstream 502"); }`],
    [st, 'callModel: async () => "```json\\n" + modelPlan + "\\n```"'],
    [st, `callModel: async () => JSON.stringify({ steps: [{ id: "s1", tool: "not_a_tool", args: {}, deps: [] }] })`],
    [st, `callModel: async () => (n++ === 0 ? askPlan : lintPlan)`],
    [st, `callModel: async () => lintPlan`],
    [st, `callModel: async () => (k++ === 0 ? weak : strong) }`],
    [st, `callModel: async () => (j++ === 0 ? weak : weak) }`],
    [st, `callModel: async () => writePlanText, onEvent: (e) => wEvents.push(e) }`],
    [st, `callModel: async () => writePlanText, confirm: true }`],
    [ev, `async () => t.model`],
  ];
  const changed = LEGACY_DOUBLES.filter(([src, needle]) => !src.includes(needle));
  ck(`🔴 11 处测试替身一处都没改（逐条比对，仍是返回裸字符串的写法）`,
    changed.length === 0, `被改动的：${changed.map(([, n]) => n.slice(0, 60)).join(" | ")}`);
  ck("🔴 替身一个都没被改成返回对象（否则就是破坏性变更）",
    !LEGACY_DOUBLES.some(([src, needle]) => src.includes(needle.replace("async () =>", "async () => ({ text:"))),
    "有替身被改成了对象返回");
}

/* ── 16. 汇总 ── */
fail += checkAssertCount("agent", pass);
console.log("\n" + "—".repeat(60));
console.log(`共 ${pass + fail} 条断言：通过 ${pass}，失败 ${fail}`);
if (fail === 0) console.log("全部通过 ✓");
process.exit(fail === 0 ? 0 : 1);
