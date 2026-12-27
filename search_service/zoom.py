"""Find what set a camera off, so that a small picture can show it up close."""

import logging
import os
from typing import NamedTuple

from huggingface_hub import hf_hub_download
import numpy as np
import onnxruntime
from PIL import Image

# D-FINE nano, Apache-2.0, 15 MB. About 25 ms a picture on an Apple M4. A published benchmark
# has it at 230 ms on the CPU of a Raspberry Pi 5, a quarter of what indexing one snapshot costs.
_MODEL = "onnx-community/dfine-nano-coco-ONNX"
_REVISION = "89df95b0e8575ff9879f13351bafe69bbe8e6823"
_SIDE = 640
_SCORE = 0.4
# Enough to recognise something that is always there, in a snapshot half the size.
FAINT = 0.25
# The COCO classes a recorder has a detection for.
_KINDS = {0: "person"}
_KINDS |= dict.fromkeys((1, 2, 3, 5, 7), "vehicle") | dict.fromkeys(range(14, 24), "animal")
# What a recorder reports when there is somebody to see.
_SAME = dict.fromkeys(("face", "visitor", "doorbell", "package"), "person")
# A person is more likely to be the reason than a car that happens to be there.
_LIKELY = {"person": 1.0, "animal": 0.9, "vehicle": 0.7}
# In how many of the camera's usual pictures something is in the same place if it belongs there.
# People have a favourite seat, so it takes more to be sure of what looks like one. On ten real
# cameras a statue was in 5 to 18 of 24, and somebody in the same seat in 3.
_FIXED = {"person": 5, "animal": 5, "vehicle": 3}
# The narrowest crop, as a part of the picture. Tighter ones are blurred, and lose the place.
_NARROWEST = 0.2
# Room left around it, and the shape of the picture in the list.
_ROOM = 1.15
_SHAPE = 4 / 3
# A crop nearly as large as the picture shows nothing new.
_WIDEST = 0.85

type Box = tuple[float, float, float, float]


class Found(NamedTuple):
    """One object, with its corners as parts of the picture's width and height."""

    kind: str
    score: float
    box: Box


class Detector:
    """Finds people, vehicles and animals on the CPU."""

    def __init__(self) -> None:
        """Download only at installation, like the search model."""
        options = onnxruntime.SessionOptions()
        options.intra_op_num_threads = 2
        self.session = onnxruntime.InferenceSession(
            hf_hub_download(
                _MODEL,
                "onnx/model.onnx",
                revision=_REVISION,
                cache_dir=os.getenv("FASTEMBED_CACHE_PATH"),
            ),
            options,
            providers=["CPUExecutionProvider"],
        )

    def __call__(self, image: Image.Image, score: float = _SCORE) -> list[Found]:
        """Return what is in the picture, the surest first and each object once."""
        small = image.convert("RGB").resize((_SIDE, _SIDE), Image.Resampling.BILINEAR)
        pixels = np.asarray(small, dtype=np.float32).transpose(2, 0, 1)[None] / 255
        logits, boxes = self.session.run(["logits", "pred_boxes"], {"pixel_values": pixels})
        scores = 1 / (1 + np.exp(-logits[0]))
        classes, best = scores.argmax(axis=1), scores.max(axis=1)
        found: list[Found] = []
        for index in np.argsort(-best):
            if best[index] < score:
                break
            kind = _KINDS.get(int(classes[index]))
            x, y, width, height = (float(value) for value in boxes[0][index])
            box = (
                max(0.0, x - width / 2),
                max(0.0, y - height / 2),
                min(1.0, x + width / 2),
                min(1.0, y + height / 2),
            )
            if kind and all(kind != other.kind or overlap(box, other.box) < 0.6 for other in found):
                found.append(Found(kind, float(best[index]), box))
        return found


def load() -> Detector | None:
    """Return the detector, or None where its model is missing. Pictures then stay whole."""
    try:
        return Detector()
    except Exception as error:  # whatever is wrong with it, search has to keep working
        logging.getLogger(__name__).warning(
            "No close-up thumbnails, the detector did not load: %s", type(error).__name__
        )
        return None


def overlap(one: Box, other: Box) -> float:
    """Return the shared area of two boxes as a part of the area they cover together."""
    width = min(one[2], other[2]) - max(one[0], other[0])
    height = min(one[3], other[3]) - max(one[1], other[1])
    if width <= 0 or height <= 0:
        return 0.0
    shared = width * height
    return shared / (_area(one) + _area(other) - shared)


def _area(box: Box) -> float:
    return (box[2] - box[0]) * (box[3] - box[1])


def _times(thing: Found, pictures: list[list[Found]]) -> int:
    """Return how many of these pictures show something in the same place.

    Whatever it is taken for: a statue is a person in one picture and a dog in the next.
    """
    return sum(
        any(overlap(thing.box, other.box) > 0.6 for other in picture) for picture in pictures
    )


def choose(
    stills: list[list[Found]], kinds: list[str], usual: list[list[Found]]
) -> tuple[int, Box] | None:
    """Return which still shows what set the camera off, and where.

    `kinds` is what the recorder detected. Only that counts, or anything when it only saw
    motion. `usual` is what other pictures of this camera show, hours apart: a parked car or
    a garden statue is in the same place in several. None means nothing stands out.
    """
    wanted = {_SAME.get(kind, kind) for kind in kinds} & _LIKELY.keys()
    ranked = []
    for index, still in enumerate(stills):
        others = [other for place, other in enumerate(stills) if place != index]
        for thing in still:
            if wanted and thing.kind not in wanted:
                continue
            if _times(thing, usual) >= _FIXED[thing.kind]:
                continue
            stays = len(others) > 1 and _times(thing, others) * 2 > len(others)
            if stays and thing.kind == "vehicle":
                continue
            weight = _LIKELY[thing.kind] * (0.6 if stays else 1)
            ranked.append((thing.score * weight, index, thing))
    if not ranked:
        return None
    _, index, chosen = max(ranked, key=lambda item: item[0])
    box = chosen.box
    # Two people talking belong in one picture, as long as that is still a close-up.
    for _, place, thing in ranked:
        if place == index and thing.kind == chosen.kind and thing.score >= 0.5:
            both = (
                min(box[0], thing.box[0]),
                min(box[1], thing.box[1]),
                max(box[2], thing.box[2]),
                max(box[3], thing.box[3]),
            )
            if max(both[2] - both[0], both[3] - both[1]) < 0.45:
                box = both
    return index, box


def crop(image: Image.Image, box: Box) -> Image.Image | None:
    """Return a 4:3 picture around the box, or None if that is most of the picture."""
    width, height = image.size
    wide, tall = (box[2] - box[0]) * width, (box[3] - box[1]) * height
    # The list shows a 4:3 picture, so one of that shape loses nothing there.
    high = min(max(_ROOM * tall, _ROOM * wide / _SHAPE, _NARROWEST * width / _SHAPE), height)
    across = min(high * _SHAPE, width)
    if across > _WIDEST * width and high > _WIDEST * height:
        return None
    left = min(max(0.0, ((box[0] + box[2]) * width - across) / 2), width - across)
    top = min(max(0.0, ((box[1] + box[3]) * height - high) / 2), height - high)
    return image.crop((round(left), round(top), round(left + across), round(top + high)))
