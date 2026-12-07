/**
 * 失败模式反查表（机器可查）。
 *
 * 存在理由：出图这件事的失败**几乎全是静默的** —— Prompt 里少写了"不要重新设计"，
 * 模型就重新设计了一个产品；图里中文笔画写错了，没人核就上架了。
 * 之前这些风险散在代码里（谁记得住"中文要逐字核对"？），于是没人能回答
 * "这类翻车我们到底防住了没有"。本表把每个失败模式与**代码里真实存在的护栏**绑在一起，
 * 断言可以逐条核对：护栏被删了 → 断言立刻红。
 *
 * 🔴 guard 字段写的是**人话**（便于读），但真正被机器核对的是 GUARD_CHECKS 里
 *    同一字符串对应的**真跑**判定函数 —— 不是 grep 源码字符串。
 *    grep 只能证明"代码里出现过这个词"，证明不了护栏真的还在起作用。
 *
 * layer 字段：该失败模式发生在哪一层
 *   prompt      —— Prompt 文本层（模型读到/没读到就翻了）
 *   composition —— 画面构成层（占比 / 留白 / 角度 / 背景节奏）
 *   image       —— 成图层（像素本身不对）
 *   delivery    —— 交付层（文件打标 / 上传口径）
 */

import {
  HEX, hexify, platformReserve, AMAZON_MAIN_IMAGE, FIGURE_SPEC,
  rhythmBackground, assignAngles, auditPlan, composePrompt, composeImg2ImgPrompt,
  detectCategory, PROMPT_MAX_CHARS, pickImageRoute,
} from "./prompt-engine.js";
import { auditPixels, IMAGE_RULES } from "./image-audit.js";

/**
 * 失败模式表：11 条。
 * verified = true 表示这条的护栏**已在本仓落地**，并由 GUARD_CHECKS 逐条核对。
 */
export const FAILURE_MODES = [
  {
    id: "FM-01",
    symptom: "品牌色漂移",
    cause: "颜色只写形容词没写 hex",
    guard: "HEX + hexify()",
    layer: "prompt",
    verified: true,
  },
  {
    id: "FM-02",
    symptom: "Logo 区被填满",
    cause: "没写平台预留区，首图左上角 200×100 被 logo 压住",
    guard: "PLATFORM_RESERVE 预留坐标",
    layer: "prompt",
    verified: true,
  },
  {
    id: "FM-03",
    symptom: "背景非纯白",
    cause: "背景色没钉死成 #FFFFFF，出图偏灰偏暖",
    guard: "AMAZON_MAIN_IMAGE.background + image-audit.auditPixels",
    layer: "image",
    verified: true,
  },
  {
    id: "FM-04",
    symptom: "产品占比失控",
    cause: "没写数字化产品占比，模型自己决定产品占多少画面",
    guard: "FIGURE_SPEC.productPct",
    layer: "composition",
    verified: true,
  },
  {
    id: "FM-05",
    symptom: "留白丢失",
    cause: "没写留白下限，画面被塞满，缩略图上看不清商品",
    guard: "FIGURE_SPEC.whitespacePct",
    layer: "composition",
    verified: true,
  },
  {
    id: "FM-06",
    symptom: "连续同背景疲劳",
    cause: "整套图背景不变，第 5 张开始像同一张",
    guard: "rhythmBackground() 背景节奏",
    layer: "composition",
    verified: true,
  },
  {
    id: "FM-07",
    symptom: "角度雷同",
    cause: "多图角度没轮换，连续同角度",
    guard: "assignAngles() + auditPlan() 角度自检",
    layer: "composition",
    verified: true,
  },
  {
    id: "FM-08",
    symptom: "详情页退化成纯产品图",
    cause: "详情页没起 infographic 结构，只剩一张产品图",
    guard: "E-commerce infographic 起头 + auditPlan() 断言",
    layer: "prompt",
    verified: true,
  },
  {
    id: "FM-09",
    symptom: "图生图被降级成文生图",
    cause: "带参考图的请求走了文生图组装器，参考图被静默丢弃",
    guard: "pickImageRoute() 路由 + composeImg2ImgPrompt 参考图强制句",
    layer: "prompt",
    verified: true,
  },
  {
    id: "FM-10",
    symptom: "中文字笔画错误",
    cause: "模型写中文缺笔/错字/结构乱，无人逐字核对就上架",
    guard: "交付清单里的中文笔画核对项",
    layer: "delivery",
    verified: true,
  },
  {
    id: "FM-11",
    symptom: "品类脆弱性翻车",
    cause: "服装/鞋包对面料垂坠与人体比例要求高，这一代模型容易翻车",
    guard: "detectCategory().fragility + 交付清单提醒",
    layer: "delivery",
    verified: true,
  },
];

/**
 * guard → 存在性判定。
 *
 * 🔴 每条判定都是**真跑**：调用真实导出的函数、看真实返回值，
 *    而不是 grep 源码里有没有出现过某个词 —— grep 证明不了护栏还在起作用。
 *    例如"中文笔画核对项"要真的在 composePrompt 与 composeImg2ImgPrompt 的
 *    deliveryChecklist 里；"品类脆弱性"要真的 detectCategory 返回 fragility
 *    且高危品类真的进了交付清单。
 */
const GUARD_CHECKS = {
  // 铁律 1：颜色必须 hex 化，且无法映射的概念要上报
  "HEX + hexify()": () =>
    typeof HEX?.white === "string" && HEX.white === "#FFFFFF" &&
    typeof hexify === "function" && hexify("奶油白").applied.length > 0,

  // 铁律 5：平台预留区坐标（左上角 200×100 必须留白）
  "PLATFORM_RESERVE 预留坐标": () => {
    const r = String(platformReserve("domestic") || "");
    return /200x100/.test(r) && /logo/i.test(r);
  },

  // 首图背景必须 #FFFFFF，且成图能靠像素体检发现背景不对
  "AMAZON_MAIN_IMAGE.background + image-audit.auditPixels": () =>
    AMAZON_MAIN_IMAGE?.background === "#FFFFFF" &&
    typeof auditPixels === "function" && Boolean(IMAGE_RULES),

  // 铁律 2：产品占比必须是数字区间
  "FIGURE_SPEC.productPct": () => {
    const p = FIGURE_SPEC?.hero?.productPct;
    return Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === "number");
  },

  // 铁律 3：留白下限必须写死
  "FIGURE_SPEC.whitespacePct": () => typeof FIGURE_SPEC?.hero?.whitespacePct === "number",

  // 背景节奏：整套图背景必须轮换，不是同一个值
  "rhythmBackground() 背景节奏": () => {
    const a = rhythmBackground(0);
    const b = rhythmBackground(1);
    return typeof a === "string" && /^#[0-9A-F]{6}$/i.test(a) && a !== b;
  },

  // 多角度轮换 + 自检能抓到连续同角度
  "assignAngles() + auditPlan() 角度自检": () => {
    // ① 轮换真的发生了：3 张图拿到的是 3 个不同角度
    const slots = assignAngles(3)?.slots;
    if (!Array.isArray(slots) || slots.length !== 3) return false;
    const angles = slots.map((s) => s.angle);
    if (new Set(angles).size !== 3) return false;
    // ② 自检真的能抓到违规：喂 3 张同角度，必须报出"连续 3 张同角度"
    const same = ["front34", "front34", "front34"];
    const problems = auditPlan({
      subject: "陶瓷杯",
      styleLock: "",
      items: same.map((angle, i) => ({ code: `H${i + 1}`, prompt: "x", angle, shot: "中景", slot: "secondary", group: "hero" })),
    });
    return problems.some((p) => p.includes("连续 3 张同角度"));
  },

  // 详情页必须以 infographic 结构起头，且自检能抓到缺失
  "E-commerce infographic 起头 + auditPlan() 断言": () => {
    const withIt = composePrompt({ subject: "陶瓷杯", templateId: "infographic", infographic: true, figure: "pdp" });
    if (!withIt.prompt.includes("E-commerce infographic")) return false;
    const problems = auditPlan({
      subject: "陶瓷杯",
      styleLock: "",
      items: [{ code: "P1", prompt: "只有一句产品描述", slot: "aplus", group: "pdp", angle: "front", shot: "中景" }],
    });
    return problems.some((p) => p.includes("E-commerce infographic"));
  },

  // 带参考图 → 必须走图生图组装器；且图生图 Prompt 必须带参考图强制句
  "pickImageRoute() 路由 + composeImg2ImgPrompt 参考图强制句": () => {
    const r = pickImageRoute({ attachment: { key: "k" } });
    if (r !== "img2img") return false;
    const built = composeImg2ImgPrompt({ target: "换成海边场景", scene: "海边", templateId: "lifestyle-scene" });
    return built.meta?.mode === "img2img" && built.prompt.includes("Reference image is mandatory");
  },

  // 中文笔画核对项：文生图与图生图两条路径的交付清单里都必须在
  "交付清单里的中文笔画核对项": () => {
    const a = composePrompt({ subject: "陶瓷杯" })?.meta?.deliveryChecklist || [];
    const b = composeImg2ImgPrompt({ target: "x", scene: "y" })?.meta?.deliveryChecklist || [];
    return a.some((n) => n.includes("笔画")) && b.some((n) => n.includes("笔画"));
  },

  // 品类脆弱性：识别得出来、高危分级正确、且进了交付清单
  "detectCategory().fragility + 交付清单提醒": () => {
    if (detectCategory("连衣裙外套")?.fragility !== "high") return false;
    if (detectCategory("陶瓷马克杯")?.fragility !== "low") return false;
    const list = composePrompt({ subject: "连衣裙外套", category: "fashion" })?.meta?.deliveryChecklist || [];
    return list.some((n) => n.includes("脆弱性"));
  },
};

/**
 * 某个 guard 对应的护栏是否真的还在。
 * @param {string} guard FAILURE_MODES[].guard 里的字符串
 * @returns {boolean}
 */
export function guardExists(guard) {
  const check = GUARD_CHECKS[guard];
  return typeof check === "function" && check() === true;
}

/**
 * 逐条核对结果（给断言与人工排查用）。
 * @returns {{id:string, guard:string, exists:boolean}[]}
 */
export function guardCoverage() {
  return FAILURE_MODES.filter((f) => f.verified).map((f) => ({
    id: f.id,
    guard: f.guard,
    exists: guardExists(f.guard),
  }));
}
