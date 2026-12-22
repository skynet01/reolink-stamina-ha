"""Map search words onto the journal's detection kinds."""

from unittest import TestCase

from search_service.labels import arrival_query, query_kinds


class QueryKindsTest(TestCase):
    """Only words a Reolink detector could have labelled count."""

    def test_kinds(self):
        """Cover each kind, plurals and queries without label words."""
        for query, kinds in {
            "car arriving home": {"vehicle"},
            "white SUV in the driveway": {"vehicle"},
            "Trucks": {"vehicle"},
            "dog in the yard": {"animal"},
            "someone at the door": {"person", "face", "doorbell"},
            "people with a dog": {"person", "face", "doorbell", "animal"},
            "delivery": {"package"},
            "visitor": {"doorbell"},
            "person playing with rc truck": {"person", "face", "doorbell"},
            "toy car": set(),
            "remote control car": set(),
            "rain at night": set(),
            "cartoon": set(),
            "carácter": set(),
            "猫, cat": {"animal"},
        }.items():
            self.assertEqual(query_kinds(query), kinds, query)

    def test_arrival_questions(self):
        """Keep qualifiers and map common delivery questions to parcels."""
        for text in (
            "packages arrive",
            "parcel get delivered",
            "Amazon deliver",
            "box dropped off",
        ):
            prompt, kind = arrival_query(text)
            self.assertEqual(kind, "package")
            self.assertIn("package", prompt)
        for text, prompt in {
            "Amazon delivered": "Amazon courier delivering a package",
            "the car pulled in": "car arriving home",
            "blue package delivered": "blue package delivered",
        }.items():
            self.assertEqual(arrival_query(text)[0], prompt)
        self.assertEqual(arrival_query("white van arriving"), ("white van arriving", "vehicle"))
        self.assertEqual(arrival_query("toy car"), ("toy car", None))
