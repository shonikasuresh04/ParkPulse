"""Categorise a vehicle: SUV / sedan / hatchback.

Order of evidence:
1. Model class - if a fine-tuned 3-class detector was installed, trust it.
2. Measured dimensions from sizing.measure() using configurable thresholds.
3. "unknown" when nothing is available (caller falls back to any free slot).
"""

from . import config


def classify(dims, view=None, model_class=None):
    """Return (category, source). source is model | geometry | none."""
    if model_class in config.TYPE_CLASSES:
        return model_class, "model"

    if not dims:
        return "unknown", "none"

    view = view or config.CAMERA_VIEW
    span = dims["span_m"]
    h = dims["height_m"]

    if view == "side":
        if h >= config.SUV_MIN_HEIGHT or (
            span >= config.SUV_MIN_LENGTH and h >= config.SUV_SIDE_MIN_HEIGHT
        ):
            return "suv", "geometry"
        if span < config.HATCH_MAX_LENGTH and h < config.HATCH_SIDE_MAX_HEIGHT:
            return "hatchback", "geometry"
        return "sedan", "geometry"

    # front / default view: span = vehicle width
    if h >= config.SUV_MIN_HEIGHT or span >= config.SUV_MIN_WIDTH:
        return "suv", "geometry"
    if h < config.HATCH_MAX_HEIGHT and span < config.HATCH_MAX_WIDTH:
        return "hatchback", "geometry"
    return "sedan", "geometry"
