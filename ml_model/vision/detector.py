"""Vehicle detection with YOLOX-Nano ONNX on CPU (onnxruntime).

Weights: yolox_nano.onnx, 0.91M params, 3.49 MB, Apache-2.0.
https://github.com/Megvii-BaseDetection/YOLOX/releases/tag/0.1.1rc0
"""

import os

import numpy as np
import onnxruntime as ort

from . import config
from .yolo import decode_raw, letterbox, postprocess

# COCO class names, in order (copied from yolox/data/datasets/coco_classes.py).
COCO_CLASSES = (
    "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train",
    "truck", "boat", "traffic light", "fire hydrant", "stop sign",
    "parking meter", "bench", "bird", "cat", "dog", "horse", "sheep", "cow",
    "elephant", "bear", "zebra", "giraffe", "backpack", "umbrella", "handbag",
    "tie", "suitcase", "frisbee", "skis", "snowboard", "sports ball", "kite",
    "baseball bat", "baseball glove", "skateboard", "surfboard",
    "tennis racket", "bottle", "wine glass", "cup", "fork", "knife", "spoon",
    "bowl", "banana", "apple", "sandwich", "orange", "broccoli", "carrot",
    "hot dog", "pizza", "donut", "cake", "chair", "couch", "potted plant",
    "bed", "dining table", "toilet", "tv", "laptop", "mouse", "remote",
    "keyboard", "cell phone", "microwave", "oven", "toaster", "sink",
    "refrigerator", "book", "clock", "vase", "scissors", "teddy bear",
    "hair drier", "toothbrush",
)


class VehicleDetector:
    """Loads yolox_nano.onnx once and runs detection on BGR frames."""

    def __init__(self, model_path=None):
        path = model_path or config.DETECTOR_PATH
        if not os.path.isfile(path):
            raise config.VisionError(
                f"Detector weights not found: {path} | "
                "Run: python -m ml_model.vision.download_models"
            )
        self.session = ort.InferenceSession(path, providers=["CPUExecutionProvider"])
        self.input_name = self.session.get_inputs()[0].name
        shape = self.session.get_inputs()[0].shape  # [1, 3, H, W]
        h = shape[2] if len(shape) > 2 else None
        self.size = int(h) if isinstance(h, int) and h > 0 else config.DET_INPUT_SIZE

        out_shape = self.session.get_outputs()[0].shape  # [1, A, 5+C]
        last = out_shape[-1] if out_shape else None
        n_cls = int(last) - 5 if isinstance(last, int) and last > 5 else 80

        if n_cls == len(COCO_CLASSES):
            self.class_names = COCO_CLASSES
            keep = [i for i, n in enumerate(COCO_CLASSES)
                    if n in config.COCO_VEHICLE_CLASSES]
            self.keep_class_ids = np.asarray(keep, dtype=int)
        elif n_cls == len(config.TYPE_CLASSES):
            # Fine-tuned 3-class model: hatchback / sedan / suv.
            self.class_names = tuple(config.TYPE_CLASSES)
            self.keep_class_ids = None
        else:
            self.class_names = tuple(f"class_{i}" for i in range(n_cls))
            self.keep_class_ids = None

    def detect(self, img_bgr):
        """Return a list of {box: [x1,y1,x2,y2], score, class} in pixel coords."""
        h0, w0 = img_bgr.shape[:2]
        blob, ratio = letterbox(img_bgr, self.size)
        raw = self.session.run(None, {self.input_name: blob})[0][0]
        decoded = decode_raw(raw, self.size)
        det = postprocess(
            decoded, h0, w0, ratio,
            config.DET_CONF_THRE, config.DET_NMS_THRE,
            keep_classes=self.keep_class_ids,
        )
        results = []
        for x1, y1, x2, y2, score, cid in det:
            results.append({
                "box": [float(x1), float(y1), float(x2), float(y2)],
                "score": float(score),
                "class": self.class_names[int(cid)],
            })
        return results
