#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""成图后处理（只做像素变换，不做合规判断）。

参考做法：
  · 本地 `_repos/ecom-details-image/.claude/skills/.../scripts/generate_image.py`
    —— 它只负责「调接口 → 下载落盘」，没有任何成图后处理；本项目把后半段补齐。
  · 智谱 GLM-Image 官方接口文档：输出为 URL、默认带水印；白底与占幅不是接口保证项。

分工（🔴 不把判断写在这里）：
  判断层在 `assets/image-audit.js`（Node 与浏览器共用同一份纯函数）：
    classifyBackground() → 本脚本收到的 --action
    detectWatermarkSuspect() → 服务端决定 ready / needs-review
  本脚本只执行服务端已经拍板的像素动作，不自己"看着办"。

用法：
  python tools/postprocess_image.py --raw  <图片> <out.raw>
  python tools/postprocess_image.py --bake <raw> <w> <h> <action> <out.png>
stdout 只输出一行 JSON；失败也输出 JSON 并以非零码退出。
"""
import io
import json
import sys

try:
    import numpy as np
    from PIL import Image
except Exception as exc:  # 依赖缺失时明确失败，不静默产出"没处理过"的图
    print(json.dumps({"ok": False, "error": "缺少 numpy / Pillow：%s" % exc}, ensure_ascii=False))
    sys.exit(3)

OUT_EDGE = 2000          # 亚马逊主图建议最长边 ≥1000；统一 2000 方便缩放
SUBJECT_FILL = 0.90      # 商品占画幅 90%（官方下限 85%，留 10% 边距）
PAD = 0.08               # bbox 四周留白比例
CAND_LOCAL_MIN = 240     # whiten-local：近白候选
CAND_GLOBAL_MIN = 120    # whiten-global：含浅灰阴影的候选（水印区另行排除）
CAND_SPREAD = 18         # 中性色通道差上限
WATERMARK_GUARD = (0.75, 0.86)  # 与 image-audit.js FIX_RULES.watermark 保持一致


def emit(obj, code=0):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.exit(code)


def read_raw(path, w, h):
    with io.open(path, "rb") as f:
        buf = f.read()
    if len(buf) != w * h * 4:
        emit({"ok": False, "error": "raw 像素长度不匹配：期望 %d，实际 %d" % (w * h * 4, len(buf))}, 4)
    return np.frombuffer(buf, dtype=np.uint8).reshape((h, w, 4)).copy()


def connected_from_border(cand):
    """从四边种子出发做 8 邻域连通扩张；只把"连到画面边缘的候选区"当背景。

    为什么不用全图阈值：白色商品本身也是近白色，整图阈值会把它一起抹掉。
    边缘连通能保证只处理背景，同时不引入 scipy 等重依赖。
    """
    h, w = cand.shape
    lab = np.zeros((h, w), dtype=bool)
    lab[0, :] |= cand[0, :]
    lab[-1, :] |= cand[-1, :]
    lab[:, 0] |= cand[:, 0]
    lab[:, -1] |= cand[:, -1]
    for _ in range(128):
        prev = lab.copy()
        for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1)):
            shifted = np.zeros_like(lab)
            ys = slice(max(0, dy), h + min(0, dy))
            xs = slice(max(0, dx), w + min(0, dx))
            yd = slice(max(0, -dy), h + min(0, -dy))
            xd = slice(max(0, -dx), w + min(0, -dx))
            shifted[ys, xs] = lab[yd, xd]
            lab |= shifted & cand
        if np.array_equal(lab, prev):
            break
    return lab


def large_components(mask, min_ratio=0.015):
    """把"面积 ≥1.5% 的中性浅灰连通块"都当背景。

    为什么比只从四边扩张更准：实测图里有一块灰墙被商品挡住、并不连到画面边缘，
    但它显然不是商品。白色开关这类小面积高光则因为 <1.5% 被保留下来。
    """
    h, w = mask.shape
    seen = np.zeros((h, w), dtype=bool)
    bg = np.zeros((h, w), dtype=bool)
    min_area = max(64, int(h * w * min_ratio))
    ys, xs = np.where(mask)
    for sy, sx in zip(ys.tolist(), xs.tolist()):
        if seen[sy, sx]:
            continue
        stack = [(sy, sx)]
        seen[sy, sx] = True
        comp = []
        while stack:
            y, x = stack.pop()
            comp.append((y, x))
            for ny, nx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
                if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not seen[ny, nx]:
                    seen[ny, nx] = True
                    stack.append((ny, nx))
        if len(comp) >= min_area:
            for y, x in comp:
                bg[y, x] = True
    return bg


def cmd_raw(args):
    src, dst = args[0], args[1]
    try:
        im = Image.open(src).convert("RGBA")
    except Exception as exc:
        emit({"ok": False, "error": "图片解码失败：%s" % exc}, 5)
    arr = np.asarray(im, dtype=np.uint8)
    with io.open(dst, "wb") as f:
        f.write(arr.tobytes())
    emit({"ok": True, "w": im.width, "h": im.height, "raw": dst})


def cmd_bake(args):
    raw_path, ws, hs, action, dst = args[0], int(args[1]), int(args[2]), args[3], args[4]
    if action not in ("none", "whiten-local", "whiten-global"):
        emit({"ok": False, "error": "未知 action：%s" % action}, 6)
    rgba = read_raw(raw_path, ws, hs)
    rgb = rgba[:, :, :3].astype(np.int16)
    mn = rgb.min(axis=2)
    mx = rgb.max(axis=2)
    spread = mx - mn

    if action == "none":
        bg = np.zeros((hs, ws), dtype=bool)
    else:
        threshold = CAND_LOCAL_MIN if action == "whiten-local" else CAND_GLOBAL_MIN
        cand = (mn >= threshold) & (spread <= CAND_SPREAD)
        if action == "whiten-global":
            # 🔴 右下角水印灰底不参与铺白：检测归检测，绝不顺手擦掉水印。
            guard_y = int(hs * WATERMARK_GUARD[1])
            guard_x = int(ws * WATERMARK_GUARD[0])
            cand[guard_y:, guard_x:] = False
            bg = large_components(cand)
        else:
            bg = connected_from_border(cand)

    subject = ~bg
    ys, xs = np.where(subject)
    bbox = None
    if len(xs):
        x0, x1 = int(xs.min()), int(xs.max()) + 1
        y0, y1 = int(ys.min()), int(ys.max()) + 1
        bbox = [x0, y0, x1, y1]
    else:
        emit({"ok": False, "error": "整张图都被判成背景，拒绝产出空图"}, 7)

    # 铺白：背景置 255；主体保留。edges 是"候选但未连通到边缘"的像素，交给主体。
    out = rgba.copy()
    out[bg, 0:3] = 255
    out[bg, 3] = 255
    img = Image.fromarray(out, "RGBA").crop(tuple(bbox))

    pad = max(1, round(max(bbox[2] - bbox[0], bbox[3] - bbox[1]) * PAD))
    canvas = Image.new("RGBA", (img.width + 2 * pad, img.height + 2 * pad), (255, 255, 255, 255))
    canvas.alpha_composite(img, (pad, pad))

    scale = OUT_EDGE * SUBJECT_FILL / max(canvas.width, canvas.height)
    nw = max(1, min(OUT_EDGE, round(canvas.width * scale)))
    nh = max(1, min(OUT_EDGE, round(canvas.height * scale)))
    canvas = canvas.resize((nw, nh), Image.LANCZOS)
    final = Image.new("RGBA", (OUT_EDGE, OUT_EDGE), (255, 255, 255, 255))
    final.alpha_composite(canvas, ((OUT_EDGE - nw) // 2, (OUT_EDGE - nh) // 2))
    final.convert("RGB").save(dst, "PNG", optimize=True)

    emit({
        "ok": True, "out": dst, "action": action, "bbox": bbox,
        "bgRatio": round(float(bg.mean()) * 100, 2),
        "source": [ws, hs], "output": [OUT_EDGE, OUT_EDGE],
    })


def main():
    if len(sys.argv) < 2:
        emit({"ok": False, "error": "缺少模式参数 --raw / --bake"}, 2)
    mode = sys.argv[1]
    if mode == "--raw":
        cmd_raw(sys.argv[2:])
    elif mode == "--bake":
        cmd_bake(sys.argv[2:])
    else:
        emit({"ok": False, "error": "未知模式：%s" % mode}, 2)


if __name__ == "__main__":
    main()
