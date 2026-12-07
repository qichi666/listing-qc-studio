/**
 * Agent 层入口：把工具表装配成一个注册表实例。
 *
 * 🔴 只暴露 `registry` 与 `compactToolList`，不直接导出 TOOLS 数组。
 *    原因：绕过 registry 直接调 `tool.run()` 会跳过白名单、参数校验、信封包装与计时，
 *    等于把三层保护一次性拆掉。要调工具，只有 `registry.invoke()` 一条路。
 */

import { createRegistry, compactToolList } from "./registry.mjs";
import { TOOLS } from "./tools.mjs";

export const registry = createRegistry(TOOLS);
export { compactToolList };
export { EQUIV, EQUIV_CLASSES, validateArgs, describeLimits } from "./registry.mjs";
export { PROMPT_VERSION, buildPlannerPrompt, extractJSON, validatePlan, planByRules, plan, planFailEnvelope } from "./planner.mjs";
export { runPlan, resolveRef, bindArgs, MAX_RETRY, MAX_DEGRADE_TRIES } from "./executor.mjs";
export { critique, buildRubric, CAUSE, MAX_FIX_OPS } from "./critic.mjs";
export { createMemory, createMemoryCore, LIMITS } from "./memory.mjs";
export { runAgent, MAX_REPLAN } from "./loop.mjs";
export { createRunLog } from "./runlog.mjs";
export { ERR, okEnvelope, failEnvelope, checkEnvelope } from "./envelope.mjs";
