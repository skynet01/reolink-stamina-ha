"""Encode queries and camera frames in the same 512-dimensional space on CPU."""

import os
import re

from fastembed import ImageEmbedding, TextEmbedding
from huggingface_hub import snapshot_download
import numpy as np
from PIL import Image, ImageOps

# Spelled-out "remote control" counts only before a vehicle, so a TV remote stays a remote.
_RC = re.compile(
    r"\b(?:rc\b|r/c\b|remote[ -]control(?:led)?(?=\s+(?:toy|car|truck)\b))(?:\s+toy\b)?",
    re.IGNORECASE,
)


def _weights(name: str, revision: str) -> dict:
    return {
        "model_name": name,
        "specific_model_path": snapshot_download(
            name,
            revision=revision,
            allow_patterns=["*.json", "model.onnx"],
            cache_dir=os.getenv("FASTEMBED_CACHE_PATH"),
        ),
        "threads": 2,
        "providers": ["CPUExecutionProvider"],
    }


class Clip:
    """Keep the paired Qdrant ONNX models loaded between searches."""

    def __init__(self) -> None:
        """Download only at installation, using fixed revisions for vector compatibility."""
        self.images = ImageEmbedding(
            **_weights("Qdrant/clip-ViT-B-32-vision", "e0c24ed0fa57fa3e4f97f30de74c51d944036ace")
        )
        self.texts = TextEmbedding(
            **_weights("Qdrant/clip-ViT-B-32-text", "48ca1db27cb4063eb311ec2aa7f087a808112876")
        )

    def image(self, frame: Image.Image) -> np.ndarray:
        """Embed a frame with the visual encoder."""
        # Pad first so CLIP's square center crop preserves the edges of widescreen footage.
        square = ImageOps.pad(frame, (224, 224), color=(123, 117, 104))
        return next(iter(self.images.embed([square])))

    def text(self, query: str) -> np.ndarray:
        """Embed the query with the matching text encoder, helped by at most one extra prompt."""
        expanded, abbreviated = _RC.subn("remote controlled toy", query)
        # Keeping "rc" alongside its long form ranked worse than replacing it.
        prompts = [expanded] if abbreviated else [query, f"a photo of {query}"]
        vectors = np.stack(list(self.texts.embed(prompts)))
        mean = (vectors / np.linalg.norm(vectors, axis=1, keepdims=True)).mean(axis=0)
        return mean / np.linalg.norm(mean)
