/**
 * per-template 图生图适用性表。
 *
 * 为什么要有这张表（而不是"25 个模板一律支持图生图"）：
 *   assets/templates.js 里 25 个模板的 `supports_image_reference` 恒为 true，
 *   所以界面上「支持参考图」那一列一直在说假话 —— 用户选了「信息图/A+Content」，
 *   界面说"支持"，实际图生图产出的东西跟信息图毫无关系（文字、callout、连线全要重绘）。
 *   本表把"能不能靠改原图得到这个图型"变成**可查的事实**，而不是模板作者随手写的 true。
 *
 * ── 判据（满足任一条即 supported:false）──────────────────────────────
 *   ① **产出结构必须由原图逐格/逐字决定**：改了就会指错位置或造出假信息。
 *      · 信息图：callout 图标与连线指向具体部件，换场景后标注会指错；
 *        图内文字必须重绘，而重绘 = 不再是"基于原图"。
 *      · 尺寸规格图：数字与步骤必须与实物规格一致，模型重绘会把 30cm 写成 35cm。
 *      · 多角度网格：每一格都要与原图同角度同机位，换场景后 4 格对不上。
 *      · 使用前后对比：前后两张必须同机位同主体，否则"前后"根本不成立。
 *   ② **细节必须依赖原图本身**：换背景会连带把细节改掉。
 *      · 包装图：印刷、条码、标签位都在包装上，改背景等于重画包装成另一个包装。
 *
 * ── preserve 的语义 ─────────────────────────────────────────────────
 *   沿用 assets/prompt-engine.js 里 composeImg2ImgPrompt() 已有的四元组
 *   （product identity / pattern / colors / material），各模板在此之上追加
 *   "这个图型还必须额外保留什么"。表里的 preserve 写全量，
 *   引擎负责与四元组求并集（所以 lifestyle-scene 恰好等于四元组）。
 */
export const IMG2IMG_FIT = {
  "hero-image": {
    supported: true,
    reason: "白底主图只换背景与打光，产品本体不重绘",
    preserve: ["product identity", "pattern", "colors", "material", "product proportions"],
  },
  "lifestyle-scene": {
    supported: true,
    reason: "场景图天然可换背景，产品身份是唯一不可动的部分",
    preserve: ["product identity", "pattern", "colors", "material"],
  },
  "flat-lay": {
    supported: true,
    reason: "平铺图换台面与光位即可，单件产品外观不重绘",
    preserve: ["product identity", "pattern", "colors", "material", "product proportions"],
  },
  "detail-macro": {
    supported: true,
    reason: "微距图换背景与打光，材质纹理必须原样保留",
    preserve: ["product identity", "pattern", "colors", "material", "surface texture detail"],
  },
  "poster-banner": {
    supported: true,
    reason: "促销海报换背景与配色，主图产品不重绘（文案由模型重排）",
    preserve: ["product identity", "pattern", "colors", "material", "brand logo placement"],
  },
  "social-media": {
    supported: true,
    reason: "社媒素材换场景与色调，产品本体不重绘",
    preserve: ["product identity", "pattern", "colors", "material", "product proportions"],
  },
  "ugc-style": {
    supported: true,
    reason: "买家秀换环境，产品本体不重绘",
    preserve: ["product identity", "pattern", "colors", "material", "product proportions"],
  },
  "model-showcase": {
    supported: true,
    reason: "模特展示换背景与光位，服装与版型不重绘",
    preserve: ["product identity", "pattern", "colors", "material", "garment fit on model"],
  },
  "before-after": {
    supported: false,
    reason: "使用前后对比的两张必须与原图同机位同主体，换场景后「前后」不成立",
    preserve: [],
  },
  "packaging": {
    supported: false,
    reason: "包装的印刷/条码/标签位都在包装本身上，换背景会连带把包装重画成另一个包装",
    preserve: [],
  },
  "infographic": {
    supported: false,
    reason: "信息图的 callout 图标与连线指向具体部件，文字必须重绘；换场景后标注会指错位置",
    preserve: [],
  },
  "creative-concept": {
    supported: true,
    reason: "创意概念图换氛围与光效，产品本体不重绘",
    preserve: ["product identity", "pattern", "colors", "material"],
  },
  "size-spec": {
    supported: false,
    reason: "尺寸图的数字与步骤必须与实物规格一致，模型重绘会把 30cm 写成 35cm（造出假规格）",
    preserve: [],
  },
  "multi-product": {
    supported: true,
    reason: "多产品组合换背景，件数与相对位置不变",
    preserve: ["product identity", "pattern", "colors", "material", "product count and arrangement"],
  },
  "livestream": {
    supported: true,
    reason: "直播间场景换背景与灯光，产品不重绘",
    preserve: ["product identity", "pattern", "colors", "material"],
  },
  "try-on-virtual": {
    supported: true,
    reason: "虚拟试穿换背景与光位，服装与人像不重绘",
    preserve: ["product identity", "pattern", "colors", "material", "garment fit on model"],
  },
  "exploded-view": {
    supported: true,
    reason: "拆解图换背景与光位，部件结构与装配顺序保持不变",
    preserve: ["product identity", "pattern", "colors", "material", "part structure and order"],
  },
  "ghost-mannequin": {
    supported: true,
    reason: "隐形模特换背景与光位，服装版型不重绘",
    preserve: ["product identity", "pattern", "colors", "material", "garment silhouette"],
  },
  "multi-angle-grid": {
    supported: false,
    reason: "多角度网格要求每格与原图同角度同机位，换场景后 4 格无法保持一致",
    preserve: [],
  },
  "magazine-editorial": {
    supported: true,
    reason: "杂志大片换场景与影调，产品本体不重绘",
    preserve: ["product identity", "pattern", "colors", "material", "product proportions"],
  },
  "seasonal-campaign": {
    supported: true,
    reason: "季节主题换场景与色调，产品本体不重绘",
    preserve: ["product identity", "pattern", "colors", "material", "product proportions"],
  },
  "luxury-atmospherics": {
    supported: true,
    reason: "奢华氛围渲染换环境与光线，产品本体不重绘",
    preserve: ["product identity", "pattern", "colors", "material"],
  },
  "device-mockup": {
    supported: true,
    reason: "设备界面模型换背景与光位，设备外形不重绘",
    preserve: ["product identity", "pattern", "colors", "material", "device frame shape"],
  },
  "storefront": {
    supported: true,
    reason: "店铺门面换时间与天气，店铺结构不变",
    preserve: ["product identity", "pattern", "colors", "material"],
  },
  "sports-campaign": {
    supported: true,
    reason: "运动广告换场景与动态感，产品本体不重绘",
    preserve: ["product identity", "pattern", "colors", "material", "product proportions"],
  },
};

/**
 * 查某个模板能不能走图生图。
 *
 * 🔴 查不到就**保守拒掉**（supported:false），不默认放行：
 *   放行的代价是"模型重画了一个新产品，用户以为在改自己的图"——
 *   那是本项目最贵的一类失败（用户拿到的是别人的产品，还要重新上架）。
 *   拒掉的代价只是"这个模板暂时用不了图生图"，用户还能走文生图。
 */
export function img2imgFit(templateId) {
  const hit = Object.prototype.hasOwnProperty.call(IMG2IMG_FIT, templateId) ? IMG2IMG_FIT[templateId] : null;
  return hit || { supported: false, reason: "未知模板，默认不提供图生图", preserve: [] };
}
