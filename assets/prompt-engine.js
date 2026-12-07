/**
 * 本地 Prompt 引擎 —— 把 ecom-details-image 的 SKILL.md 规则工程化。
 *
 * 为什么要在本地用代码算，而不是"让模型自己记得"：
 *   SKILL.md 有 6 条铁律 + Style Lock 10 维度 + 多角度约束 + 详情页信息图结构，
 *   共 20 多条硬约束。靠 LLM 在自由生成里同时满足它们，命中率不稳定、不可验证。
 *   把「规则」与「文案」拆开：规则由本模块确定性计算（可单测、可断言），
 *   LLM 只在需要时负责「把产品描述润色成更准确的一句英文」。
 *
 * 结果：不配任何 API key，也能产出完全合规的可执行 Prompt。
 */

import { TEMPLATES, TEMPLATE_LIST, KEYWORD_INDEX } from "./templates.js";
import { IMG2IMG_FIT, img2imgFit } from "./img2img-fit.js";

/* ───────────────────────── 铁律常量表 ───────────────────────── */

/** 铁律 1：颜色必须用 hex，不用形容词 */
export const HEX = {
  white: "#FFFFFF",
  offWhite: "#FAF7F2",
  lightBeige: "#F5F1E8",
  cream: "#F2E8D5",
  black: "#111111",
  deepCharcoal: "#2D2D2D",
  midGray: "#888888",
  lightGray: "#D8D8D8",
  gold: "#D4AF37",
  amber: "#FFBF00",
  bronze: "#CD7F32",
  copper: "#B87333",
  deepGreen: "#1A3A2E",
  forest: "#2E5B3E",
  sage: "#7A9E7E",
  olive: "#808000",
  mint: "#98FF98",
  lime: "#9ACD32",
  seafoam: "#9FE2BF",
  teal: "#008080",
  turquoise: "#40E0D0",
  wood: "#8B6F47",
  taupe: "#8B7D6B",
  navy: "#12243A",
  royalBlue: "#2A4B8D",
  denim: "#4A6C8C",
  sky: "#87CEEB",
  red: "#C0392B",
  maroon: "#800000",
  burgundy: "#6D1A36",
  coral: "#FF7F50",
  pink: "#E8B4B8",
  magenta: "#C2185B",
  mauve: "#B784A7",
  plum: "#8E4585",
  yellow: "#E8C547",
  orange: "#D97706",
  purple: "#6B4E8F",
  lilac: "#C8A2C8",
  indigo: "#3F51B5",
  brown: "#7B5540",
  khaki: "#C3B091",
};

/**
 * 形容词 → hex 的替换表（中文/英文都兜）。
 *
 * 🔴 四条规则，都是踩出来的：
 *   ① 更具体的写在更笼统的前面（米白 先于 白；深灰/高级灰 先于 灰；深绿 先于 绿），
 *      否则"米白色"会被"白色"吃掉、"深灰"会被"灰"吃掉。
 *   ② 不写裸的 `白` —— 会把"米白"打成"米#FFFFFF"。
 *   ③ 🔴 单字色词**必须带后缀**（色/调/底/背景），不写裸的 金/粉/红/黑。
 *      否则会误伤产品描述里更常见的词：金**属**、粉**末**、网**红**、黑**科技**。
 *      宁可有漏网（用户写"背景用灰"不转换），也不能把"金属质感"改成"#D4AF37属质感"。
 *   ④ 🔴 **英文色词必须加 `\b` 词边界**（中文不需要，`\b` 是 ASCII 词边界）。
 *      加之前：`/red/i` 命中 hun**dred** / p**red**ict → "hundred items" 变成 "hun#C0392B items"；
 *      `/blue/i` 吃 blueprint / blueberry；`/black/i` 吃 blackberry / blacklist；
 *      `/wood/i` 吃 wooden；`/cream/i` 吃 s**cream**ing；`/rose/i` 吃 rosemary。
 *      代价是 "wooden / golden" 这类**材质形容词**不再转换 —— 这是对的，
 *      因为铁律 1 要转的是**颜色**，"wooden table" 说的是材质不是颜色。
 */
const COLOR_WORDS = [
  // —— 无彩色 ——
  [/米白|象牙白|燕麦|奶油白|\boff.?white\b|\boatmeal\b/i, HEX.offWhite],
  [/浅米|米色|奶油色|\bbeige\b|\bcream\b/i, HEX.lightBeige],
  [/纯白|白色背景|白底|白色|\bwhite\b/i, HEX.white],
  [/深灰|炭黑|暗灰|\bcharcoal\b|\bdark ?gr[ae]y\b/i, HEX.deepCharcoal],
  [/高级灰|浅灰|银灰|中灰|灰色|灰调|灰系|灰底|灰背景|\bgr[ae]y\b|\bsilver\b|\blight ?gr[ae]y\b/i, HEX.midGray],
  [/黑色|黑色调|黑调|\bblack\b/i, HEX.black],
  // —— 暖色 ——
  [/金色|黄金|香槟金|金调|\bgold\b|\bgolden\b|\bchampagne\b/i, HEX.gold],
  [/琥珀|琥珀色|\bamber\b/i, HEX.amber],
  [/古铜|青铜|\bbronze\b/i, HEX.bronze],
  [/紫铜|红铜|\bcopper\b/i, HEX.copper],
  [/橙色|橘色|橙调|\borange\b/i, HEX.orange],
  [/酒红|枣红|勃艮第|\bburgundy\b/i, HEX.burgundy],
  [/红色|红调|正红|\bred\b|\bcrimson\b/i, HEX.red],
  [/砖红|栗色|栗棕|\bmaroon\b/i, HEX.maroon],
  [/珊瑚|珊瑚色|\bcoral\b/i, HEX.coral],
  [/粉色|粉调|玫粉|\bpink\b|\brose\b/i, HEX.pink],
  [/洋红|品红|玫红|\bmagenta\b/i, HEX.magenta],
  [/藕荷|藕紫|淡紫红|\bmauve\b/i, HEX.mauve],
  [/梅子|李子紫|\bplum\b/i, HEX.plum],
  [/黄色|黄调|\byellow\b/i, HEX.yellow],
  [/棕色|咖啡色|褐色|\bbrown\b|\btan\b/i, HEX.brown],
  [/卡其|\bkhaki\b/i, HEX.khaki],
  [/原木|木色|胡桃|橡木|\bwood\b|\bwalnut\b/i, HEX.wood],
  [/灰褐|灰棕|驼色|\btaupe\b/i, HEX.taupe],
  // —— 冷色（深在先，浅/笼统在后）——
  [/深绿|墨绿|暗绿|祖母绿|森林绿|\bforest green\b|\bdeep green\b|\bdark green\b|\bemerald\b/i, HEX.deepGreen],
  [/森林|松绿|\bforest\b/i, HEX.forest],
  [/浅绿|鼠尾草|薄荷|绿色|绿调|\bsage\b|\bmint\b|\bgreen\b/i, HEX.sage],
  [/橄榄|橄榄绿|\bolive\b/i, HEX.olive],
  [/柠檬绿|青柠|莱姆|\blime\b/i, HEX.lime],
  [/海沫|薄荷绿|\bseafoam\b/i, HEX.seafoam],
  [/青绿|蓝绿|湖蓝|\bteal\b/i, HEX.teal],
  [/绿松石|土耳其蓝|\bturquoise\b/i, HEX.turquoise],
  [/深蓝|藏青|午夜蓝|\bnavy\b/i, HEX.navy],
  [/宝蓝|皇家蓝|\broyal blue\b/i, HEX.royalBlue],
  [/牛仔蓝|丹宁|\bdenim\b/i, HEX.denim],
  [/天蓝|浅蓝|粉蓝|\bsky blue\b|\blight blue\b/i, HEX.sky],
  [/蓝色|蓝调|\bblue\b/i, HEX.navy],
  [/紫色|紫调|\bpurple\b|\bviolet\b|薰衣草|\blavender\b/i, HEX.purple],
  [/丁香紫|淡紫|\blilac\b/i, HEX.lilac],
  [/靛蓝|靛青|\bindigo\b/i, HEX.indigo],
];

/**
 * 颜色**概念**词 —— 无法映射成单一 hex，必须显式提示用户补。
 *
 * 为什么单列：这些词要么是一整**色系**（莫兰迪、大地色），要么是**趋势名**（美拉德、多巴胺），
 * 要么是**材质/透明度**（金属、透明、渐变）。静默跳过等于让铁律 1 悄悄失效；
 * 硬塞一个 hex 又是编数据。正确做法是**报出来让人补**。
 */
const COLOR_CONCEPTS = [
  [/莫兰迪/i, "莫兰迪色系"],
  [/美拉德/i, "美拉德色系"],
  [/多巴胺色|多巴胺配色/i, "多巴胺配色"],
  [/大地色/i, "大地色系"],
  [/低饱和|高饱和|饱和度/i, "饱和度描述"],
  [/撞色|跳色/i, "撞色"],
  [/渐变色|渐变|\bgradient\b/i, "渐变色"],
  [/双色|拼色|双拼/i, "双色/拼色"],
  [/暖色|冷色|中性色|色调/i, "冷暖/色调"],
  [/复古色|果冻色|奶油风|微水泥|马卡龙/i, "风格化配色"],
  [/\bmulticolor|\bmulti-color|\bcolorful|\bassorted\b/i, "多色"],
  [/\biridescent|\bholographic|\bmetallic|\bpearlescent\b/i, "特殊质感色"],
  [/\btransparent|\btranslucent|透明|半透明/i, "透明/半透明"],
];

/**
 * 语种边界（写死在代码里，因为界面和文档都会反复引用它）。
 *
 * 这个工作台的语种支持是**不对称**的，必须说清，否则"支持多语种"会被听成"什么语种都能用"：
 *   · 词频 / 停用词：en + de/fr/es/it/nl/ja 共 7 套（listing.STOPWORDS_BY_LANG）
 *   · 利益词表（C3 判据）：en / zh / de / ja 共 4 套（listing.BENEFIT_WORDS_BY_LANG）
 *   · Prompt 输出：**只有中 / 英两套**
 *   · 因此法/西/意/荷 的文案可以抓、可以算词频，但 C3 只能「跳过并说明未覆盖」，
 *     不能拿英文词表硬套 —— 那会给出一个看似通过、实际没判过的结论。
 *     （德语必须靠显式语种开关：拉丁字母单看字形会被判成 en。）
 */
export const LANG_SUPPORT = {
  promptOutput: ["zh", "en"],
  benefitWords: ["zh", "en", "de", "ja"],
  stopwords: ["en", "de", "fr", "es", "it", "nl", "ja"],
  /**
   * detectScript 的取值域。"other" = 认得出不是拉丁/汉字/假名/谚文（西里尔、希腊、泰文…），
   * 一律不猜具体语种 —— 猜错比不猜更糟。
   */
  scripts: ["zh", "en", "ja", "ko", "other"],
};

/**
 * 判别**书写系统**（比语种保守，只为回答"能不能套中文/英文词表"）。
 *
 * 🔴 三个刻意的取舍：
 *   ① 只要有假名就是日文。中文里不出现平假名/片假名，这条判据零误伤；
 *      **纯汉字的日文标题与中文无法区分**，仍按 zh 处理 —— 这是已知的、写明的边界。
 *   ② 谚文（韩文）单独认，别让它落进 "en"。
 *   ③ 西里尔/希腊等一律归 "other"，不猜语种。
 */
export function detectScript(text) {
  const s = String(text || "");
  const kana = (s.match(/[\u3040-\u30ff]/g) || []).length;
  const hangul = (s.match(/[\uac00-\ud7af\u1100-\u11ff]/g) || []).length;
  const cjk = (s.match(/[\u4e00-\u9fa5]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  const other = (s.match(/[\u0400-\u04ff\u0370-\u03ff\u0e00-\u0e7f]/g) || []).length;
  if (kana > 0) return "ja";
  if (hangul > 0) return "ko";
  // 🔴 三者都为 0（空串 / 纯标点 / 纯数字）时兜底 "zh"：
  //    这个工作台的使用者是中文用户，纯数字输入（"350ml"）不该被翻成英文模式。
  if (cjk === 0 && latin === 0) return other > 0 ? "other" : "zh";
  if (other > latin) return "other";
  return cjk > latin ? "zh" : "en";
}

/**
 * 判断这段文字该用**中文词表还是英文词表**。
 *
 * ⚠️ 契约是二元的（zh / en），只在 zh·en 两种文案下有意义。日语、韩语等会落到 "en"，
 *    那不是"判成英文"，而是"没有第三套词表可选"。需要知道具体语种请用 detectScript()，
 *    需要"没把握就别判"请用 detectScript() 然后跳过（C3 就是这么做的）。
 */
export function detectLang(text) {
  return detectScript(text) === "zh" ? "zh" : "en";
}

/**
 * 铁律 2 + 3：图型 → 产品占比 / 留白下限
 * 数字来自 SKILL.md 的「产品占比黄金区间」与「留白必须显式声明」两节。
 */
export const FIGURE_SPEC = {
  // 🔴 main 的数值来自**亚马逊官方**（85-100% 占幅），不是 SKILL.md 的构图口径。
  //    其余图型是"设计构图"数值（来自 SKILL.md 的产品占比黄金区间）。
  main: { label: "亚马逊合规首图", productPct: [85, 100], whitespacePct: 0, maxEmptyPct: 15 },
  hero: { label: "白底主图", productPct: [35, 40], whitespacePct: 45 },
  benefit: { label: "卖点副图", productPct: [25, 30], whitespacePct: 45 },
  scene: { label: "场景氛围图", productPct: [20, 25], whitespacePct: 50 },
  feedAd: { label: "信息流广告", productPct: [40, 40], whitespacePct: 45 },
  searchAd: { label: "搜索广告", productPct: [45, 45], whitespacePct: 45 },
  sku: { label: "SKU 多规格卡", productPct: [60, 70], whitespacePct: 30 },
  pdp: { label: "详情页信息图", productPct: [30, 40], whitespacePct: 48 },
};

/**
 * 模板 → 图型（FIGURE_SPEC 的 key）的自动映射。
 *
 * 🔴 为什么必须有这张表：编排层原来是这么写的 ——
 *      `figure = tpl.id === "hero-image" ? "hero" : tpl.id === "lifestyle-scene" ? "scene" : "benefit"`
 *    也就是说 **25 个模板里只有 2 个被真正认出来**，剩下 23 个全被压成 `benefit`（卖点副图 25-30%）。
 *    后果举例：`infographic`（信息图）本该走详情页口径，却按"卖点副图"算占比；
 *    `poster-banner`（促销海报）本该按信息流广告口径，也被压成卖点副图。
 *    选了模板却不认模板，等于选型白做 —— 这属于"自动匹配"没做全。
 *
 * 默认回落 `benefit`（与旧行为一致，保证不改动未列入模板的表现）。
 */
export const TEMPLATE_FIGURE = {
  // 主图位
  "hero-image": "hero",
  "flat-lay": "hero",
  "detail-macro": "hero",
  "multi-angle-grid": "hero",
  "multi-product": "hero",
  "model-showcase": "hero",
  // 场景位
  "lifestyle-scene": "scene",
  "ugc-style": "scene",
  "livestream": "scene",
  "storefront": "scene",
  "try-on-virtual": "scene",
  // 广告位
  "poster-banner": "feedAd",
  "social-media": "feedAd",
  "creative-concept": "feedAd",
  "sports-campaign": "feedAd",
  "seasonal-campaign": "feedAd",
  // 详情页 / 说明位
  "infographic": "pdp",
  "size-spec": "pdp",
  "exploded-view": "pdp",
  // 干净背景展示产品本体 —— 语义上贴着 hero（主图口径），不是 benefit（带卖点的副图）
  "ghost-mannequin": "hero",
  "packaging": "benefit",
  "before-after": "benefit",
  "magazine-editorial": "benefit",
  "luxury-atmospherics": "benefit",
  "device-mockup": "benefit",
};

/** 模板的默认图型（未列入上表时回落 benefit，与历史行为一致） */
export function figureForTemplate(templateId) {
  return TEMPLATE_FIGURE[templateId] || "benefit";
}

/** 铁律 5：平台预留空间 */
const PLATFORM_RESERVE =
  "Reserve a completely empty 200x100 px area at top center (marketplace price overlay zone) and keep the top-left 200x100 px area fully clear (logo zone).";

/* ───────────────────── 亚马逊主图的"官方法规层" ─────────────────────
 * 🔴 为什么单列一层：SKILL.md 的"产品占比 35-40% + 留白 45%"是**设计构图**口径，
 *    它描述的是副图 / A+ / 广告素材，**不是**亚马逊首图（main image）的口径。
 *    亚马逊首图的硬要求是「产品占画幅 85-100%、纯白背景 RGB(255,255,255)、
 *    不得出现文字/水印/logo/边框/道具/多件」。
 *    两者相差极大：35% 的首图会直接被判不合规，而 45% 留白 + 85% 产品 = 130%（算术上就矛盾）。
 *    所以必须把「图位」和「构图占比」分开：图位决定合规约束，构图只在非首图成立。
 *
 * 来源（2026-09 核对）：
 *   · Amazon Seller Central「产品图片要求」：纯白背景 RGB 255,255,255；
 *     产品占画幅 85%-100%；最长边 ≥1000px 才能开启放大镜（建议 1600+，上限 10000）；
 *     首图不得有文字/logo/水印/边框/促销语；只展示可购买内容，不放未含道具。
 *   · Amazon Seller Central 2026 年 AI 图片披露规则：若图片含**照片级写实 AI 人像**
 *     （全身/面部/手部等），A+ 上传时必须勾选「AI-generated」「AI-generated people」披露。
 */
export const AMAZON_MAIN_IMAGE = {
  productPct: [85, 100],
  background: "#FFFFFF",
  backgroundRgb: "RGB(255,255,255)",
  maxEmptyPct: 15,
  minLongSidePx: 1000,
  recommendLongSidePx: 1600,
  maxLongSidePx: 10000,
  rule:
    "Amazon main-image compliance (hard requirements): pure white background #FFFFFF (RGB 255,255,255) with no shadows, " +
    "gradients or background props; the product must occupy 85-100% of the frame and be fully visible without cropping; " +
    "no text, no typography, no logos, no badges, no watermarks, no borders, no promotional overlays; " +
    "show only the purchasable unit (no extra props or accessories not included in the order); " +
    "longest side at least 1000 px (1600 px+ recommended for zoom, 10000 px max).",
  disclosure:
    "If this image contains photorealistic AI-generated people (full body, face, hands), Amazon requires an AI-generated disclosure at upload time (A+ Content: check both \"AI-generated\" and \"AI-generated people\").",
  /**
   * 🆕 主图不得是 AI 生成/重绘的成品图。
   *
   * 🔴 这条的**证据强度低于上面几条**：上面每一条都能指到官方图片指南的原文，
   *    而「商品主图禁止 AI 生成」目前只拿到二手口径（平台真实性要求 + 主图须为摄影作品
   *    这两条是官方的，把它们合并推到"禁 AI"是推论）。所以它单独成一个字段，
   *    并在 sourceTier 里标明待核实 —— 不混进 rule，免得把"确定"和"待核实"写在同一句里。
   */
  mainImageNoAi:
    "Amazon main image (slot 1) must truthfully show the actual product that ships: do not use AI-generated, " +
    "fully re-rendered or 3D-rendered imagery as the main image, because the main image must be a professional " +
    "photograph of the real item rather than an illustration or a reconstruction. AI assistance limited to " +
    "retouching a real photograph (background cleanup, dust removal) is the only safe zone.",
  /**
   * 🆕 AI 生成图的元数据标记 —— 这是**文件层面**的事，不是 Prompt 层面的事。
   *
   * 写成 Prompt 没有意义（模型不会替你写 XMP），所以它只进 meta.deliveryChecklist，
   * 在简报里作为"交付前核对"出现。本项目**不做**自动写 EXIF：纯浏览器没有写文件权限，
   * 承诺"我帮你打好标"就是空头支票。
   */
  aiMetadata:
    "若成图由 AI 生成或 AI 合成，上传前给文件打标：IPTC `DigitalSourceType` = `trainedAlgorithmicMedia`" +
    "（XMP 里是 `Iptc4xmpExt:DigitalSourceType`），并保留/附加一份 C2PA 清单或 `XMP-xmpMM:History` 生成记录；" +
    "不要顺手清掉原有的相机/XMP 元数据。",
  /** 每条口径的取证强度。界面与文档都按这个说，不许把"待核实"讲成"官方规定"。 */
  sourceTier: {
    mainImageNoAi: "官方两条（主图须为摄影作品、图片须如实代表商品）合并推论；「禁 AI 生成」专项原文未取得 → 待核实",
    aiMetadata: "IPTC / C2PA 行业规范；亚马逊是否强校验未取得官方原文",
  },
};

/** 图位 → 适用口径。`main` 走亚马逊首图法规层，其余走设计构图口径。 */
export const SLOTS = {
  design: "设计构图（副图 / A+ / 广告素材）—— 允许文字、信息图、留白",
  main: "亚马逊首图（main image）—— 纯白底、85-100% 占幅、禁止任何文字与叠加",
  secondary: "亚马逊副图（slot 2-9）—— 允许场景、文字、尺寸图、信息图",
  aplus: "A+ 内容模块 —— 允许图文混排；文字对 COSMO 语义层有效，纯图模块无效",
};

/** 铁律 5 的平台变体：国内电商是价格浮层，亚马逊首图是"别放任何东西" */
export function platformReserve(platform = "domestic") {
  if (platform === "amazon-main") {
    return "Keep the entire frame free of any overlay, badge, border or text — Amazon main images must contain nothing except the product on pure white.";
  }
  return PLATFORM_RESERVE;
}

/** 铁律 6：3 层信息架构 */
export function infoArchitecture(headline, evidence = [], cta = "") {
  const h = String(headline || "").trim();
  const problems = [];
  if (h && h.length > 15) problems.push(`核心承诺 ${h.length} 字 > 15 字上限`);
  if (evidence.length > 3) problems.push(`关键证据 ${evidence.length} 个 > 3 个上限`);
  const c = String(cta || "").trim();
  if (c && c.length > 8) problems.push(`CTA ${c.length} 字 > 8 字上限`);
  return {
    headline: h,
    evidence: evidence.slice(0, 3),
    cta: c,
    problems,
    ok: problems.length === 0,
  };
}

/** 铁律 4：否定清单（按场景追加具体禁止项，不写笼统的"不要多余的"） */
const BASE_NEGATIVE = [
  "props not requested",
  "hands",
  "watermarks",
  "fake logos",
  "extra text",
  "decorative elements",
  "gradient backgrounds",
];
const NEGATIVE_BY_SCENE = {
  "ugc-style": ["professional studio lighting", "flawless smooth skin", "perfect symmetry", "AI-generated look"],
  livestream: ["fake UI overlays that look like a real broadcast", "unreadable gibberish text"],
  "social-media": ["stock-photo look", "over-polished retouching"],
  "model-showcase": ["distorted anatomy", "extra fingers", "plastic skin"],
  "detail-macro": ["dust", "scratches", "visible fingerprints"],
  infographic: ["dense body text", "illegible small copy", "columns of paragraph text"],
};

export function negativeConstraints(templateId, extra = []) {
  const list = [...BASE_NEGATIVE, ...(NEGATIVE_BY_SCENE[templateId] || []), ...extra];
  return `Do NOT add: ${[...new Set(list)].join(", ")}.`;
}

/** Anti-AI 技巧（UGC / 直播 / 社媒 / 模特场景必用） */
export const ANTI_AI = [
  "Shoot on an iPhone 14 Pro (visible phone-camera rendering)",
  "Keep visible imperfection: real pores, slight sensor noise, warm color shift, casually imperfect framing",
  "NOT professional photography, NOT AI-generated look, NOT retouched, NOT smoothed",
  "Slightly lived-in real environment: everyday objects, small messiness, water marks",
  "Kodak Portra 400 color feel",
];
const ANTI_AI_SCOPES = new Set(["ugc-style", "livestream", "social-media", "model-showcase", "storefront"]);

/* ───────────────────────── 镜头语言 ───────────────────────── */

export const ANGLES = [
  { key: "front34", label: "正面 3/4", text: "at a slight 3/4 angle showing the full front facade", use: "主图、首图" },
  { key: "topdown", label: "正上方俯视", text: "photographed directly from above at a 90-degree overhead angle", use: "布局、内部结构、平铺" },
  { key: "side90", label: "侧面 90°", text: "photographed from a clean 90-degree side profile", use: "深度、层次、侧面细节" },
  { key: "rear45", label: "后侧 45°", text: "photographed from behind at a 45-degree rear angle", use: "背面细节、尾部构造" },
  { key: "lowup", label: "仰视低角度", text: "photographed from a very low angle looking upward", use: "英雄镜头、气势感" },
  { key: "high45", label: "高角度俯视", text: "photographed from a high 45-degree angle looking down", use: "顶部、整体规模、桌面视角" },
];

export const SHOTS = [
  { key: "full", label: "全景", text: "full product visible", kind: "wide" },
  { key: "mid", label: "中景", text: "showing the featured section area", kind: "mid" },
  { key: "close", label: "特写", text: "tight zoom on the key detail", kind: "close" },
  { key: "macro", label: "微距", text: "extreme close-up macro shot, shallow depth of field", kind: "macro" },
  { key: "part", label: "局部", text: "close-up detail shot focusing on a single part", kind: "close" },
];

/**
 * 多角度分配：满足 SKILL.md 的五条约束
 *   1. 不连续 3 张同角度
 *   2. 全景 ≤ 40%
 *   3. 仰视/俯视各 ≥ 1
 *   4. 主图序列 ≥3 种角度（其中 1 张特写/微距）；详情页 ≥4 种（其中 2 张特写/微距）
 * 做法：确定性轮转而不是随机 —— 随机每次结果不同，无法回归测试。
 */
export function assignAngles(count, { kind = "hero" } = {}) {
  const needDistinct = kind === "pdp" ? 4 : 3;
  const needClose = kind === "pdp" ? 2 : 1;
  const wideBudget = Math.max(1, Math.floor(count * 0.4));

  // 角度轮转顺序：保证俯视/仰视一定出现，且同角度不连排
  const rotation = ["front34", "high45", "side90", "lowup", "topdown", "rear45", "front34", "high45", "side90"];
  const out = [];
  let wideUsed = 0;
  for (let i = 0; i < count; i++) {
    let angle = i < rotation.length ? rotation[i] : "side90";
    // 特写/微距位：第 2 张与（pdp 时）倒数第 2 张
    const closeSlots = kind === "pdp" ? [1, count - 2] : [1];
    let shot;
    if (closeSlots.includes(i)) {
      shot = i === 1 ? "macro" : "close";
    } else if (wideUsed < wideBudget) {
      shot = "full";
      wideUsed++;
    } else {
      shot = i % 2 === 0 ? "mid" : "close";
    }
    // 不连续 3 张同角度
    if (i >= 2 && out[i - 1].angle === angle && out[i - 2].angle === angle) {
      const alt = ANGLES.map((a) => a.key).find((k) => k !== angle && k !== out[i - 1].angle);
      angle = alt || angle;
    }
    out.push({ angle, shot });
  }
  const distinct = new Set(out.map((o) => o.angle)).size;
  const closeCount = out.filter((o) => o.shot === "macro" || o.shot === "close").length;
  return {
    slots: out,
    audit: {
      distinctAngles: distinct,
      needDistinct,
      closeShots: closeCount,
      needClose,
      wideRatio: +(wideUsed / count).toFixed(3),
      ok: distinct >= needDistinct && closeCount >= needClose && wideUsed / count <= 0.4,
    },
  };
}

/* ───────────────────────── 转化驱动力诊断 ───────────────────────── */

const DRIVER_KEYWORDS = {
  visual: ["好看", "质感", "颜值", "设计感", "礼物", "礼盒", "高级", "精致", "外观", "搭配", "审美", "beautiful", "premium design", "gift"],
  pain: ["难用", "费时", "麻烦", "漏", "痛", "伤", "易坏", "清理", "异味", "打结", "缠", "发霉", "掉色", "过敏", "堵塞", "反复", "损失", "风险", "解决", "防", "避免", "不再", "省时", "leak", "clog", "tangle", "irritation", "waste"],
  emotion: ["自信", "归属", "身份", "陪伴", "快乐", "治愈", "仪式感", "安全感", "成长", "亲子", "独处", "社交", "炫耀", "couple", "family", "confidence"],
};

export function diagnoseConversionDriver(text) {
  const t = String(text || "").toLowerCase();
  const score = { visual: 0, pain: 0, emotion: 0 };
  const hits = { visual: [], pain: [], emotion: [] };
  for (const [k, words] of Object.entries(DRIVER_KEYWORDS)) {
    for (const w of words) {
      if (t.includes(w.toLowerCase())) {
        score[k]++;
        hits[k].push(w);
      }
    }
  }
  const winner = Object.entries(score).sort((a, b) => b[1] - a[1])[0];
  const total = score.visual + score.pain + score.emotion;
  const driver = total === 0 ? "visual" : winner[0];
  const META = {
    visual: { label: "视觉驱动型", order: "一眼吸引力 → 质感细节 → 使用场景 → 对比 → 优惠/CTA" },
    pain: { label: "痛点驱动型", order: "痛点快照 → 解决机制 → 利益证明 → 信任画面 → 优惠+紧迫 CTA" },
    emotion: { label: "情绪价值驱动型", order: "情绪场景钩子 → 身份表达 → 产品作为实现方式 → 社交信号 → 情绪化 CTA" },
  };
  return {
    driver,
    label: META[driver].label,
    order: META[driver].order,
    scores: score,
    hits,
    confidence: total === 0 ? 0 : +(winner[1] / total).toFixed(2),
    reason: total === 0
      ? "没有命中任何驱动力关键词，默认按视觉驱动型处理（最保守的电商通用序列）"
      : `命中关键词：${hits[driver].join("、")}`,
  };
}

/* ───────────────────── 自动模板匹配（第二版：上下文感知） ───────────────────── */

/**
 * 别名层 —— 上游 25 个模板 JSON 是**别人的仓库**（ecom-details-image，MIT），
 * `tools/build-templates.mjs` 的铁律是"只消费不改写、不手抄不合并字段"，
 * 所以词表里的空洞只能在本层补。**本表加的是读法，不是数据。**
 *
 * 2026-09-29 实测出的两个真实空洞：
 *   ① **服装类词几乎为零**：`T恤 / 衣服 / tee / shirt / apparel / garment / clothing`
 *      在全部 25 个模板里 **0 命中**。于是"给这件 T 恤做图"被丢给 `hero-image`（白底主图），
 *      而 `ghost-mannequin`（隐形模特）才是服装类真正在用的常规打法。
 *   ② 词表只描述"图长什么样"，不描述"什么产品该配什么图" —— 那是上下文的事，见下面的亲和表。
 *
 * 权重：别名命中比 keyword 略重、比 trigger_phrase 略轻。
 * 🔴 只补**实测确认空缺**且**不与现有模板冲突**的词；每个词都要能被断言验证。
 */
export const TEMPLATE_ALIASES = {
  "hero-image": { zh: ["首图", "白底照"], en: ["main image"] },
  // ⬇️ 服装类：本次补的最大一块空洞
  "ghost-mannequin": {
    zh: ["t恤", "衣服", "上衣", "衬衫", "卫衣", "毛衣", "连衣裙", "半身裙", "外套", "裤子", "裙子", "成衣", "服装", "不露脸"],
    en: ["t-shirt", "tshirt", "tee", "shirt", "apparel", "garment", "clothing", "blouse", "hoodie", "sweater", "outfit", "wearable", "streetwear"],
  },
  "model-showcase": { zh: ["模特上身", "上身展示", "真人模特", "外模"], en: ["on-model"] },
  "try-on-virtual": { zh: ["虚拟试衣", "虚拟试穿", "换装", "试戴"], en: ["virtual try-on", "try-on"] },
  "social-media": { zh: ["种草图", "小红书图", "社交图"], en: ["instagram post"] },
  "ugc-style": { zh: ["买家晒图", "素人图"] },
};

/** 品类 → 该品类常用的图型（用于上下文加权，也是"无关键词时"的回落依据） */
export const CATEGORY_TEMPLATE_AFFINITY = {
  fashion: ["ghost-mannequin", "model-showcase", "flat-lay", "try-on-virtual"],
  jewelry: ["detail-macro", "luxury-atmospherics", "model-showcase"],
  beauty: ["detail-macro", "before-after", "lifestyle-scene"],
  electronics: ["device-mockup", "exploded-view", "infographic", "multi-angle-grid"],
  food: ["detail-macro", "packaging", "lifestyle-scene"],
  home: ["lifestyle-scene", "size-spec", "flat-lay"],
  pet: ["lifestyle-scene", "ugc-style", "before-after"],
  outdoor: ["lifestyle-scene", "sports-campaign", "multi-angle-grid"],
};

/** 转化驱动力 → 常用图型（次要权重：驱动是"这句话想解决什么"，不如品类具体） */
const DRIVER_TEMPLATE_AFFINITY = {
  pain: ["before-after", "infographic", "size-spec"],
  visual: ["luxury-atmospherics", "magazine-editorial", "hero-image"],
  emotion: ["lifestyle-scene", "ugc-style", "seasonal-campaign"],
};

/**
 * 手里有参考图（图生图）时，真正吃参考图的模板。
 * 🔴 `hero-image` **刻意不在内** —— 它是"从零画一张白底图"，把参考图当加分项会
 *    让每次上传参考图都反而更偏向白底主图，方向正好是反的。
 * 未列出的模板仍然可以图生图（`supports_image_reference` 决定），只是不加这份权重。
 */
const REFERENCE_FAVORED = new Set([
  "try-on-virtual", "lifestyle-scene", "ghost-mannequin", "model-showcase", "device-mockup", "multi-product",
]);

/**
 * 给单个模板打分。**纯函数**，无副作用 —— 便于自检直接断言中间结果。
 *
 * 返回两组互相独立的证据：
 *   termScore —— 词证据（上游 trigger_phrases / keywords + 本层别名）
 *   ctxScore  —— 上下文证据（品类 / 驱动 / 参考图）
 * 排序时 **termScore > 0 的一律排在 termScore === 0 之前**（见 matchTemplate 的排序 ①），
 * 所以上下文**永远不会推翻用户明说的词**，只在两种情况起作用：
 *   ① 词证据打平 → 用上下文做 tie-break；
 *   ② 完全没有词证据 → 上下文接管，这就是"多级回落"。
 */
export function scoreTemplate(tpl, lowerText, ctx = {}) {
  // ── ① 词证据 ──
  // 用 Map 按**精确词**去重：同一个词既在 keywords 又在别名表时取权重高的那个，
  // 否则"服装"这种两处都出现的词会被重复计分，分数虚高。
  const map = new Map();
  const add = (raw, kind, base) => {
    const kw = String(raw == null ? "" : raw).trim().toLowerCase();
    if (!kw) return;
    const idx = lowerText.indexOf(kw);
    if (idx < 0) return;
    const prev = map.get(kw);
    if (prev) {
      if (base > prev.base) { prev.base = base; prev.kind = kind; }
      return;
    }
    map.set(kw, { kind, base, len: kw.length, idx });
  };
  for (const k of tpl.trigger_phrases || []) add(k, "trigger_phrase", 6);
  for (const k of tpl.keywords || []) add(k, "keyword", 0);
  const ali = TEMPLATE_ALIASES[tpl.id];
  if (ali) {
    for (const k of ali.zh || []) add(k, "alias", 3);
    for (const k of ali.en || []) add(k, "alias", 3);
  }

  const terms = [...map.entries()].map(([term, v]) => ({ term, ...v }));
  // 主证据 = 分最高的那个词（越长越具体、权重越高越可信）
  // 次要证据 = 其余命中，每个 +1 且**封顶 +3** —— 不封顶会奖励"词多"，而词多往往是噪音
  terms.sort((a, b) =>
    (b.len + b.base) - (a.len + a.base) ||
    a.idx - b.idx ||
    Number(b.kind === "trigger_phrase") - Number(a.kind === "trigger_phrase"));
  const best = terms[0] || null;
  const support = Math.min(3, Math.max(0, terms.length - 1));
  const termScore = best ? best.len + best.base + support : 0;

  // ── ② 上下文证据 ──
  const signals = [];
  let ctxScore = 0;
  if (ctx.category && (CATEGORY_TEMPLATE_AFFINITY[ctx.category] || []).includes(tpl.id)) {
    ctxScore += 6;
    signals.push(`品类「${ctx.category}」的常用图型`);
  }
  if (ctx.driver && (DRIVER_TEMPLATE_AFFINITY[ctx.driver] || []).includes(tpl.id)) {
    ctxScore += 3;
    signals.push(`「${ctx.driver}」驱动常用图型`);
  }
  if (ctx.hasReference && REFERENCE_FAVORED.has(tpl.id)) {
    ctxScore += 3;
    signals.push("吃参考图（图生图）");
  }
  if (best) signals.unshift(`命中「${best.term}」(${best.kind})`);

  return {
    id: tpl.id,
    order: tpl.order,
    name: tpl.name,
    termScore,
    ctxScore,
    total: termScore + ctxScore,
    bestTerm: best ? best.term : null,
    bestKind: best ? best.kind : null,
    bestLen: best ? best.len : 0,
    // 🔴 bestBase 单独返回，**不能混进 total 去当主排序键** —— 见 matchTemplate 排序注释
    bestBase: best ? best.base : 0,
    // 没命中任何词时给一个"排在最后"的位置值，免得 tie-break 时被误判成"位置 0 最靠前"
    bestIdx: best ? best.idx : Number.MAX_SAFE_INTEGER,
    termCount: terms.length,
    signals,
  };
}

/**
 * 自动选模板。**默认就是自动的** —— 用户不需要先去模板库挑一个。
 *
 * 触发条件：每一轮对话都会跑一次（`runLocalTurn` 的第 ① 步），输入是当轮消息文本
 *           ＋ 同一轮已算出的上下文（品类 / 转化驱动力 / 是否带参考图）。
 *           没有"关闭自动"的开关；只有**显式指定**能覆盖它（用户真去模板库点了模板时）。
 *
 * 匹配规则与优先级（自上而下，先满足者胜）：
 *   ① 显式指定（explicitId）—— `score: Infinity`，一票通过。
 *   ② 词证据：`trigger_phrases`（权重 6）> 本层别名（3）> `keywords`（0）；
 *      同权重看词长，长词更具体；再同位看出现位置，靠前的更可能是主意图。
 *   ③ 上下文证据：品类亲和（+6）> 驱动亲和（+3）＝ 参考图加成（+3）。
 *   ④ 排序时 **termScore > 0 的一律优先于 termScore === 0** —— 上下文的定位是
 *      "补位"，不是"推翻"。用户明说"促销海报"时，品类是 fashion 也不会改判。
 *   ⑤ 全都没证据时按模板 order 升序 → 稳定回落 `01-hero-image`（白底主图是万能兜底）。
 *
 * 匹配不到合适模板时（没有任何词证据）：
 *   交给上下文，按品类/驱动选「该品类最常用的图型」——
 *   fashion → `ghost-mannequin`、electronics → `device-mockup`、pet → `lifestyle-scene` …
 *   连上下文也没有（例如纯乱码 "zzz qqq"）→ 回落 `01-hero-image`，
 *   并在 `reason` 里说明这是最终兜底，而不是假装匹配上了。
 *
 * 返回值里的 `candidates` 是并列候选（top 3），供简报提示"也可以考虑这几个"——
 * 自动匹配要**可审议**，不能是黑盒。
 *
 * @param {string} text
 * @param {string|{explicitId?:string, context?:{category?:string, driver?:string, hasReference?:boolean}}} explicitOrOptions
 *   ⚠️ 兼容旧签名：第二参数是**字符串**时当作 `explicitId`。
 */
export function matchTemplate(text, explicitOrOptions) {
  const opts = typeof explicitOrOptions === "string"
    ? { explicitId: explicitOrOptions }
    : (explicitOrOptions || {});
  const explicitId = opts.explicitId;
  const ctx = opts.context || {};

  if (explicitId && TEMPLATES[explicitId]) {
    return {
      id: explicitId,
      score: Infinity,
      source: "explicit",
      reason: "用户显式指定（覆盖自动匹配）",
      templateName: TEMPLATES[explicitId].name,
      signals: ["显式指定"],
      candidates: [],
      auto: false,
    };
  }

  const lower = String(text == null ? "" : text).toLowerCase();
  const scored = TEMPLATE_LIST.map((tpl) => scoreTemplate(tpl, lower, ctx));
  // 🔴 排序键的顺序**极其敏感**，别随手调 —— 第一版实现把权重(base)加进 total 当主排序键，
  //    结果「直播间场景图」被判成 `lifestyle-scene`（"场景图"是它的 trigger_phrase，+6 分了），
  //    而正确答案是 `livestream`（"直播间"在句首，用户的主意图）。
  //    教训：**词长 > 位置 > 词权重**，词权重只能做同位决胜 —— 这与原实现定下的语义一致。
  scored.sort((a, b) => {
    // ① 用户明说的词 > 我推断的上下文（上下文永远不能推翻词证据）
    const ah = a.termScore > 0, bh = b.termScore > 0;
    if (ah !== bh) return ah ? -1 : 1;
    // ② 主证据词长 —— 越长越具体（"模特上身"比"模特"更明确）
    if (b.bestLen !== a.bestLen) return b.bestLen - a.bestLen;
    // ③ 出现位置 —— 越靠前越可能是主意图（中文意图通常头置）
    if (a.bestIdx !== b.bestIdx) return a.bestIdx - b.bestIdx;
    // ④ 词权重 —— trigger_phrase > alias > keyword，**仅在同长同位时决胜**
    if (b.bestBase !== a.bestBase) return b.bestBase - a.bestBase;
    // ⑤ 到这里才轮到上下文加成与次要证据（无词命中时全靠这一步产生"多级回落"）
    if (b.total !== a.total) return b.total - a.total;
    // ⑥ 最后按 order —— 保证"毫无证据"时稳定落到 01-hero-image
    return String(a.order).localeCompare(String(b.order));
  });

  const top = scored[0];
  const source = top.termScore > 0 ? "keyword" : top.ctxScore > 0 ? "context" : "fallback";
  const ctxSignals = top.signals.filter((s) => !s.startsWith("命中"));

  let reason;
  if (source === "keyword") {
    reason = `命中「${top.bestTerm}」（${top.bestKind}，长度 ${top.bestLen}，位置 ${top.bestIdx}）` +
      (ctxSignals.length ? `；另有上下文加成：${ctxSignals.join("、")}` : "");
  } else if (source === "context") {
    reason = `这句话里没有模板关键词，按上下文推断：${ctxSignals.join("、") || "（无）"}`;
  } else {
    reason = "无任何模板关键词、也无上下文线索，按 SKILL.md 规则回落 01-hero-image（白底主图是万能兜底）";
  }

  // 并列候选：只保留真的得了分的，且不含第一名自己
  const candidates = scored
    .slice(1, 4)
    .filter((s) => s.total > 0)
    .map((s) => ({ id: s.id, name: s.name, score: s.total, matched: s.bestTerm, why: s.signals.join("｜") }));

  return {
    id: top.id,
    score: top.total,
    reason,
    source,
    matched: top.bestTerm,
    templateName: top.name,
    signals: top.signals,
    candidates,
    auto: true,
  };
}

/** 品类判断（决定套用 category_tips） */
const CATEGORY_WORDS = {
  beauty: ["护肤", "精华", "面霜", "口红", "面膜", "洗面奶", "化妆品", "美妆", "skincare", "serum", "cream", "makeup"],
  electronics: ["耳机", "充电", "蓝牙", "音箱", "键盘", "鼠标", "手机", "电脑", "摄像头", "earbud", "charger", "speaker", "keyboard", "camera"],
  /* 🔴 食品词必须写**具体形态**，不能只写"咖啡 / 茶"（2026-12-07 修）。
   *    缺陷：`咖啡` 与 `杯` 同时命中时是平票，按对象顺序 food 先赢 ——
   *    「陶瓷咖啡杯」被判成**食品**，category_tips 变成「细节微距 + 礼盒包装」，
   *    P6 还会套上食品专属的健康声明词表。杯子是器皿，不是食物。
   *    改成「咖啡豆 / 咖啡粉 / 茶叶 / 茶包」：既保住真食品，又不让器皿被误吞。 */
  food: ["咖啡豆", "咖啡粉", "速溶咖啡", "茶叶", "茶包", "零食", "食品", "坚果", "调味", "饮料", "coffee bean", "ground coffee", "tea bag", "snack", "food", "sauce"],
  fashion: ["衬衫", "连衣裙", "外套", "T恤", "裤", "鞋", "包", "帽", "shirt", "dress", "jacket", "shoes", "bag"],
  home: ["家居", "收纳", "厨房", "杯", "壶", "盘", "锅", "枕", "灯", "清洁", "咖啡机", "home", "kitchen", "storage", "cup", "lamp"],
  jewelry: ["项链", "耳环", "戒指", "手链", "首饰", "宝石", "necklace", "earring", "ring", "bracelet", "jewelry"],
  pet: ["宠物", "猫", "狗", "猫砂", "牵引", "pet", "cat", "dog", "litter", "harness"],
  outdoor: ["户外", "露营", "登山", "帐篷", "背包", "outdoor", "camping", "hiking", "tent"],
};
export function detectCategory(text) {
  const t = String(text || "").toLowerCase();
  const hits = [];
  for (const [cat, words] of Object.entries(CATEGORY_WORDS)) {
    for (const w of words) if (t.includes(w.toLowerCase())) hits.push({ cat, w });
  }
  if (!hits.length) return { category: null, reason: "未识别出品类，跳过 category_tips", fragility: fragilityOf(null) };
  const count = {};
  for (const h of hits) count[h.cat] = (count[h.cat] || 0) + 1;
  const category = Object.entries(count).sort((a, b) => b[1] - a[1])[0][0];
  return { category, reason: `命中品类词：${hits.filter((h) => h.cat === category).map((h) => h.w).join("、")}`, fragility: fragilityOf(category) };
}

/* ─────────────── 从一句话里抠出「产品主体」 ───────────────
 * 为什么值得单独写一段、而不是 `replace` 一把梭：
 * 主体会被拼进每一张图的 Prompt（"Subject and scene: ___"），抽脏了 14 张图全脏。
 * 之前用一串顺序 replace，会把 "帮我给这款宠物自动喂食器做一整套主图和详情页，走痛点驱动"
 * 抽成 "给这款宠物自动喂食器一整套和，走痛点驱动" —— 连风格指令都被当成了产品名。
 * 现在的做法是三步：先从句里挑出「不是风格指令」的那一句 → 再切掉图类型之后的部分 → 最后剥噪声前后缀。
 */

/** 图类型 / 平台词：出现在它之后的内容都不属于产品名 */
const IMG_TOKEN = /(白底主图|白底图|主图|详情页|A\+|信息图|场景图|氛围图|社媒图|小红书图|小红书|TikTok图|买家秀|爆炸图|包装图|平铺图|微距图|细节图|多角度图|海报|banner|图片|图(?![一-龥]))/i;

/**
 * 🔴 英文图类型词。
 * 跨境场景里用户**大量直接写英文**（"make a product photo for wireless earbuds"），
 * 而原来整套抽取逻辑（IMG_TOKEN / STYLE_CLAUSE / NOISE_*）**全是中文模式**：
 * 英文指令词不在噪声表里 → 整句话被当成产品名。
 * 这直接导致产品位写着 "make me a product photo for wireless bluetooth earbuds"。
 */
const IMG_TOKEN_EN = /\b(white ?background|main image|hero image|product photo|product shot|product image|lifestyle (?:photo|shot|image)|detail page|listing image|infographic|poster|banner|mockup|render|picture|image|photo|shot)\b/i;

/**
 * 🔴 英文语序陷阱："a product photo **of / for** X" —— 产品在**图类型之后**。
 * 中文习惯是「X + 图类型」，直接沿用 `slice(0, 图类型位置)` 会把产品名整段切掉。
 * 所以必须**先**识别 of/for 结构，取后半段当候选。
 */
const IMG_FOR_OF = /(?:photos?|images?|pictures?|shots?|renders?|visuals?|mockups?)\s+(?:of|for)\s+(.+)$/i;

/** 风格 / 驱动 / 规格指令从句的识别词（命中即认为这句不是产品名） */
const STYLE_CLAUSE = /(痛点|情绪|视觉|风格|调性|氛围|高级|简约|ins风|北欧|日系|复古|科技感|促销|节日|圣诞|黑五|Prime|大促|走.{0,6}驱动|驱动型|对比|偏冷|偏暖|干净|留白|主色|配色|色值|色号|色卡|色系|色调)/i;
/**
 * 英文风格从句。
 * ⚠️ 刻意**不收** `tech` / `clean` 这类词 —— 它们太容易出现在正常品名里
 * （"Tech Organizer" / "Clean Brush"），收进来会把产品名当风格句过滤掉。
 */
const STYLE_CLAUSE_EN = /\b(pain[- ]?point|visual|emotional|emotion|aesthetic|style|vibe|mood|premium|luxury|minimal(?:ist)?|scandinavian|nordic|japandi|vintage|retro|sale|promo|christmas|black friday|prime day|driven|moody|vibrant)\b/i;

/** 噪声：反复剥到不再变化为止（`+` 让相邻噪声一次剥干净）
 *  🔴 顺序敏感：必须先剥「给/把」再剥「我」。
 *     否则 "给我们的硅胶婴儿餐盘" 会被 `给我` 抢先吃掉，剩成 "们的硅胶婴儿餐盘"（踩过）。
 *     去掉裸 `给我`，改成 给→我 两轮剥，`我们的` 也就能整体剥掉。
 */
const NOISE_LEAD = [
  /^(?:帮我|帮忙|请|麻烦|我想|我要|我需要|可以|能不能|可不可以|你好|你|下|然后|接着)+/,
  /^(?:给|把|对|用|按照|按|基于|参考|针对|为)+/,
  /^(?:这款|这个|这一款|这|一款|一个|一种|一张|这张|这种|我们的|我们|我的|我家|本款|该款|这款产品|产品|此款|此|那款|那个|我|们)+/,
  /^(?:是|就是|为|叫做|叫|有)+/,
  /**
   * 🔴 刻意**不收** `拍` 与 `画`：它们太容易是品名的第一个字
   *    （"拍立得相机" 会被剥成 "立得相机"、"画框" 会被剥成 "框" 然后判成无产品 ——
   *    2026-12-07 真实图生图实测撞见）。这两个动词作为**句首指令**时，
   *    后面几乎总跟量词，交给 `INLINE_CMD` / `NOISE_QUANT_TAIL` 处理即可。
   */
  /^(?:做|生成|设计|制作|搞|弄|写|输出|来|出|要|需要|重新|再)+/,
];
/**
 * 英文前导指令词（顺序同理：先剥长短语，再剥冠词/介词）
 * 🔴 组后必须带 `\b`：否则 "do" 会把 "dog harness" 啃成 "g harness"、
 *    "the" 会把 "theory book" 啃成 "ory book"（踩过）。
 */
const NOISE_LEAD_EN = [
  /^(?:please|pls|hey|hi|hello|can you|could you|would you|i'?d like|i would like|i want|i need|help me|give me|show me|make me|come up with|generate|create|design|draw|render|produce|build|make|do)+\b[\s,]*/i,
  /^(?:a|an|the|some|one|of|for|about|with|on|to|in|my|our|your|its)+\b[\s,]*/i,
  /^(?:product|item|listing|ecommerce|e-?commerce|amazon|shop|store)+\b[\s,]*/i,
];
/** 尾部动词（"…餐盘出一套"剥完量词后会剩个"出"） */
const NOISE_VERB_TAIL = /(?:做|生成|设计|画|制作|搞|弄|写|输出|出|拍|来|再|重新|要|需要)+$/;
/** 尾部营销形容词（"…做一张爆款主图" 会剩个 "爆款"） */
const NOISE_ADJ_TAIL = /(?:爆款|爆品|热销|新款|大牌|高级感|高级|质感|大片感|大片|氛围感|简约|精品|同款|吸睛|亮眼|带感)+$/;
/** 尾部量词短语（"…做一整套" / "…出 3 张"） */
const NOISE_QUANT_TAIL = /(?:做|生成|设计|画|制作|搞|弄|写|输出|拍|来|再|重新)?(?:一|两|三|四|五|六|几|\d+)?(?:整|全)?(?:套|张|个|份|组|版)(?=$)/;
/**
 * 🔴 句子**中间**的「动词 + 量词」（不是句尾）。
 *    实测：`给这款宠物饮水机生成一张居家客厅场景图` 截到「场景图」后，
 *    剩 "…宠物饮水机生成一张居家客厅"，尾部规则只认句尾 → 剥不掉 → 主体被污染。
 *    ⚠️ 动词后必须跟量词，否则会误伤 "拍立得" / "画框" 这类正常品名。
 */
const INLINE_CMD = /(?:生成|制作|设计|输出|画|做|拍)(?:一|两|三|四|五|六|几|\d+)?(?:整|全)?(?:套|张|个|份|组|版)/;
/**
 * 🔴 尾部平台/渠道词（"…做一套**亚马逊**主图"）。
 *    没有这条时：截到「主图」之后剩下 "陶瓷咖啡杯做一套亚马逊"，
 *    量词不在句尾 → NOISE_QUANT_TAIL 匹配不到 → 主体被抽成
 *    "陶瓷咖啡杯做一套亚马逊"（2026-12-07 在 Agent 真跑里撞见）。
 *    剥掉平台词之后量词回到句尾，下一轮循环自然把 "做一套" 也剥干净。
 *    ⚠️ 只收渠道/平台名，不收"跨境/电商"这类可能是品名一部分的词。
 */
const NOISE_PLATFORM_TAIL = /(?:亚马逊|amazon|淘宝|天猫|京东|拼多多|独立站|listing|A\+)\s*$/i;
/** 英文尾部收尾语 —— ⚠️ 刻意不收 set/pack/bundle：它们是正常品名（"gift set" / "3-pack"） */
const NOISE_VERB_TAIL_EN = /(?:\b(?:for me|please|thanks|asap|right now|directly|now|images?|photos?|pictures?|shots?|renders?)\b[\s,]*)+$/i;
const NOISE_ADJ_TAIL_EN = /(?:\b(?:premium|high[- ]end|luxury|viral|best[- ]selling|trendy|aesthetic)\b[\s,]*)+$/i;
const NOISE_QUANT_TAIL_EN = /(?:\b(?:a|one|two|three|four|five|six|\d+)?\s?(?:full|whole|complete|entire)?\s?(?:sets?|bundles?)\b)$/i;
const NOISE_EDGE = /^[的，,。.、:：;；!！?？\s"'“”‘’「」【】()（）]+|[的，,。.、:：;；!！?？\s"'“”‘’「」【】()（）]+$/g;

/** 以「风格副词 + 风格词」开头的从句 = 纯风格指令（"走视觉驱动" / "要高级感"），不是产品名 */
const STYLE_ONLY_LEAD = /^(?:走|要|偏|偏向|用|更|保持|按|做成)/;
const STYLE_ONLY_LEAD_EN = /^(?:go|goes|use|used|make it|keep it|be|with a|in a|in an|using)\b/i;

/**
 * 🔴 用于「整句是否只有图类型词」的**严格版** token（去掉裸 `图`）。
 * 裸 `图` 只该用来**截断**（"…产品图"），不能用来判空 ——
 * 否则 "图钉"/"图书架" 这类品名会被自己的第一个字误判成无产品。
 */
const IMG_TOKEN_STRICT = /(白底主图|白底图|主图|详情页|A\+|信息图|场景图|氛围图|社媒图|小红书图|小红书|TikTok图|买家秀|爆炸图|包装图|平铺图|微距图|细节图|多角度图|海报|图片|banner)/i;

/** 图类型前置标签（"主图：X" / "main image: X"）—— 切标签而不是整体丢弃 */
const LABEL_ZH = /^[^：:]{0,8}(?:主图|详情页|场景图|氛围图|信息图|爆炸图|包装图|平铺图|微距图|海报)\s*[：:]\s*/;
const LABEL_EN = /^[a-z ]{0,24}?\b(?:main image|hero image|product photo|product image|product shot|detail page|banner|poster)\b\s*[:：-]\s*/i;

/** 噪声剥离 + 判定。`truncated` 表示这段是被「图类型」截断过的（残渣需额外检查） */
function cleanCore(input, truncated) {
  let s = String(input || "");
  // 🔴 `orig` 是噪声剥离**之前**的原文。
  //    纯风格句判定必须看原文 —— 尾部形容词会被 NOISE_ADJ_TAIL_EN 先剥掉，
  //    "go premium" 剥完只剩 "go"、"make it look premium" 只剩 "it look"，就再也认不出来了（踩过）。
  const orig = s;
  for (let i = 0; i < 8; i++) {
    const before = s;
    for (const re of NOISE_LEAD) s = s.replace(re, "");
    for (const re of NOISE_LEAD_EN) s = s.replace(re, "");
    s = s.replace(NOISE_VERB_TAIL, "").replace(NOISE_ADJ_TAIL, "").replace(NOISE_QUANT_TAIL, "").replace(NOISE_PLATFORM_TAIL, "");
    s = s.replace(NOISE_VERB_TAIL_EN, "").replace(NOISE_ADJ_TAIL_EN, "").replace(NOISE_QUANT_TAIL_EN, "");
    s = s.replace(NOISE_EDGE, "").trim();
    if (s === before) break;
  }
  s = s.replace(NOISE_EDGE, "").trim();

  // 🔴 少于 2 个字符 = 抽取失败（"出" / "一张" 这种不是产品名）。
  //    宁可返回空、由调用方兜底，也不要把半截垃圾拼进 14 张图的 Prompt。
  if (s.length < 2) return "";

  // 纯风格指令从句（"走视觉驱动" / "go premium"）—— 收窄判定：必须以风格副词起头 + 含风格词。
  // 收窄是为了不误杀带风格词的品名（如"氛围灯"）。
  // ⚠️ 用 `orig`（剥噪声前）判，不能用剥完的 `s`。
  if (STYLE_ONLY_LEAD.test(orig) && STYLE_CLAUSE.test(orig)) return "";
  if (STYLE_ONLY_LEAD_EN.test(orig) && STYLE_CLAUSE_EN.test(orig)) return "";

  // 🔴 被图类型截过 → 再检查剩下的残渣是不是纯风格/数量词。
  //    用来挡 "做一张促销海报 banner，走视觉驱动" 这类**根本没有产品名**的输入
  //    （截完剩 "一张促销"，看着像主体，其实是残渣）。
  //    只在「截过」时才判，避免误杀本身带风格词的品名（如"氛围灯"）。
  if (truncated) {
    const residue = s
      .replace(/[的了和与及、，,。.\s]/g, "")
      .replace(/(?:一|两|三|四|五|六|几|\d+)/g, "")
      .replace(/(?:整|全|张|个|套|份|组|版)/g, "")
      .replace(new RegExp(STYLE_CLAUSE.source.replace(/^\/|\/i$/g, ""), "gi"), "")
      .replace(new RegExp(STYLE_CLAUSE_EN.source.replace(/^\/|\/i$/g, ""), "gi"), "");
    if (residue.length < 2) return "";
  }
  return s;
}

/** 把单个从句清洗成候选主体；洗不出有意义的东西就返回 "" */
function cleanCandidate(clause) {
  let s = String(clause || "");

  // ① 英文 of/for 语序优先：「a product photo for wireless earbuds」→ 取后半段
  const fo = IMG_FOR_OF.exec(s);
  if (fo) return cleanCore(fo[1], false);

  // ② 🔴 整句除图类型词外别无他物（"hero image" / "主图" / "make me a product photo"）
  //    → 这是**没有产品名**，必须在这里判掉。
  //    否则尾部那个 "image" 会被 NOISE_VERB_TAIL_EN 当收尾语吃掉，残下 "hero" 冒充主体（踩过）。
  const g = (re) => new RegExp(re.source, re.flags.replace("i", "") + "gi");
  const noImg = s.replace(g(IMG_TOKEN_STRICT), " ").replace(g(IMG_TOKEN_EN), " ");
  if (!cleanCore(noImg, false)) return "";

  // ③ 「产品名 + 图类型」语序：切掉图类型之后的部分
  const m = s.match(IMG_TOKEN) || s.match(IMG_TOKEN_EN);
  const truncated = !!(m && m.index > 0);
  if (truncated) s = s.slice(0, m.index);

  // ③b 🔴 截断后仍夹着「动词 + 量词」时，从这里再切一刀。
  //     实测（2026-12-07 真实图生图）："给这款宠物饮水机生成一张居家客厅场景图"
  //     截到「场景图」后剩 "给这款宠物饮水机生成一张居家客厅"，
  //     尾部动词规则只在**句尾**生效，中间夹着的"生成一张"剥不掉 →
  //     主体变成 "宠物饮水机生成一张居家客厅"，被拼进每一张图的 Prompt。
  //     ⚠️ 必须要求**动词后跟量词**：裸动词会误伤 "拍立得" / "画框" 这类正常品名。
  const inline = INLINE_CMD.exec(s);
  if (inline && inline.index >= 2) {
    // 🔴 只在"切完左边还剩产品"时才切。
    //    "给我做一张 350ml 陶瓷咖啡杯的" 里动词在**产品之前**，
    //    一刀切下去只剩"给我"→ 主体被判成空（踩过：350ml 陶瓷咖啡杯 变成 ""）。
    const head = cleanCore(s.slice(0, inline.index), truncated);
    if (head) s = s.slice(0, inline.index);
  }

  // ④ 图类型在开头（"主图：X" / "main image: X"）→ 切前导标签，而不是整体丢弃
  s = s.replace(LABEL_ZH, "").replace(LABEL_EN, "");

  return cleanCore(s, truncated);
}

/**
 * 抽出产品主体。
 * 🔴 逐句尝试（不是只挑一句就定案）："帮我出一张白底主图，产品是无线蓝牙耳机" 里
 *    前半句洗完是空的，必须能退到后半句。全部失败返回 ""，由调用方给占位符。
 * 🔴 **按原句顺序试，不按长度排序**（2026-12-07 修）：中文习惯把产品名说在前面，
 *    而"主色 #1A3A2E 与 #E8D5B7"这类从句往往更长 —— 按长度排序会让**颜色从句抢走主语**，
 *    产品名整个消失，14 张图的 Prompt 全部丢掉产品（"陶瓷咖啡杯，主色 #1A3A2E 与 #E8D5B7"
 *    曾抽成"主色 #1A3A2E 与 #E8D5B7"）。顺序试失败再退回长度降序，兼容"前半句是废话"的写法。
 */
export function extractSubject(message) {
  const raw = String(message || "").trim();
  if (!raw) return "";

  const clauses = raw.split(/[，,。.；;！!？?\n]+/).map((s) => s.trim()).filter(Boolean);
  const plain = clauses.filter((c) => !STYLE_CLAUSE.test(c) && !STYLE_CLAUSE_EN.test(c));
  // 原句顺序优先；plain 全空（整句都是风格指令）时退回原句本身
  const first = plain.length ? plain : clauses;
  // 兜底顺序：长度降序（"前半句洗空了"这类必须能退到后面更长的从句）
  const queue = [...first, ...[...first].sort((a, b) => b.length - a.length)];

  let primary = "";
  let primaryClause = "";
  for (const c of queue) {
    const got = cleanCandidate(c);
    if (got) { primary = got; primaryClause = c; break; }
  }
  // 纯风格指令（"做一张促销海报，走视觉驱动"）没有产品名 → 返回空，让调用方兜底
  if (!primary) return "";

  // 🔴 颜色从句不参与"选主语"，但必须补回主体里 —— 否则用户说的"奶油色 米白 燕麦色"
  //    整段丢失，Prompt 的色板就只能吃 Style Lock 的默认值。
  //    判据复用 hexify（色词→hex 的同一张表），外加显式 hex，避免再维护第二份颜色表。
  //    ⚠️ 必须先 `cleanExtra` 再判色：直接拿原句判，"帮我出一张**白**底主图"里的"白"
  //    会被当成颜色词，把整句图类型指令补进主体（踩过）。
  const extras = clauses
    .filter((c) => c !== primaryClause)
    .map((c) => cleanExtra(c))
    .filter((c) => c && (hexify(c).applied.length > 0 || /#[0-9A-Fa-f]{6}/.test(c)))
    .slice(0, 2);

  return [primary, ...extras].join("，").slice(0, 120);
}

/** 颜色从句的清洗：切掉图类型之后的部分 + 剥前导指令词（"奶油色 米白 燕麦色 场景图" → "奶油色 米白 燕麦色"） */
function cleanExtra(clause) {
  let s = String(clause || "");
  const m = s.match(IMG_TOKEN) || s.match(IMG_TOKEN_EN);
  if (m && m.index > 0) s = s.slice(0, m.index);
  s = s.replace(LABEL_ZH, "").replace(LABEL_EN, "");
  for (let i = 0; i < 4; i++) {
    const before = s;
    for (const re of NOISE_LEAD) s = s.replace(re, "");
    s = s.replace(NOISE_EDGE, "").trim();
    if (s === before) break;
  }
  return s.trim();
}

/**
 * 图生图的「场景描述」单一实现。
 *
 * 🔴 为什么必须收成一处：之前这条链在两个地方各写了一遍 ——
 *    server.mjs 用 `String(vision.raw).slice(0, 600)`，
 *    orchestrator 用 `vision?.analysis?.summary || extractSubject(message) || "new environment"`。
 *    两份实现的**优先级不同**（服务端先用 raw、浏览器端先用 summary），
 *    于是同一张参考图在服务端与浏览器端会得到不同的场景描述 —— 界面说不清差异从哪来。
 *    现在只有这一份实现：服务端与浏览器端调用它，得到同一个结果。
 *
 * 优先级（先到先得）：
 *   1. visionAnalysis.summary —— 识图模型给出的结构化场景描述，信息量最大；
 *   2. visionRaw 截断 600 字 —— **仅在 analysis 缺失时**才用（服务端旧路径就是这个口径，
 *      保留它才能让服务端换成调用本函数后 Prompt 不变）；
 *   3. extractSubject(message) —— 都没有时，至少从用户自己的话里拿到产品名；
 *   4. "new environment" —— 什么都不剩时的占位符。
 *
 * ⚠️ server.mjs:2032 目前仍是第二实现（`String(vision.raw).slice(0,600)`）。
 *    本函数落地后应由服务端改为调用它 —— 本批不改 server.mjs（第二批接线）。
 */
export function buildImg2ImgScene({ visionRaw, visionAnalysis, message } = {}) {
  const summary = String(visionAnalysis?.summary || "").trim();
  if (summary) return summary;
  // 🔴 analysis 缺失（含解析失败）时，raw 顶替 analysis 的位置 —— 不是垫底。
  //    因为服务端聊天路径只存 raw（没有 analysis），若把 raw 排到最后，
  //    服务端换成调用本函数后场景描述会从「识图原文」退化成「产品名」，Prompt 质量下降。
  //    "缺失"含两种形态：字段没给，或给了但是**空对象**（上游解析失败会返回 {}）——
  //    空对象里没有任何信息，当它不存在处理，raw 才顶得上。
  const analysisMissing = !visionAnalysis || Object.keys(visionAnalysis).length === 0;
  if (analysisMissing) {
    const raw = String(visionRaw || "").trim();
    if (raw) return raw.slice(0, 600);
  }
  const subject = extractSubject(message);
  // 🆕 没有识图时，场景词往往就写在用户那句里（"…生成一张**居家客厅**场景图"）。
  //    只退到产品名会让 Prompt 变成 "New scene and styling: 宠物饮水机" —— 那不是场景。
  //    （2026-12-07 真实图生图实测撞见：识图 429 → 场景描述退化成产品名。）
  const sceneWords = extractSceneWords(message, subject);
  if (sceneWords) return sceneWords;
  if (subject) return subject;
  return "new environment";
}

/**
 * 从用户原话里抠「场景词」：去掉产品名、去掉指令动词与量词、去掉图类型词，剩下的就是场景。
 * 抠不出（剩余不足 2 字）返回空串，由调用方退到产品名。
 *
 * 例：`给这款宠物饮水机生成一张居家客厅场景图` → `居家客厅`
 */
export function extractSceneWords(message, subject = "") {
  const raw = String(message || "").trim();
  if (!raw) return "";
  // 只看含图类型词的那一句；没有就退第一句
  const clauses = raw.split(/[，,。.；;！!？?\n]+/).map((s) => s.trim()).filter(Boolean);
  let line = clauses.find((c) => IMG_TOKEN.test(c) || IMG_TOKEN_EN.test(c)) || clauses[0] || "";
  // 切掉图类型之后的部分
  const m = line.match(IMG_TOKEN) || line.match(IMG_TOKEN_EN);
  if (m && m.index > 0) line = line.slice(0, m.index);
  // 去产品名（只去掉真正出现的那一段，不做模糊匹配）
  if (subject) {
    const core = String(subject).split("，")[0];
    if (core && line.includes(core)) line = line.replace(core, " ");
  }
  // 去指令动词 + 量词 + 前导噪声
  line = line.replace(INLINE_CMD, " ");
  for (const re of NOISE_LEAD) line = line.replace(re, "");
  line = line.replace(NOISE_QUANT_TAIL, "").replace(NOISE_VERB_TAIL, "");
  line = line.replace(/^(?:的|在|于|放到|放在|摆到|摆在|置于|用于)+/, "").trim();
  line = line.replace(/[的，,。.、:：;；!！?？\s]+$/g, "").trim();
  return line.length >= 2 ? line.slice(0, 60) : "";
}

/* ───────────────────────── 铁律 1：颜色规范化 ───────────────────────── */

/**
 * 铁律 1 执行器。
 *
 * 返回三样东西：
 *   text         —— 替换后的文本
 *   applied      —— 实际替换出的 hex 列表（用于简报里"hex 替换 ×N 处"）
 *   unrecognized —— 🔴 识别到"像颜色但没法映射"的词
 *
 * 为什么要有 unrecognized：静默跳过等于让铁律 1 悄悄失效。
 * 用户写"莫兰迪色系"，表里没有，如果什么都不说，他以为已经合规了。
 */
export function hexify(text) {
  let out = String(text || "");
  const applied = [];
  const globalize = (re) => new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");

  for (const [re, hex] of COLOR_WORDS) {
    // 用 global 副本：一段描述里同一个色词可能要换多处
    // （"深灰炭黑文字" 只换第一处就是漏网）。不直接给表里的正则加 g，
    // 是为了避免 test/lastIndex 在被反复调用时留下状态。
    const g = globalize(re);
    const hits = out.match(g);
    if (!hits) continue;
    for (let i = 0; i < hits.length; i++) applied.push(hex);
    out = out.replace(g, hex);
  }

  const unrecognized = [];
  for (const [re, label] of COLOR_CONCEPTS) {
    if (globalize(re).test(out) && !unrecognized.includes(label)) unrecognized.push(label);
  }
  // 原始文本里已经写了的 hex 不算"未识别"，但要在 applied 之外单独标出来
  const preExistingHex = (String(text || "").match(/#[0-9A-Fa-f]{6}/g) || []).length;

  return { text: out, applied, unrecognized, preExistingHex };
}

/* ───────────────────────── Campaign Style Lock ───────────────────────── */

export const DEFAULT_STYLE_LOCK =
  "Campaign Style Lock: consistent premium ecommerce visual system across the entire image set; " +
  "fixed palette of clean off-white background (#FAF7F2), deep charcoal text (#2D2D2D), one product-matched accent color, " +
  "and one soft secondary accent; neutral-cool studio lighting; modern geometric sans-serif headline placeholders only; " +
  "consistent rounded rectangular info labels; consistent thin-line icon style; clean high-end product photography " +
  "mixed with minimal infographic elements; stable product scale and placement; generous whitespace; " +
  "no color palette changes, no mixed fonts, no random backgrounds, no inconsistent lighting, no mismatched icon styles.";

export const STYLE_LOCK_DIMENSIONS = [
  "视觉方向", "固定色板（2-3 主色 + 1 强调色）", "冷暖调", "字体系统", "背景系统",
  "光线系统", "布局系统", "图标/插画系统", "产品呈现规则", "禁止漂移项",
];

export function buildStyleLock({ direction, background, textColor, accent, temperature, font, lighting, layout, icon, drift = [] } = {}) {
  const d = {
    direction: direction || "premium cross-border ecommerce",
    background: background || HEX.offWhite,
    textColor: textColor || HEX.deepCharcoal,
    accent: accent || HEX.deepGreen,
    temperature: temperature || "neutral-cool",
    font: font || "modern geometric sans-serif",
    lighting: lighting || "neutral studio lighting, soft directional key light from upper left",
    layout: layout || "rounded rectangular info labels with generous whitespace",
    icon: icon || "consistent thin-line icons, uniform 1.5px stroke",
  };
  const driftText = ["color palette changes", "mixed fonts", "random backgrounds", "inconsistent lighting", "mismatched icon styles", ...drift];
  return [
    "Campaign Style Lock:",
    `visual direction = ${d.direction};`,
    `fixed palette = background ${d.background}, text ${d.textColor}, accent ${d.accent};`,
    `temperature = ${d.temperature} (identical across the whole set);`,
    `typography = ${d.font} only, no serif/handwritten/retro/cartoon mix;`,
    `background system = ${d.background} continuous surface;`,
    `lighting system = ${d.lighting};`,
    `layout system = ${d.layout};`,
    `icon system = ${d.icon};`,
    `product presentation = stable scale, stable angle family, consistent material rendering;`,
    `never drift: ${driftText.join(", ")}.`,
  ].join(" ");
}

/* ───────────────────────── 视觉节奏（背景色交替）───────────────────────── */

const RHYTHM_PALETTE = [HEX.white, HEX.lightBeige, HEX.deepGreen];

/** 连续多张图背景不能完全一样，交替 2-3 种 */
export function rhythmBackground(index) {
  return RHYTHM_PALETTE[index % RHYTHM_PALETTE.length];
}

/* ───────────────────────── 主图 / 详情页序列 ───────────────────────── */

export const HERO_SEQUENCES = {
  visual: [
    { code: "H1", purpose: "一眼可懂的视觉主张", figure: "hero", template: "hero-image", headline: "Instant visual hook" },
    { code: "H2", purpose: "核心功能或质感特写", figure: "benefit", template: "detail-macro", headline: "Texture you can feel" },
    { code: "H3", purpose: "使用场景匹配", figure: "scene", template: "lifestyle-scene", headline: "Fits your everyday" },
    { code: "H4", purpose: "普通方案 vs 升级方案对比", figure: "benefit", template: "before-after", headline: "Old way vs this way" },
    { code: "H5", purpose: "优惠、物流、保障或 CTA", figure: "benefit", template: "poster-banner", headline: "Ready to upgrade" },
  ],
  pain: [
    { code: "H1", purpose: "问题快照", figure: "hero", template: "before-after", headline: "The problem, squared" },
    { code: "H2", purpose: "解决机制", figure: "benefit", template: "detail-macro", headline: "How it works" },
    { code: "H3", purpose: "利益证明", figure: "benefit", template: "infographic", headline: "Proof, not claims" },
    { code: "H4", purpose: "信任画面", figure: "benefit", template: "packaging", headline: "Built to be trusted" },
    { code: "H5", purpose: "优惠 + 紧迫 CTA", figure: "feedAd", template: "poster-banner", headline: "Fix it today" },
  ],
  emotion: [
    { code: "H1", purpose: "情绪场景钩子", figure: "scene", template: "lifestyle-scene", headline: "How it should feel" },
    { code: "H2", purpose: "身份 / 价值表达", figure: "scene", template: "model-showcase", headline: "Made for you" },
    { code: "H3", purpose: "产品作为实现方式", figure: "hero", template: "hero-image", headline: "The one object" },
    { code: "H4", purpose: "归属、地位或社交信号", figure: "scene", template: "social-media", headline: "Share the moment" },
    { code: "H5", purpose: "带情绪强化的优惠 + CTA", figure: "feedAd", template: "poster-banner", headline: "Bring it home" },
  ],
};

export const PDP_SEQUENCE = [
  { code: "D1", purpose: "首屏承接：延续主图卖点，说明为谁解决什么问题", template: "infographic", headline: "Who this is for" },
  { code: "D2", purpose: "痛点放大：展示用户当前的不便、损失、风险", template: "before-after", headline: "What it costs you now" },
  { code: "D3", purpose: "机制解释：视觉化说明产品如何发挥作用（不虚构数据）", template: "exploded-view", headline: "What's inside" },
  { code: "D4", purpose: "核心利益：2-4 个主要利益做成易扫读信息图", template: "infographic", headline: "Core benefits" },
  { code: "D5", purpose: "使用步骤：3-4 步说明怎么用", template: "size-spec", headline: "How to use it" },
  { code: "D6", purpose: "场景覆盖：典型使用场景、适用对象", template: "lifestyle-scene", headline: "Where it works" },
  { code: "D7", purpose: "对比选择：普通方案 vs 本产品", template: "before-after", headline: "Why this one" },
  { code: "D8", purpose: "信任背书：材料、包装、质检（无证据写 proof placeholder）", template: "detail-macro", headline: "Materials & quality" },
  { code: "D9", purpose: "FAQ / 风险逆转 / CTA", template: "poster-banner", headline: "Still deciding?" },
];

/* ───────────────────────── Prompt 组装 ───────────────────────── */

/**
 * 像素尺寸 → 比例文本。
 * SKILL.md 要求 Prompt 里写画幅比例，而前端的 size 是像素格式（1024x1024）。
 * 直接写 "aspect ratio 1024x1024" 是不合规的 —— 回归测试在这里报过 "缺少画幅比例"。
 */
/**
 * 比例 ↔ 像素：**全项目唯一的映射表**。
 *
 * 🔴 为什么必须只有一份（2026-11-05 修）
 *    server.mjs 原来自己写了一份 RATIO_OF_PIXELS，两边集合不一致：
 *    `1536x1024`（3:2）、`864x1536`（9:16）只在浏览器侧认识，服务端的 `toRatio()`
 *    查不到就**静默回落成 1:1** —— 用户要 3:2，拿到方图，且没有任何报错。
 *    现在服务端从这里 import，多一处映射就会被 selftest 拦下。
 *
 * 像素值的选择原则：比例必须精确（16:9 不能给成 1024x768），
 * 同时优先落在主流生图接口认识的尺寸上。
 */
export const RATIO_PIXELS = {
  "1:1": "1024x1024",
  "4:3": "1024x768",
  "3:4": "768x1024",
  "3:2": "1536x1024",
  "2:3": "1024x1536",
  "16:9": "1536x864",
  "9:16": "864x1536",
  "4:5": "819x1024",
  "5:4": "1024x819",
};

/**
 * 像素 → 比例。由 RATIO_PIXELS 反查生成（保证两向永远一致），
 * 再补几个"历史值 / 外部传入值"做兜底 —— 它们不在正查表里，但必须认得出来，
 * 否则老数据或第三方 API 回传的尺寸会被判成 1:1。
 */
export const PIXEL_TO_RATIO = {
  ...Object.fromEntries(Object.entries(RATIO_PIXELS).map(([r, px]) => [px, r])),
  "2048x2048": "1:1",
  "768x1152": "2:3",
  "720x1280": "9:16",
  "1280x720": "16:9",
  "1024x576": "16:9",
  "1152x864": "4:3",
};

/** 像素 / 比例 任意输入 → 比例文本。非法输入兜底 1:1（这是最后一道，不是主链路）。 */
export function toRatioText(size) {
  if (!size) return "1:1";
  const s = String(size).trim();
  if (s.includes(":")) return s;
  return PIXEL_TO_RATIO[s] || "1:1";
}

/**
 * 同步生图接口（OpenAI 兼容 `/images/generations`）**只接受这三种画布**。
 *
 * 🔴 这是「画幅口径分叉」的第二半：异步接口收比例字符串（"16:9"），同步接口收像素，
 *    而像素白名单只有下面三个。RATIO_PIXELS 里的 9 个比例，有 6 个对应的像素
 *    （1024x768 / 1536x864 / 768x1024 / 819x1024 / 1024x819 / 864x1536）不在白名单里 ——
 *    原样发出去就是 400，而不是"出了一张奇怪的图"。所以同步模式必须按方向吸附。
 */
export const SYNC_CANVAS = { square: "1024x1024", landscape: "1536x1024", portrait: "1024x1536" };

/** 比例 → 同步画布。返回 { size, exact }；exact=false 表示被吸附过（比例变了）。 */
export function syncCanvasFor(ratio) {
  const [w, h] = String(ratio || "1:1").split(":").map(Number);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return { size: SYNC_CANVAS.square, exact: false };
  if (w === h) return { size: SYNC_CANVAS.square, exact: true };
  // 3:2 与 2:3 正好是 1536x1024 / 1024x1536，属于"不用改"；其余横竖比例都会被吸附。
  return w > h
    ? { size: SYNC_CANVAS.landscape, exact: w / h === 1.5 }
    : { size: SYNC_CANVAS.portrait, exact: h / w === 1.5 };
}

/**
 * 「想要的画幅」→「这次实际发出去的尺寸」。两种模式口径不同，这里一次算清：
 *   · async：发**比例字符串**，不用吸附；
 *   · sync free：发 RATIO_PIXELS 原文（自建/代理接口收任意尺寸时用）；
 *   · sync strict（默认）：吸附到 SYNC_CANVAS，并把吸附事实写进 note。
 * 🔴 note 非空时调用方**必须**把它显示出来 —— 悄悄换掉画幅比报错更坏。
 */
export function resolveSendSize(size, mode, syncMode = "strict") {
  const ratio = toRatioText(size);
  if (mode === "async") return { sent: ratio, ratio, note: "" };
  if (syncMode === "free") return { sent: RATIO_PIXELS[ratio] || SYNC_CANVAS.square, ratio, note: "" };
  const { size: px, exact } = syncCanvasFor(ratio);
  return {
    sent: px,
    ratio,
    note: exact ? "" : `画幅已吸附：请求 ${ratio}（${RATIO_PIXELS[ratio] || "未知"}），同步接口只接受 1024x1024 / 1536x1024 / 1024x1536，实际发送 ${px}，成图比例与请求不同`,
  };
}

/** 占比统一写法：区间写 35-40%，单值写 ~40%（避免 "40-40%" 这种读不通的输出） */
function pctText(range) {
  const [a, b] = range;
  return a === b ? `~${a}%` : `${a}-${b}%`;
}

/** 把模板的 prompt_template 拍平成自然语言（只保留有值的字段） */
export function flattenTemplate(template, vars = {}, { variant, category } = {}) {
  const applyVars = (s) =>
    String(s).replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null && vars[k] !== "" ? vars[k] : `{${k}}`));

  const merged = { ...(template.defaults || {}), ...(template.prompt_template || {}) };

  // 应用风格变体
  let variantNote = "";
  if (variant && template.variants?.[variant]) {
    const v = template.variants[variant];
    Object.assign(merged, v.overrides || {});
    variantNote = `Style variant "${variant}" (${v.description}): applied overrides — ${Object.keys(v.overrides || {}).join(", ")}.`;
  }

  // 应用品类建议
  let categoryNote = "";
  if (category && template.category_tips?.[category]) {
    categoryNote = `Category guidance (${category}): ${template.category_tips[category]}`;
  }

  const parts = Object.entries(merged)
    .filter(([, v]) => v != null && String(v).trim() !== "")
    .map(([k, v]) => `${k}: ${applyVars(v)}`);

  return {
    text: parts.join("; ") + ".",
    fields: Object.fromEntries(Object.entries(merged).map(([k, v]) => [k, applyVars(v)])),
    variantNote,
    categoryNote,
    hexified: hexify(parts.join("; ")),
  };
}

/**
 * 组装最终图片 Prompt。
 * 顺序严格按 SKILL.md「通用图片 Prompt 结构」的 9 段。
 */
export function composePrompt({
  subject,
  templateId = "hero-image",
  figure = "hero",
  variant,
  category,
  styleLock,
  angleKey = "front34",
  shotKey = "full",
  background,
  colorNote,
  headline = "",
  evidence = [],
  cta = "",
  includePlatformReserve = false,
  extraNegative = [],
  includeAntiAI,
  sizeRatio,
  infographic = false,
  purpose,
  mood,
  slot,                 // undefined/"design" | "main" | "secondary" | "aplus"
}) {
  const isMain = slot === "main";
  const template = TEMPLATES[templateId] || TEMPLATES["hero-image"];
  const flat = flattenTemplate(template, { product_description: subject, product: subject, color: colorNote || subject }, { variant, category });
  const spec = isMain ? FIGURE_SPEC.main : (FIGURE_SPEC[figure] || FIGURE_SPEC.hero);
  const angle = ANGLES.find((a) => a.key === angleKey) || ANGLES[0];
  const shot = SHOTS.find((s) => s.key === shotKey) || SHOTS[0];
  // 🔴 首图背景只能是纯白，不接受视觉节奏里的米白/深绿交替
  const bg = isMain ? AMAZON_MAIN_IMAGE.background : (background || HEX.white);

  const blocks = [];
  // 1. Campaign Style Lock（多图任务第一段，原样复制）
  if (styleLock) blocks.push(styleLock);
  // 2. 主体和场景 —— 详情页必须以 "E-commerce infographic" 起头（详情页信息图铁律）
  blocks.push(`Subject and scene: ${infographic && !isMain ? "E-commerce infographic layout — " : ""}${subject}. ${flat.text}${flat.variantNote ? " " + flat.variantNote : ""}${flat.categoryNote ? " " + flat.categoryNote : ""}`);
  if (infographic && !isMain) {
    blocks.push(`Infographic elements (required, do not omit): clean modular grid layout, feature callout icons, thin connecting lines, numbered circles, trust badges, generous whitespace between modules.`);
  }
  // 3. 目的与情绪
  blocks.push(`Purpose and mood: ${purpose || `${template.name} for e-commerce conversion`}${mood ? `; mood = ${mood}` : ""}.`);
  // 4. 构图 / 镜头 / 取景 —— 显式写角度关键词（SKILL.md 强制）
  blocks.push(`Composition, lens and framing: ${angle.text} (${angle.label}); ${shot.text}; camera positioned to keep the product centered with clean negative space.`);
  // 5. 光线、颜色、材质纹理
  blocks.push(`Lighting, color and material: background ${bg}; text ${HEX.deepCharcoal}; accent ${HEX.deepGreen}; soft directional key light from upper left with gentle falloff; clearly describe surface texture (matte, brushed metal, frosted glass, silk sheen where applicable).`);
  // 6. 风格与真实感等级
  blocks.push(`Style and realism: high-end commercial product photography, 8K detail, physically accurate materials.`);
  // 7. 平台限制与画幅 —— 铁律 2（数字占比）+ 铁律 3（显式留白）+ 铁律 5（预留区）
  //    ⚠️ 这里必须写比例（1:1）而不是像素（1024x1024），SKILL.md 的口径是比例
  const ratioText = isMain ? "1:1" : toRatioText(sizeRatio);
  if (isMain) {
    blocks.push(
      `Platform constraints: aspect ratio ${ratioText}; product occupies ${pctText(AMAZON_MAIN_IMAGE.productPct)} of the frame ` +
      `(this is the Amazon main-image requirement — deliberately NOT the 35-40% design-composition ratio used for secondary images); ` +
      `at most ${AMAZON_MAIN_IMAGE.maxEmptyPct}% of the frame may stay empty. ${AMAZON_MAIN_IMAGE.rule} ${platformReserve("amazon-main")}`
    );
  } else {
    blocks.push(`Platform constraints: aspect ratio ${ratioText}; product occupies ${pctText(spec.productPct)} of the frame; at least ${spec.whitespacePct}% of the image must stay as clean empty whitespace.${includePlatformReserve ? " " + PLATFORM_RESERVE : ""}`);
  }
  // 8. 图片内文字 —— 铁律 6（3 层信息架构）
  //    🔴 首图例外：亚马逊首图禁止任何文字/角标/水印。这里平台法规**优先于**铁律 6，
  //       否则会生成一张"设计上很规范、上架就被拒"的图。
  const arch = infoArchitecture(headline, evidence, cta);
  if (isMain) {
    blocks.push(`In-image text: NONE. Amazon main images must not contain any text, typography, labels, badges, icons, borders or watermarks — this rule overrides the usual 3-layer in-image text architecture.`);
  } else if (arch.headline || arch.evidence.length || arch.cta) {
    const lines = [];
    if (arch.headline) lines.push(`headline in ${HEX.deepCharcoal} at 28-48pt reading 「${arch.headline}」`);
    if (arch.evidence.length) lines.push(`2-3 thin-line icon labels at 12-14pt: ${arch.evidence.map((e) => `「${e}」`).join(", ")}`);
    if (arch.cta) lines.push(`CTA button placeholder reading 「${arch.cta}」`);
    blocks.push(`In-image text (3-layer architecture, short and readable, no dense body copy): ${lines.join("; ")}.`);
  } else if (["infographic", "poster-banner", "size-spec", "before-after"].includes(templateId)) {
    blocks.push(`In-image text: clean layout with short readable headline placeholders, no dense body text. Use 「」 CJK quotes for any Chinese copy.`);
  }
  // 9. 负面约束
  const extraNeg = isMain
    ? ["any text or typography", "logos or brand badges", "watermarks", "borders or frames", "promotional overlays", "props or accessories not included", "multiple units", "colored or gradient background", "shadows cast on the background", ...extraNegative]
    : extraNegative;
  blocks.push(negativeConstraints(templateId, extraNeg));

  const antiAI = includeAntiAI ?? (ANTI_AI_SCOPES.has(templateId) && !isMain);
  if (antiAI) blocks.push("Anti-AI treatment: " + ANTI_AI.join("; ") + ".");

  // 合规提示：走写实 AI 人像的图位，2026 起亚马逊要求上传时勾选 AI 披露
  const peopleScenes = antiAI || templateId === "model-showcase" || templateId === "ugc-style";
  const complianceNotes = [];
  if (!isMain && peopleScenes) complianceNotes.push(AMAZON_MAIN_IMAGE.disclosure);
  if (isMain) complianceNotes.push(
    AMAZON_MAIN_IMAGE.mainImageNoAi,
    `Upload checklist: filename must contain the product identifier (ASIN/UPC/EAN/ISBN); longest side >= ${AMAZON_MAIN_IMAGE.minLongSidePx} px (${AMAZON_MAIN_IMAGE.recommendLongSidePx} px+ enables zoom); only one image slot (slot 1) is bound by these main-image rules.`
  );
  if (complianceNotes.length) blocks.push("Compliance note: " + complianceNotes.join(" "));

  // 交付前核对：文件层面的事（元数据 / 打标 / 如实性），与 Prompt 无关，所以单独走一条通道。
  // 🔴 走共用函数：txt2img 与 img2img 两条路径的核对项必须一致，否则用户会以为
  //    某条已经核过了（因为另一条路径的清单里有）。
  const deliveryChecklist = buildDeliveryChecklist({ isMain, peopleScenes, category });

  return {
    prompt: blocks.join("\n"),
    meta: {
      templateId,
      templateName: template.name,
      figure,
      figureLabel: spec.label,
      slot: slot || "design",
      amazonMain: isMain,
      productPct: spec.productPct,
      whitespacePct: spec.whitespacePct,
      angle: angle.label,
      shot: shot.label,
      ratio: ratioText,
      infoArchitecture: arch,
      negative: negativeConstraints(templateId, extraNeg),
      antiAI,
      infographic: infographic && !isMain,
      hexApplied: flat.hexified.applied,
      hexUnrecognized: flat.hexified.unrecognized,
      complianceNotes,
      deliveryChecklist,
    },
  };
}

/**
 * 图生图的四元组保留项。
 * 🔴 这四项是"参考图能提供、而文字描述提供不了"的事实 —— 改写 Prompt 时
 *    只能靠它们把产品钉住，所以任何图生图 Prompt 都必须带上。
 */
const IMG2IMG_BASE_PRESERVE = ["product identity", "pattern", "colors", "material"];

/**
 * 出图路径判定：**有参考图 → 图生图，否则 → 文生图**。
 *
 * 🔴 为什么必须收成一处（本函数是唯一实现）：
 *    之前这条规则散在浏览器端与服务端各写一遍，两边都判错过 ——
 *    服务端那条是"有 imageKey **且** 识图成功"才走图生图，
 *    于是识图一失败，带参考图的请求就**静默退回文生图**：
 *    参考图被丢掉，模型照着文字重新设计了一个产品（用户以为在改自己的图）。
 *    识图失败只该影响**场景描述**，不该影响**走哪条路**。
 *
 * @param {object} p
 * @param {object|null} p.attachment 浏览器侧附件（{ key, url, filename }）
 * @param {string|null} p.imageKey   服务端侧的图片 key
 * @returns {"img2img"|"txt2img"}
 */
export function pickImageRoute({ attachment = null, imageKey = null } = {}) {
  return (attachment || imageKey) ? "img2img" : "txt2img";
}

/**
 * 路由 → 组装器。调用方拿到的是**真正会执行的那个函数**，
 * 于是"带附件必须走 composeImg2ImgPrompt"这条规则可以被机器核对到函数本身，
 * 而不是靠"大家记得这么写"的约定。
 *
 * @param {"img2img"|"txt2img"} route
 * @returns {typeof composeImg2ImgPrompt | typeof composePrompt}
 */
export function composerForRoute(route) {
  return route === "img2img" ? composeImg2ImgPrompt : composePrompt;
}

/**
 * 品类脆弱性表：这一代模型最容易翻车的品类。
 *
 * 🔴 为什么按品类分级而不是一刀切：服装/鞋包对**面料垂坠与人体比例**的要求，
 *    正是当前模型最容易翻车的地方（手、比例、垂坠都靠不住）。
 *    其他品类没有这个风险 —— 给同样的警告只会稀释注意力（狼来了）。
 *    新增高危品类时改这一张表就够，检测与提醒都从这里读。
 */
export const CATEGORY_FRAGILITY = { fashion: "high" };

/** 品类 → 脆弱性等级（"high" / "low"）。识别不出来的品类一律按 low 处理。 */
export function fragilityOf(category) {
  return CATEGORY_FRAGILITY[category] || "low";
}

/**
 * 交付前核对项：图内中文笔画。
 * 🔴 为什么单列一条：这一代模型写中文时缺笔/错字/结构乱是**高频**失败，
 *    而它在成图里一眼就能看出来 —— 不列进核对清单，就等于默认它不会发生。
 */
const CHECK_CJK_STROKES =
  "图内中文需放大 200% 逐字核对笔画（AI 生成的中文常缺笔、错字、结构乱，须逐字人工确认）。";

/**
 * 交付前核对项：品类脆弱性。
 * 🔴 提醒强度按等级分档：high 时给一句明确的"必须人工核对 + 备选做法"，
 *    low 时只留一句常规提醒 —— 每一张图都喊一遍高危，警告就等于没警告。
 */
export function fragilityCheck(category) {
  return fragilityOf(category) === "high"
    ? "⚠️ 品类脆弱性「高」（服装/鞋包）：面料垂坠与人体比例是这一代模型最容易翻车的地方，出图后必须逐张人工核对版型与比例，必要时改用平铺或挂拍。"
    : "品类脆弱性「低」：常规品类，仍需人工核对成图与实物的细节一致性。";
}

/**
 * 交付前核对清单（文件层面 / 成图层面，与 Prompt 无关）。
 *
 * 🔴 为什么抽成共用函数：txt2img 与 img2img 是两条不同的组装路径，
 *    但"交付前要核什么"是同一件事 —— 各写一份就会漂移（某一路径漏了核对项，
 *    用户就会以为那条已经核过了）。
 *
 * @param {object} p
 * @param {boolean} p.isMain       亚马逊首图位（必须是实物拍摄，不涉及 AI 生成质量）
 * @param {boolean} p.peopleScenes 成图含照片级写实 AI 人像
 * @param {string|null} p.category  品类（决定脆弱性提醒的强度）
 */
function buildDeliveryChecklist({ isMain = false, peopleScenes = false, category = null } = {}) {
  const list = [];
  if (isMain) {
    list.push(`slot 1 必须是**实物拍摄**。${AMAZON_MAIN_IMAGE.sourceTier.mainImageNoAi}`);
    // 🔴 首图位是实物照片，模型不参与生成 → 中文笔画 / 品类脆弱性两条都是"AI 生成质量"问题，
    //    放在这里只会让人以为首图也需要核 AI 缺陷。首图真正要核的是"如实性"，上面那条已经说了。
    return list;
  }
  list.push(AMAZON_MAIN_IMAGE.aiMetadata);
  list.push(CHECK_CJK_STROKES);
  if (peopleScenes) {
    list.push("图里出现照片级写实 AI 人像时，A+ 上传要同时勾「AI-generated」和「AI-generated people」两项披露。");
  }
  list.push(fragilityCheck(category));
  return list;
}

/**
 * 图生图时「参考图怎么用」的正反例对照（面向模型与用户）。
 *
 * 🔴 为什么放在 prompt-engine（纯函数模块）而不是 orchestrator：
 *    这段文案是**契约**，浏览器端与服务端都要出同一份。
 *    放在 orchestrator 里，服务端（server.mjs）将来想复用就得把浏览器模块 import 进来 ——
 *    那是把"服务端依赖浏览器"变成常态。契约沉到纯函数层，两边各取一份，天然不会分叉。
 *
 * 🔴 为什么是「正反例并排」而不是只写正确做法：
 *    模型最容易走偏的就是"参考图只是灵感"这一步。只写"要保留产品身份"，
 *    模型仍会把它理解成"参考风格即可"。把错误推理与正确做法摆在一起，堵的是同一条推理路径。
 */
export const IMG2IMG_USAGE_CONTRAST = [
  "- ❌ 用户要换场景，所以走文生图 → ✅ 场景换、主体不变：必传 imageKey，走图生图",
  "- ❌ 参考图只是灵感来源，可以重新设计 → ✅ 参考图是产品外观的唯一依据：颜色 / 材质 / 印花不得改",
];

/** 图生图 Prompt：保留产品身份，改造场景/姿态/光线/风格 —— 不写 preserve composition */
export function composeImg2ImgPrompt({ target, scene, styleLock, templateId = "lifestyle-scene", figure = "scene", sizeRatio = "1:1", extraNegative = [], category = null, referenceAttached = true }) {
  // 🔴 先查模板适不适合图生图：信息图/尺寸图/多角度网格/包装这类图型，
  //    靠"改原图"做不出来（文字与标注必须重绘、网格必须与原图逐格对齐），
  //    硬做只会产出一张"看着像但不是那个图型"的图 —— 比直接拒掉更糟。
  const fit = img2imgFit(templateId);
  if (!fit.supported) {
    return {
      prompt: "",
      meta: { mode: "img2img", templateId, img2imgRejected: true, reason: fit.reason },
    };
  }
  const spec = FIGURE_SPEC[figure] || FIGURE_SPEC.scene;
  const blocks = [];
  if (styleLock) blocks.push(styleLock);
  blocks.push(`Change target: ${target}`);
  blocks.push(`New scene and styling: ${scene}`);
  blocks.push(`Composition: keep the product clearly readable; product occupies ${pctText(spec.productPct)}, at least ${spec.whitespacePct}% clean whitespace; aspect ratio ${toRatioText(sizeRatio)}.`);
  blocks.push(`Lighting and material: soft directional light, physically accurate material response.`);
  blocks.push(negativeConstraints(templateId, extraNegative));
  blocks.push("preserving the original product identity, pattern, colors and material.");
  // 模板额外的保留项（比例 / 版型贴合 / 部件顺序…）—— 必须同时进 Prompt 与 meta，
  // 否则 meta 说"保留了比例"而 Prompt 根本没提，meta 就在说假话。
  const preserved = [...new Set([...IMG2IMG_BASE_PRESERVE, ...(fit.preserve || [])])];
  const extras = preserved.filter((p) => !IMG2IMG_BASE_PRESERVE.includes(p));
  if (extras.length) blocks.push(`Also preserve unchanged: ${extras.join(", ")}.`);
  // 🔴 给模型看的硬约束：模型看到"换个场景"很容易自行解释成"重新设计一个新产品"，
  //    于是参考图被降级成"灵感参考"（参考项目用 ❌ 反例清单堵这条推理路径）。
  //    我方是确定性编排，不需要那套清单，只需要一句不容误解的硬约束。
  //    ⚠️ 但只有在**参考图真的随请求发出**时才写这句。上游不接受图片输入时
  //    仍然写 "Reference image is mandatory"，就是给模型下一条它无法执行的命令
  //    （2026-12-07 实测：智谱官方 /images/generations 只收文本，image_urls 被静默忽略）。
  if (referenceAttached) {
    blocks.push("Reference image is mandatory: treat it as the only source of truth for the product's appearance. Do NOT redesign, reinterpret, restyle, or invent a new product, and do NOT fall back to a text-to-image interpretation of the request.");
  } else {
    blocks.push("No reference image is attached: preserve the product identity described above exactly (silhouette, proportions, colors, material, and distinctive parts). Do NOT invent a different product or a different design language.");
  }
  const cat = category || detectCategory(target).category;
  return {
    prompt: blocks.join("\n"),
    meta: {
      mode: "img2img",
      templateId,
      // 参考图是否真的随请求发出（上游能力 + 配置共同决定）。
      // 简报与前端要据此说人话：false 时**不许**出现"已参考原图"这类表述。
      referenceAttached: Boolean(referenceAttached),
      figure,
      figureLabel: spec.label,
      productPct: spec.productPct,
      whitespacePct: spec.whitespacePct,
      ratio: toRatioText(sizeRatio),
      preserved,
      // 🔴 图生图不跑 hexify（不重写用户的话），但简报要读这些字段 ——
      //    缺字段会让简报表格渲染成 undefined，所以这里显式给空数组而不是省略。
      hexApplied: [],
      hexUnrecognized: [],
      complianceNotes: [],
      deliveryChecklist: buildDeliveryChecklist({ isMain: false, peopleScenes: false, category: cat }),
    },
  };
}

/**
 * 图生图的一次尝试（**跨端唯一实现**）。
 *
 * 🔴 为什么必须抽成一处：服务端与浏览器端都要回答同一串问题 ——
 *    「这一轮匹配到的图型，能不能靠改原图做出来？不能的话怎么办？」
 *    之前服务端写死 `templateId: "lifestyle-scene"`（于是选了信息图也拿场景图口径），
 *    浏览器端写 `img2imgFit(m.id).supported ? m.id : "lifestyle-scene"`（偷偷换图型、不告诉用户）。
 *    两份实现 = 两套真相，用户看到的和界面说的对不上。现在只有这一份。
 *
 * 🔴 契约（调用方**必须**照做，违反就是本项目最贵的一类失败）：
 *   · rejected === true 时，`built.prompt` 是**空串**。
 *     空 Prompt 绝不能发给上游、也绝不能塞进简报当"正常 Prompt"——
 *     上游收到空串要么报错，要么自己编一段；简报里出现空代码块，用户会以为"图生好了"。
 *     调用方必须改走文生图，并把 `reason` 转达给用户。
 *   · rejected === false 时，`built.prompt` 一定非空。
 *
 * @param {object} p
 * @param {string} p.templateId 当轮匹配到的模板 id（图型由它决定，不是写死的）
 * @param {string} p.target      用户原话
 * @param {string} p.scene       场景描述（由 buildImg2ImgScene 产出）
 * @param {string} [p.styleLock]
 * @param {string} [p.sizeRatio]
 * @param {string|null} [p.category]
 * @returns {{templateId:string, scene:string, supported:boolean, fit:object,
 *            built:{prompt:string, meta:object}, rejected:boolean, reason:string}}
 */
export function composeImg2ImgAttempt({
  templateId, target, scene, styleLock, sizeRatio = "1:1", category = null, extraNegative = [], referenceAttached = true,
} = {}) {
  const fit = img2imgFit(templateId);
  // 🔴 图型跟着模板走，不写死 "scene"：
  //    模板决定构图口径（FIGURE_SPEC），写死 scene 等于选了模板却不认模板 —— 与选型白做同义。
  const figure = figureForTemplate(templateId);
  const built = composeImg2ImgPrompt({
    target, scene, styleLock, templateId, figure, sizeRatio, category, extraNegative, referenceAttached,
  });
  // 🔴 拒掉的判据取"或"：不只看 meta.img2imgRejected，也看 prompt 是不是空串。
  //    少一个判据，就等于把"meta 字段改名"这种 innocuous 变更变成"空 Prompt 被当正常 Prompt 发出去"。
  const rejected = Boolean(built?.meta?.img2imgRejected) || !built?.prompt;
  return {
    templateId,
    scene,
    supported: fit.supported,
    fit,
    built,
    rejected,
    reason: rejected ? (built?.meta?.reason || fit.reason || "该图型不能靠改原图做出来") : "",
  };
}

/* ───────────────────────── 整套图片包规划 ───────────────────────── */

const SIZE_BY_FIGURE = {
  main: "1024x1024",
  hero: "1024x1024",
  benefit: "1024x1024",
  scene: "1024x1024",
  feedAd: "1024x768",
  searchAd: "1024x768",
  sku: "1024x1024",
  pdp: "768x1024",
};

/**
 * 规划一套图片包。多图任务必先建立 Style Lock，每张复用同一段。
 * 返回每张的完整 Prompt，前端可逐张生成、也可整包导出。
 *
 * 画幅优先级：`pdpRatio` / `heroRatio`（分组建模） > `ratio`（全局覆盖，向后兼容） > 默认。
 * 🔴 首图永远是 1:1 —— 平台合规位不接受用户指定比例。
 */
export function planImagePack({ subject, driver, styleLock, variant, category, pack = "pdp", ratio, heroRatio, pdpRatio, amazonMain = false } = {}) {
  const d = driver || diagnoseConversionDriver(subject).driver;
  const lock = styleLock || buildStyleLock({});
  const hero = HERO_SEQUENCES[d];
  const items = [];

  // 亚马逊合规首图（可选）：排在最前，走 FIGURE_SPEC.main + slot="main" 的法规层
  if (amazonMain) {
    items.push({ group: "main", code: "M0", purpose: "亚马逊首图（合规位：纯白底 / 85-100% / 无文字）", figure: "main", template: "hero-image", headline: "" });
  }
  for (const h of hero) items.push({ group: "hero", ...h });
  if (pack === "pdp") {
    for (const p of PDP_SEQUENCE) items.push({ group: "pdp", ...p });
  }

  const heroCount = hero.length;
  const heroAngles = assignAngles(heroCount + (amazonMain ? 1 : 0), { kind: "hero" });
  const pdpCount = items.filter((i) => i.group === "pdp").length;
  const pdpAngles = assignAngles(pdpCount, { kind: "pdp" });
  const pool = { hero: heroAngles, pdp: pdpAngles };
  const cursor = { hero: 0, pdp: 0 };

  const planned = items.map((item, idx) => {
    const kind = item.group === "pdp" ? "pdp" : "hero";   // 首图与主图共用角度池
    const slot = item.group === "main" ? "main" : item.group === "pdp" ? "aplus" : "secondary";
    const slotIndex = cursor[kind]++;
    const slotData = pool[kind].slots[slotIndex];
    const figure = item.figure || (kind === "pdp" ? "pdp" : "hero");
    // ⚠️ 画幅按「组」定，不按 figure 定：亚马逊主图/副图一律 1:1，详情页一律竖版。
    //    figure 只决定产品占比与留白（铁律 2/3），不该把 feedAd 的 4:3 混进主图序列。
    const groupRatio = kind === "pdp" ? pdpRatio : heroRatio;
    const size = slot === "main"
      ? SIZE_BY_FIGURE.main
      : (groupRatio || ratio || (kind === "pdp" ? SIZE_BY_FIGURE.pdp : SIZE_BY_FIGURE.hero));
    const isInfographic = kind === "pdp" || item.template === "infographic";
    const headline = isInfographic ? `「${item.headline}」` : item.headline;
    const c = composePrompt({
      subject,
      templateId: isInfographic && item.template !== "before-after" && item.template !== "poster-banner" ? "infographic" : item.template,
      figure,
      slot,
      variant,
      category,
      styleLock: lock,
      angleKey: slotData.angle,
      shotKey: slotData.shot,
      background: rhythmBackground(idx),
      headline,
      evidence: item.evidence || [],
      cta: item.cta || "",
      sizeRatio: size,
      infographic: isInfographic,
      purpose: item.purpose,
      includePlatformReserve: false,
    });
    return {
      index: idx + 1,
      group: item.group,
      slot,
      code: item.code,
      purpose: item.purpose,
      templateId: c.meta.templateId,
      templateName: c.meta.templateName,
      size,
      angle: c.meta.angle,
      shot: c.meta.shot,
      background: c.meta.amazonMain ? AMAZON_MAIN_IMAGE.background : rhythmBackground(idx),
      headline: item.headline,
      prompt: c.prompt,
      meta: c.meta,
    };
  });

  return {
    driver: d,
    subject,
    styleLock: lock,
    amazonMain,
    counts: { main: amazonMain ? 1 : 0, hero: heroCount, pdp: pdpCount, total: planned.length },
    angleAudit: { hero: heroAngles.audit, pdp: pdpAngles.audit },
    items: planned,
  };
}

/* ───────────────────────── 自检 ───────────────────────── */

/**
 * 对一套规划做机械校验（对应 SKILL.md 的 QA 检查清单）。
 * 返回问题列表 —— 空数组表示通过。
 *
 * 🔴 分两类口径：
 *   slot === "main" → 按**亚马逊首图法规**判（85-100% 占幅、纯白、无文字）
 *   其余             → 按**设计构图口径**判（35-40% 占幅 + 显式留白）
 * 混用会导致"设计上合规、上架被拒"或反过来，所以必须分开。
 */
const PROMPT_MAX_CHARS = 4000;   // 项目自定义经验阈值：超长 Prompt 部分模型会静默截断

export function auditPlan(plan) {
  const problems = [];
  const items = plan.items || [];
  if (!items.length) return ["规划为空"];

  // 主体健全性 —— 主体会被拼进每一张的 "Subject and scene:"，抽脏了 14 张全脏
  // 🔴 中文按 2 计权：CJK 每字信息量更大，"宠物自动喂食器"(7 字) 已经是一个完整品名，
  //    而 40 个汉字必然是指令被整句抽了进来。
  const subj = String(plan.subject || "").trim();
  const subjWeight = [...subj].reduce((n, ch) => n + (/[\u4e00-\u9fa5]/.test(ch) ? 2 : 1), 0);
  if (!subj) {
    problems.push("主体缺失：没有产品名，整套 Prompt 的产品位是空的");
  } else if (/\{PRODUCT\}/.test(subj)) {
    problems.push("主体是 {PRODUCT} 占位符：请先替换成实际产品名再拿去出图");
  } else if (subjWeight > 50) {
    problems.push(`主体过长（${subj.length} 字符 / 计权 ${subjWeight}）：很可能把指令当成了产品名 —— "${subj.slice(0, 40)}…"`);
  }

  const lockHead = plan.styleLock.slice(0, 40);
  for (const it of items) {
    if (!it.prompt.startsWith(lockHead)) problems.push(`${it.code}: Prompt 未以同一段 Style Lock 开头`);
    if (!/product occupies (~\d+|\d+-\d+)%/.test(it.prompt)) problems.push(`${it.code}: 缺少数字化产品占比（铁律 2）`);
    if (!/Do NOT add:/.test(it.prompt)) problems.push(`${it.code}: 缺少否定清单（铁律 4）`);
    if (/#[0-9A-F]{6}/.test(it.prompt) === false) problems.push(`${it.code}: 未使用 hex 颜色（铁律 1）`);
    if (!/aspect ratio \d+:\d+/.test(it.prompt)) problems.push(`${it.code}: 缺少画幅比例`);
    if (it.prompt.length > PROMPT_MAX_CHARS) problems.push(`${it.code}: Prompt ${it.prompt.length} 字符 > ${PROMPT_MAX_CHARS}，部分模型会静默截断（项目自定义阈值）`);

    if (it.slot === "main") {
      // ── 亚马逊首图：法规口径 ──
      if (!/product occupies 85-100% of the frame/.test(it.prompt)) problems.push(`${it.code}: 首图未写「85-100% 占幅」（亚马逊硬要求）`);
      if (!/#FFFFFF/.test(it.prompt)) problems.push(`${it.code}: 首图背景必须是 #FFFFFF 纯白（RGB 255,255,255）`);
      if (!/In-image text: NONE/.test(it.prompt)) problems.push(`${it.code}: 首图必须显式声明禁止图内文字`);
      if (/headline in #/.test(it.prompt)) problems.push(`${it.code}: 首图不允许出现图内文字/标题`);
      if (!/Amazon main-image compliance/.test(it.prompt)) problems.push(`${it.code}: 首图缺少亚马逊图片规则声明`);
      if (!/aspect ratio 1:1/.test(it.prompt)) problems.push(`${it.code}: 首图画幅必须是 1:1`);
      if (!/no more than 15%|at most 15%/.test(it.prompt)) problems.push(`${it.code}: 首图缺少「留白上限 15%」声明`);
    } else {
      // ── 副图 / A+ / 广告：设计构图口径 ──
      if (!/at least \d+%/.test(it.prompt)) problems.push(`${it.code}: 缺少显式留白（铁律 3）`);
      if (!/E-commerce infographic/.test(it.prompt) && it.group === "pdp") problems.push(`${it.code}: 详情页未以 E-commerce infographic 起头`);
      if (!/feature callout icons/.test(it.prompt) && it.group === "pdp") problems.push(`${it.code}: 详情页缺少信息图元素（callout icons / 连线 / 序号圆点）`);
    }
  }
  // 连续 3 张同角度
  for (let i = 2; i < items.length; i++) {
    if (items[i].angle === items[i - 1].angle && items[i].angle === items[i - 2].angle) {
      problems.push(`${items[i].code}: 连续 3 张同角度（${items[i].angle}）`);
    }
  }
  // 全景占比
  const wide = items.filter((i) => i.shot === "全景").length;
  if (wide / items.length > 0.4) problems.push(`全景图占比 ${(wide / items.length * 100).toFixed(0)}% > 40%`);
  return problems;
}

export { TEMPLATES, TEMPLATE_LIST, SIZE_BY_FIGURE, PROMPT_MAX_CHARS, IMG2IMG_FIT, img2imgFit };
