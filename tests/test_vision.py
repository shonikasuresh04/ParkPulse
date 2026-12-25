"""Tests for the ParkPulse vision pipeline.

Run from the repo root:  python -m pytest tests/ -q

No downloaded weights are required: ONNX models are faked with constant-output
graphs built at test time.
"""

import base64
import os
import sys

import numpy as np
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from ml_model import slot_allocation  # noqa: E402
from ml_model.vision import category, config, sizing, yolo  # noqa: E402
from ml_model.vision.plate import PlateOCR, _parse_flat_yaml  # noqa: E402

ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_"


# --------------------------------------------------------------------------- #
# helpers: fake ONNX models (constant outputs)
# --------------------------------------------------------------------------- #

def _save_const_model(path, input_name, input_shape, input_type,
                      output_name, output_shape, output_values):
    import onnx
    from onnx import TensorProto, helper

    value = helper.make_tensor(
        "value", TensorProto.FLOAT, output_shape, output_values.flatten().tolist()
    )
    node = helper.make_node("Constant", [], [output_name], value=value)
    graph = helper.make_graph(
        [node],
        "fake_model",
        [helper.make_tensor_value_info(input_name, input_type, input_shape)],
        [helper.make_tensor_value_info(output_name, TensorProto.FLOAT, output_shape)],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)])
    model.ir_version = 10
    onnx.save(model, str(path))


@pytest.fixture
def fake_detector_path(tmp_path):
    """YOLOX-Nano shaped model that always reports one car near the centre."""
    a, c = 3549, 85  # 416 input: 52^2 + 26^2 + 13^2 anchors, 4+1+80 channels
    data = np.zeros((1, a, c), dtype=np.float32)
    idx = 26 * 52 + 26  # stride-8 cell (row 26, col 26)
    data[0, idx, 0] = 0.5                       # x offset -> 26.5 * 8 = 212
    data[0, idx, 1] = 0.5                       # y offset -> 26.5 * 8 = 212
    data[0, idx, 2] = float(np.log(200 / 8))    # w -> 200 px
    data[0, idx, 3] = float(np.log(80 / 8))     # h -> 80 px
    data[0, idx, 4] = 0.95                      # objectness
    data[0, idx, 5 + 2] = 0.90                  # class "car"
    path = tmp_path / "fake_yolox.onnx"
    _save_const_model(path, "images", [1, 3, 416, 416], 1,  # float32
                      "output", [1, a, c], data)
    return str(path)


@pytest.fixture
def fake_ocr(tmp_path):
    """Plate OCR shaped model that always spells AB1234 (padded to 10 slots)."""
    slots, vocab = 10, len(ALPHABET)
    target = "AB1234" + "_" * (slots - 6)
    data = np.full((1, slots, vocab), -5.0, dtype=np.float32)
    for i, ch in enumerate(target):
        data[0, i, ALPHABET.index(ch)] = 8.0
    model_path = tmp_path / "fake_plate.onnx"
    _save_const_model(model_path, "input", [1, 64, 128, 3], 2,  # uint8
                      "plate", [1, slots * vocab], data)
    cfg_path = tmp_path / "fake_plate.yaml"
    cfg_path.write_text(
        "max_plate_slots: 10\n"
        f"alphabet: '{ALPHABET}'\n"
        "pad_char: '_'\n"
        "img_height: 64\n"
        "img_width: 128\n"
        "image_color_mode: rgb\n",
        encoding="utf-8",
    )
    return str(model_path), str(cfg_path)


# --------------------------------------------------------------------------- #
# letterbox / decode / NMS
# --------------------------------------------------------------------------- #

def test_letterbox_top_left_pad():
    img = np.full((480, 640, 3), 200, dtype=np.uint8)
    blob, ratio = yolo.letterbox(img, 416)
    assert ratio == pytest.approx(0.65)
    assert blob.shape == (1, 3, 416, 416)
    assert blob.dtype == np.float32
    # content starts top-left; padded rows at the bottom are 114
    assert blob[0, 0, 0, 0] == 200
    assert blob[0, 0, 415, 415] == 114


def test_decode_and_postprocess_single_car():
    raw = np.zeros((3549, 85), dtype=np.float32)
    idx = 26 * 52 + 26
    raw[idx, 0], raw[idx, 1] = 0.5, 0.5
    raw[idx, 2] = np.log(200 / 8)
    raw[idx, 3] = np.log(80 / 8)
    raw[idx, 4] = 0.95
    raw[idx, 5 + 2] = 0.90

    decoded = yolo.decode_raw(raw, 416)
    assert decoded[idx, 0] == pytest.approx(212)
    assert decoded[idx, 1] == pytest.approx(212)
    assert decoded[idx, 2] == pytest.approx(200)
    assert decoded[idx, 3] == pytest.approx(80)

    det = yolo.postprocess(decoded, 416, 416, ratio=1.0,
                           conf_thre=0.3, nms_thre=0.45,
                           keep_classes=np.array([2]))
    assert len(det) == 1
    x1, y1, x2, y2, score, cid = det[0]
    assert (x1, y1, x2, y2) == pytest.approx((112, 172, 312, 252))
    assert score == pytest.approx(0.855, abs=1e-3)
    assert int(cid) == 2


def test_nms_suppresses_overlap():
    boxes = np.array([[10, 10, 110, 110], [15, 15, 115, 115],
                      [300, 300, 400, 400]], dtype=np.float32)
    scores = np.array([0.9, 0.8, 0.7], dtype=np.float32)
    keep = yolo.nms(boxes, scores, 0.45)
    assert list(keep) == [0, 2]


# --------------------------------------------------------------------------- #
# sizing / category
# --------------------------------------------------------------------------- #

def test_sizing_measures_known_rectangle(monkeypatch):
    monkeypatch.setattr(config, "IMAGE_POINTS",
                        [[100.0, 400.0], [500.0, 400.0], [400.0, 200.0], [200.0, 200.0]])
    monkeypatch.setattr(config, "WORLD_POINTS",
                        [[-1.0, 4.0], [1.0, 4.0], [1.0, 6.0], [-1.0, 6.0]])
    sizing.reset_calibration()

    dims = sizing.measure([100.0, 300.0, 500.0, 400.0], (480, 640, 3))
    assert dims is not None
    assert dims["span_m"] == pytest.approx(2.0, abs=0.05)
    assert dims["height_m"] > 0
    assert dims["depth_m"] == pytest.approx(4.0, abs=0.05)

    sizing.reset_calibration()


def test_sizing_disabled_returns_none(monkeypatch):
    monkeypatch.setattr(config, "CALIBRATION_ENABLED", False)
    sizing.reset_calibration()
    assert sizing.measure([10, 10, 100, 100], (480, 640, 3)) is None
    sizing.reset_calibration()


def test_category_front_view_rules():
    c = category.classify
    assert c({"span_m": 1.60, "height_m": 1.62})[0] == "suv"
    assert c({"span_m": 1.86, "height_m": 1.50})[0] == "suv"
    assert c({"span_m": 1.70, "height_m": 1.45})[0] == "hatchback"
    assert c({"span_m": 1.76, "height_m": 1.45})[0] == "sedan"
    assert c({"span_m": 1.70, "height_m": 1.55})[0] == "sedan"


def test_category_side_view_rules():
    c = category.classify
    assert c({"span_m": 4.60, "height_m": 1.60}, view="side")[0] == "suv"
    assert c({"span_m": 4.60, "height_m": 1.53}, view="side")[0] == "suv"
    assert c({"span_m": 4.20, "height_m": 1.45}, view="side")[0] == "hatchback"
    assert c({"span_m": 4.50, "height_m": 1.45}, view="side")[0] == "sedan"


def test_category_model_class_wins_and_unknown():
    assert category.classify(None, model_class="suv") == ("suv", "model")
    assert category.classify(None) == ("unknown", "none")


# --------------------------------------------------------------------------- #
# plate OCR
# --------------------------------------------------------------------------- #

def test_plate_yaml_parser(tmp_path):
    p = tmp_path / "c.yaml"
    p.write_text(
        "# comment\nmax_plate_slots: 10\nalphabet: 'ABC_'\npad_char: '_'\n"
        "img_height: 64\nimg_width: 128\nimage_color_mode: rgb\n",
        encoding="utf-8",
    )
    vals = _parse_flat_yaml(p)
    assert vals["max_plate_slots"] == "10"
    assert vals["alphabet"] == "ABC_"
    assert vals["image_color_mode"] == "rgb"


def test_plate_ocr_reads_constant_model(fake_ocr):
    model_path, cfg_path = fake_ocr
    ocr = PlateOCR(model_path, cfg_path)
    crop = np.random.randint(0, 255, (40, 160, 3), dtype=np.uint8)
    res = ocr.read(crop)
    assert res["text"] == "AB1234"
    assert res["confidence"] > 0.9


def test_missing_weights_raise_vision_error():
    from ml_model.vision.detector import VehicleDetector
    from ml_model.vision.config import VisionError

    with pytest.raises(VisionError, match="download_models"):
        VehicleDetector("/nonexistent/yolox.onnx")


# --------------------------------------------------------------------------- #
# slot allocation
# --------------------------------------------------------------------------- #

def test_allocation_by_category():
    assert slot_allocation.allocate("suv", set()) == 1
    assert slot_allocation.allocate("sedan", set()) == 5
    assert slot_allocation.allocate("hatchback", set()) == 9


def test_allocation_escalates_when_tier_full():
    occupied = set(range(9, 13))          # small tier full
    assert slot_allocation.allocate("hatchback", occupied) == 5
    occupied = set(range(1, 9))           # large + medium full
    assert slot_allocation.allocate("suv", occupied) is None
    occupied = set(range(5, 13))          # medium + small full
    assert slot_allocation.allocate("sedan", occupied) == 1


def test_allocation_unknown_and_full_lot():
    assert slot_allocation.allocate("unknown", set()) == 5
    assert slot_allocation.allocate("suv", set(range(1, 13))) is None


# --------------------------------------------------------------------------- #
# pipeline end-to-end with fake models
# --------------------------------------------------------------------------- #

def test_pipeline_end_to_end(fake_detector_path, fake_ocr, monkeypatch):
    monkeypatch.setattr(config, "IMAGE_POINTS",
                        [[100.0, 400.0], [500.0, 400.0], [400.0, 200.0], [200.0, 200.0]])
    monkeypatch.setattr(config, "WORLD_POINTS",
                        [[-1.0, 4.0], [1.0, 4.0], [1.0, 6.0], [-1.0, 6.0]])
    sizing.reset_calibration()

    from ml_model.vision.detector import VehicleDetector
    from ml_model.vision.pipeline import process_frame

    img = np.full((480, 640, 3), 90, dtype=np.uint8)
    detector = VehicleDetector(fake_detector_path)
    ocr = PlateOCR(*fake_ocr)
    result = process_frame(img, detector=detector, ocr=ocr)

    assert len(result["vehicles"]) == 1
    v = result["vehicles"][0]
    assert v["class"] == "car"
    assert v["category"] in ("suv", "sedan", "hatchback")
    assert v["dims"] is not None
    assert v["plate"]["text"] == "AB1234"
    assert result["timing_ms"]["total"] > 0
    sizing.reset_calibration()


# --------------------------------------------------------------------------- #
# Flask /api/scan endpoint
# --------------------------------------------------------------------------- #

def _png_data_url(img):
    import cv2

    ok, buf = cv2.imencode(".png", img)
    assert ok
    b64 = base64.b64encode(buf.tobytes()).decode()
    return f"data:image/png;base64,{b64}"


def _fake_frame_result(**overrides):
    vehicle = {
        "box": [100.0, 80.0, 500.0, 360.0],
        "score": 0.9,
        "class": "car",
        "dims": {"span_m": 1.76, "height_m": 1.45, "depth_m": 5.0},
        "category": "sedan",
        "category_source": "geometry",
        "plate": {"text": "AB1234", "confidence": 0.97, "box": [200, 300, 320, 330]},
    }
    vehicle.update(overrides)
    return {"vehicles": [vehicle], "timing_ms": {"total": 12.3}}


@pytest.fixture
def client(tmp_path, monkeypatch):
    import app as app_module

    db_path = str(tmp_path / "test.db")
    monkeypatch.setattr(app_module, "DATABASE", db_path)
    app_module.create_tables()
    app_module.app.config["TESTING"] = True
    return app_module.app.test_client()


def test_scan_entry_then_exit(client, monkeypatch):
    import ml_model.vision.pipeline as pipeline_mod

    monkeypatch.setattr(pipeline_mod, "process_frame",
                        lambda img, **kw: _fake_frame_result())
    img = _png_data_url(np.zeros((120, 160, 3), dtype=np.uint8))

    # entry -> allocates medium slot 5 for a sedan
    resp = client.post("/api/scan", json={"image": img, "phase": "entry"})
    data = resp.get_json()
    assert resp.status_code == 200, data
    assert data["plate"] == "AB1234"
    assert data["category"] == "sedan"
    assert data["slot"] == 5

    # duplicate entry is rejected
    resp = client.post("/api/scan", json={"image": img, "phase": "entry"})
    assert resp.status_code == 400

    # exit -> frees the slot, writes history with status Completed
    resp = client.post("/api/scan", json={"image": img, "phase": "exit"})
    data = resp.get_json()
    assert resp.status_code == 200, data
    assert data["slot"] == 5

    import sqlite3

    import app as app_module

    conn = sqlite3.connect(app_module.DATABASE)
    assert conn.execute("SELECT COUNT(*) FROM bookings").fetchone()[0] == 0
    status = conn.execute("SELECT status FROM parking_history").fetchone()[0]
    conn.close()
    assert status == "Completed"


def test_scan_suv_gets_large_slot(client, monkeypatch):
    import ml_model.vision.pipeline as pipeline_mod

    monkeypatch.setattr(
        pipeline_mod, "process_frame",
        lambda img, **kw: _fake_frame_result(
            category="suv",
            dims={"span_m": 1.92, "height_m": 1.72, "depth_m": 5.0},
        ),
    )
    img = _png_data_url(np.zeros((120, 160, 3), dtype=np.uint8))
    resp = client.post("/api/scan", json={"image": img, "phase": "entry"})
    assert resp.get_json()["slot"] == 1


def test_scan_no_vehicle_returns_422(client, monkeypatch):
    import ml_model.vision.pipeline as pipeline_mod

    monkeypatch.setattr(pipeline_mod, "process_frame",
                        lambda img, **kw: {"vehicles": [], "timing_ms": {"total": 1.0}})
    img = _png_data_url(np.zeros((120, 160, 3), dtype=np.uint8))
    resp = client.post("/api/scan", json={"image": img, "phase": "entry"})
    assert resp.status_code == 422


def test_scan_without_weights_returns_503(client):
    if os.path.isfile(config.DETECTOR_PATH):
        pytest.skip("weights downloaded on this machine")
    img = _png_data_url(np.zeros((120, 160, 3), dtype=np.uint8))
    resp = client.post("/api/scan", json={"image": img, "phase": "entry"})
    data = resp.get_json()
    assert resp.status_code == 503
    assert "download_models" in data["message"]


def test_scan_bad_image_returns_400(client):
    resp = client.post("/api/scan", json={"image": "data:image/png;base64,AAAA",
                                          "phase": "entry"})
    assert resp.status_code == 400
