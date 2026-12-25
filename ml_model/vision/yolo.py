"""YOLOX pre/post-processing in plain numpy + OpenCV.

Matches the official YOLOX ONNXRuntime demo exactly:
- letterbox pads TOP-LEFT with 114, scales with r = min(size/h, size/w)
- raw output (A, 5+C): xy = (xy + grid) * stride, wh = exp(wh) * stride
- obj/cls channels are already sigmoided by the exported model
- boxes are divided by the ratio only (no pad offset, pad is top-left)
Reference: https://github.com/Megvii-BaseDetection/YOLOX (Apache-2.0)
"""

import cv2
import numpy as np


def letterbox(img_bgr, size=416):
    """Resize to fit `size`x`size`, pad top-left with 114.

    Returns (blob CHW float32 in 0..255, ratio).
    """
    h, w = img_bgr.shape[:2]
    r = min(size / h, size / w)
    nh, nw = max(1, int(round(h * r))), max(1, int(round(w * r)))
    resized = cv2.resize(img_bgr, (nw, nh), interpolation=cv2.INTER_LINEAR)
    canvas = np.full((size, size, 3), 114, dtype=np.uint8)
    canvas[:nh, :nw] = resized
    blob = canvas.transpose(2, 0, 1)[None].astype(np.float32)
    return np.ascontiguousarray(blob), r


def decode_raw(output, size=416):
    """Apply grid/stride decode to a raw YOLOX output of shape (A, 5+C)."""
    out = np.asarray(output, dtype=np.float32).copy()
    grids, strides = [], []
    for stride in (8, 16, 32):
        hs = ws = size // stride
        xv, yv = np.meshgrid(np.arange(ws), np.arange(hs))
        grid = np.stack((xv, yv), axis=2).reshape(1, -1, 2)
        grids.append(grid)
        strides.append(np.full((1, grid.shape[1], 1), stride, dtype=np.float32))
    grids = np.concatenate(grids, axis=1)
    strides = np.concatenate(strides, axis=1)
    out[..., :2] = (out[..., :2] + grids) * strides
    out[..., 2:4] = np.exp(out[..., 2:4]) * strides
    return out


def nms(boxes, scores, iou_thre=0.45):
    """Greedy NMS. boxes: (M, 4) xyxy. Returns kept indices."""
    if len(boxes) == 0:
        return np.zeros(0, dtype=int)
    x1, y1, x2, y2 = boxes[:, 0], boxes[:, 1], boxes[:, 2], boxes[:, 3]
    areas = np.clip(x2 - x1, 0, None) * np.clip(y2 - y1, 0, None)
    order = scores.argsort()[::-1]
    keep = []
    while order.size:
        i = order[0]
        keep.append(i)
        if order.size == 1:
            break
        rest = order[1:]
        xx1 = np.maximum(x1[i], x1[rest])
        yy1 = np.maximum(y1[i], y1[rest])
        xx2 = np.minimum(x2[i], x2[rest])
        yy2 = np.minimum(y2[i], y2[rest])
        inter = np.clip(xx2 - xx1, 0, None) * np.clip(yy2 - yy1, 0, None)
        iou = inter / (areas[i] + areas[rest] - inter + 1e-9)
        order = rest[iou <= iou_thre]
    return np.asarray(keep, dtype=int)


def postprocess(decoded, orig_h, orig_w, ratio, conf_thre, nms_thre, keep_classes=None):
    """decoded: (A, 5+C) after decode_raw, for ONE image.

    Returns (K, 6): x1, y1, x2, y2, score, class_id in original image coords.
    """
    boxes = decoded[:, :4]
    obj = decoded[:, 4]
    cls_scores = decoded[:, 5:]
    cls_id = cls_scores.argmax(axis=1)
    scores = obj * cls_scores[np.arange(len(decoded)), cls_id]

    mask = scores >= conf_thre
    if not mask.any():
        return np.zeros((0, 6), dtype=np.float32)

    b = boxes[mask].copy()
    cx, cy, bw, bh = b[:, 0], b[:, 1], b[:, 2], b[:, 3]
    b[:, 0], b[:, 1], b[:, 2], b[:, 3] = cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2
    s = scores[mask]
    c = cls_id[mask]

    if keep_classes is not None:
        sel = np.isin(c, keep_classes)
        b, s, c = b[sel], s[sel], c[sel]
        if len(b) == 0:
            return np.zeros((0, 6), dtype=np.float32)

    b /= ratio  # top-left padding: no offset to subtract
    b[:, [0, 2]] = b[:, [0, 2]].clip(0, orig_w)
    b[:, [1, 3]] = b[:, [1, 3]].clip(0, orig_h)

    finals = []
    for cid in np.unique(c):
        idx = np.where(c == cid)[0]
        keep = nms(b[idx], s[idx], nms_thre)
        if len(keep):
            finals.append(np.column_stack([
                b[idx][keep], s[idx][keep], np.full(len(keep), cid, dtype=np.float32)
            ]))
    if not finals:
        return np.zeros((0, 6), dtype=np.float32)
    out = np.vstack(finals).astype(np.float32)
    return out[np.argsort(-out[:, 4])]
