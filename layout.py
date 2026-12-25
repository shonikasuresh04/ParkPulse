"""Floor-plan geometry for a zone.

The database stores *what* exists (zone, bay order, tier). This module turns
that into *where* it sits, so the console can draw a real 2D plan — two facing
rows with a drive lane, a perimeter ring with a turnaround, or a modular grid —
without shipping any hardcoded coordinates to the browser.
"""

from __future__ import annotations

import math

LANE_ARROWS = ("left", "right")


def _dual_row(count: int) -> dict:
    half = max(1, math.ceil(count / 2))
    cells = []
    for index in range(count):
        if index < half:
            cells.append({"index": index, "row": 0, "col": index, "side": "top"})
        else:
            # The far row is mirrored so the two rows face the lane.
            col = half - 1 - (index - half)
            cells.append({"index": index, "row": 2, "col": max(0, col), "side": "bottom"})
    return {
        "rows": 3,
        "cols": half,
        "cells": cells,
        "lanes": [{"row": 1, "span": half, "label": "Drive lane", "arrow": "right"}],
        "turnaround": None,
    }


def _perimeter(count: int) -> dict:
    width = max(3, math.ceil(count / 2) + 1)
    height = 3
    ring: list[tuple[int, int, str]] = []
    for col in range(width):
        ring.append((0, col, "top"))
    for row in range(1, height - 1):
        ring.append((row, width - 1, "right"))
    for col in range(width - 1, -1, -1):
        ring.append((height - 1, col, "bottom"))
    for row in range(height - 2, 0, -1):
        ring.append((row, 0, "left"))

    cells = [
        {"index": index, "row": ring[index][0], "col": ring[index][1], "side": ring[index][2]}
        for index in range(min(count, len(ring)))
    ]
    # Overflow (a very tall count) continues on the inner lane rather than
    # silently dropping bays.
    for index in range(len(ring), count):
        cells.append({"index": index, "row": 1, "col": index - len(ring), "side": "inner"})

    return {
        "rows": height,
        "cols": width,
        "cells": cells,
        "lanes": [{"row": 1, "span": width, "label": "Turnaround", "arrow": "left"}],
        "turnaround": {"row": 1, "col": 1, "span": max(1, width - 2)},
    }


def _grid(count: int, columns: int | None = None) -> dict:
    cols = columns or min(6, max(2, math.ceil(math.sqrt(count * 1.5))))
    rows = max(1, math.ceil(count / cols))
    cells = [
        {"index": index, "row": index // cols, "col": index % cols, "side": "grid"}
        for index in range(count)
    ]
    return {
        "rows": rows,
        "cols": cols,
        "cells": cells,
        "lanes": [],
        "turnaround": None,
    }


def _gates(gate_type: str, layout_type: str) -> list[dict]:
    if gate_type == "separate":
        return [
            {"kind": "entry", "side": "left", "label": "ENTRY", "direction": "in"},
            {"kind": "exit", "side": "right", "label": "EXIT", "direction": "out"},
        ]
    return [
        {"kind": "entry", "side": "left", "label": "ENTRY / EXIT", "direction": "both"},
    ]


def zone_plan(zone: dict, bays: list[dict]) -> dict:
    """Return geometry for one zone: grid size, bay cells, lanes and gates."""
    ordered = sorted(bays, key=lambda bay: bay.get("order_index") or bay["id"])
    count = len(ordered)

    layout_type = zone.get("layout_type") or "dual_row"
    if layout_type == "perimeter":
        shape = _perimeter(count)
    elif layout_type == "grid":
        shape = _grid(count)
    else:
        layout_type = "dual_row"
        shape = _dual_row(count)

    by_index = {cell["index"]: cell for cell in shape["cells"]}
    cells = []
    for position, bay in enumerate(ordered):
        cell = by_index.get(position, {"row": 0, "col": 0, "side": "top"})
        cells.append(
            {
                "bay_id": bay["id"],
                "label": bay["label"],
                "tier": bay["tier"],
                "order_index": bay.get("order_index", position + 1),
                "row": cell["row"],
                "col": cell["col"],
                "side": cell["side"],
            }
        )

    return {
        "layout_type": layout_type,
        "gate_type": zone.get("gate_type") or "combined",
        "grid": {"rows": shape["rows"], "cols": shape["cols"]},
        "cells": cells,
        "lanes": shape["lanes"],
        "turnaround": shape["turnaround"],
        "gates": _gates(zone.get("gate_type") or "combined", layout_type),
        "bay_count": count,
    }
