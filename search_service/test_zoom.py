"""Check what a small picture closes in on, without the detection model."""

from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

import numpy as np
from PIL import Image

from search_service.zoom import Detector, Found, choose, crop, load

LEFT = (0.1, 0.4, 0.2, 0.8)
RIGHT = (0.7, 0.4, 0.8, 0.8)


class ZoomTest(TestCase):
    """What counts, where, and how close."""

    def test_only_what_the_recorder_detected_counts(self):
        """A person at the gate is not a reason to show the dog, nor the other way round."""
        still = [Found("person", 0.6, LEFT), Found("animal", 0.9, RIGHT)]
        self.assertEqual(choose([still], ["motion", "person"], []), (0, LEFT))
        self.assertEqual(choose([still], ["animal"], []), (0, RIGHT))
        # Whoever rings the bell or brings a parcel is a person.
        self.assertEqual(choose([still], ["doorbell"], []), (0, LEFT))
        self.assertEqual(choose([still], ["package"], []), (0, LEFT))
        self.assertIsNone(choose([still], ["vehicle"], []))
        # Plain motion, and kinds nothing is known about, take whatever is there.
        for kinds in ([], ["motion"], ["crossline"]):
            self.assertEqual(choose([still], kinds, []), (0, RIGHT))
        self.assertIsNone(choose([[]], ["person"], []))

    def test_what_is_always_there_is_not_the_reason(self):
        """A statue and a parked car stay put for days. Somebody's favourite chair does not."""
        statue, visitor = Found("person", 0.9, LEFT), Found("person", 0.5, RIGHT)
        # The same statue is taken for a dog now and then.
        usual = [[Found("animal", 0.3, LEFT)]] * 2 + [[statue]] * 3 + [[]] * 19
        self.assertEqual(choose([[statue, visitor]], ["person"], usual), (0, RIGHT))
        self.assertIsNone(choose([[statue]], ["person"], usual))
        self.assertEqual(choose([[statue]], ["person"], usual[2:]), (0, LEFT))
        car = Found("vehicle", 0.9, LEFT)
        self.assertIsNone(choose([[car]], ["vehicle"], [[car]] * 3))
        self.assertEqual(choose([[car]], ["vehicle"], [[car]] * 2), (0, LEFT))

    def test_the_still_with_the_movement_is_the_one(self):
        """Across several stills, what stays put gives way to what does not."""
        sitting, passing = Found("person", 0.8, LEFT), Found("person", 0.6, RIGHT)
        stills = [[sitting], [sitting], [sitting, passing], [sitting]]
        self.assertEqual(choose(stills, [], []), (2, RIGHT))
        self.assertEqual(choose(stills[:2], [], []), (0, LEFT))
        car = Found("vehicle", 0.9, LEFT)
        self.assertIsNone(choose([[car]] * 4, [], []))
        self.assertEqual(choose([[car], [], [], []], [], []), (0, LEFT))

    def test_people_together_share_the_picture(self):
        """Unless that would be most of the scene again."""
        near = Found("person", 0.6, (0.25, 0.4, 0.35, 0.8))
        still = [Found("person", 0.9, LEFT), near]
        self.assertEqual(choose([still], [], []), (0, (0.1, 0.4, 0.35, 0.8)))
        self.assertEqual(choose([[still[0], Found("person", 0.6, RIGHT)]], [], []), (0, LEFT))

    def test_the_crop_has_the_shape_of_the_list_and_stays_inside(self):
        """However small the thing is, and wherever it stands."""
        image = Image.new("RGB", (640, 360))
        self.assertEqual(crop(image, (0.5, 0.5, 0.51, 0.52)).size, (128, 96))
        for corner in ((0, 0, 0.1, 0.4), (0.9, 0.6, 1, 1)):
            width, height = crop(image, corner).size
            self.assertAlmostEqual(width / height, 4 / 3, delta=0.02)
        # Somebody as tall as the picture still gets the empty sides cut off.
        self.assertEqual(crop(image, (0.3, 0, 0.5, 1)).size, (480, 360))
        self.assertIsNone(crop(Image.new("RGB", (640, 480)), (0.05, 0.1, 0.95, 0.9)))

    def test_reading_the_model(self):
        """Boxes come out as corners, once per thing, without what no recorder detects."""
        logits = np.full((1, 5, 80), -9.0, dtype=np.float32)
        boxes = np.tile(np.array([0.5, 0.5, 0.2, 0.4], dtype=np.float32), (1, 5, 1))
        for row, (kind, score) in enumerate([(0, 1.0), (0, 2.0), (56, 3.0), (16, 0.0), (2, -1.0)]):
            logits[0, row, kind] = score
        boxes[0, 3] = 0.05, 0.5, 0.2, 0.2
        session = SimpleNamespace(run=lambda names, inputs: (logits, boxes))
        with (
            patch("search_service.zoom.hf_hub_download"),
            patch("search_service.zoom.onnxruntime.InferenceSession", return_value=session),
        ):
            detector = load()
        found = detector(Image.new("L", (320, 180)))
        self.assertEqual([thing.kind for thing in found], ["person", "animal"])
        np.testing.assert_allclose(found[0].box, (0.4, 0.3, 0.6, 0.7), atol=1e-6)
        self.assertEqual(found[1].box[0], 0)
        self.assertEqual(len(detector(Image.new("L", (320, 180)), score=0.25)), 3)

    def test_without_the_model(self):
        """Search keeps working, and pictures stay whole."""
        with (
            patch.object(Detector, "__init__", side_effect=OSError("offline")),
            self.assertLogs("search_service.zoom", "WARNING"),
        ):
            self.assertIsNone(load())
