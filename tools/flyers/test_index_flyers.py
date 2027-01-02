import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from index_flyers import generate, gs_point, gs_positions, lotte_edition


class IndexTest(unittest.TestCase):
    def test_right_then_left_relative_to_each_panel(self):
        self.assertEqual(gs_point(1, .75, .3), (0, .5, .3))
        self.assertEqual(gs_point(1, .25, .3), (1, .5, .3))
        self.assertEqual(gs_point(2, .5, .3), (2, 0, .3))
        self.assertEqual(gs_point(2, .125, .4), (3, .25, .4))

    def test_price_center_needs_matching_label_in_both_passes(self):
        row = dict(name="농가 사과(봉)", price=9900, readings=["9,900", "9900"],
                   evidence=[], page=1, x=.7, y=.2, quantity=None)
        label = [dict(text="농가 사과", x=.71, y=.24)]
        numbers = [dict(x=.7, y=.2, w=.1, h=.04)]
        def positions(other):
            return list(gs_positions([row], [(label, other, numbers)], "2027-01-02", "2027-01-05"))
        self.assertEqual(positions([]), [])
        match, = positions(label)
        self.assertEqual((match["page"], match["x"], match["y"]), (0, .5, .22))
        row["evidence"] = ["1/1(금)~1/2(토)"]
        self.assertEqual(positions(label), [])

    def test_lotte_binds_every_page_in_display_order(self):
        base = "https://lottemartgo-prod-bucket.s3.ap-northeast-2.amazonaws.com/leaflet/"
        data = dict(images=[base + "2.jpg", base + "1.jpg"], descriptions=["", ""],
                    start="2027-01-01", end="2027-01-05")
        with TemporaryDirectory() as root, patch("index_flyers.OUT", Path(root)), \
                patch("index_flyers.lotte.collect", return_value=data), \
                patch("index_flyers.urlopen") as download, \
                patch("index_flyers.subprocess.check_output", return_value=b"[[],[]]"):
            download.return_value.__enter__.return_value.read.return_value = b"\xff\xd8test"
            edition = lotte_edition("2027-01-02")
            self.assertEqual(edition["files"], ["2.jpg", "1.jpg"])
            self.assertEqual(edition["id"], "2.jpg")

    def test_partial_failure_preserves_only_unexpired_editions(self):
        def edition(key):
            return dict(id=key, pages=4, start="2027-01-01", end="2027-01-05", offers=[{}])
        with TemporaryDirectory() as root, patch("index_flyers.gs_edition") as gs, patch("index_flyers.lotte_edition") as lotte:
            target = Path(root) / "flyers.json"
            gs.return_value = edition("a")
            lotte.return_value = edition("b")
            generate(target, "2027-01-01")
            gs.side_effect = ValueError("bad pdf")
            lotte.return_value = edition("c")
            with self.assertRaises(SystemExit):
                generate(target, "2027-01-02")
            self.assertEqual([e["id"] for e in json.loads(target.read_bytes())["editions"]], ["a", "c"])
            lotte.return_value = dict(edition("d"), start="2027-01-06", end="2027-01-10")
            with self.assertRaises(SystemExit):
                generate(target, "2027-01-06")
            self.assertEqual([e["id"] for e in json.loads(target.read_bytes())["editions"]], ["d"])

    def test_single_chain_keeps_the_other_until_it_expires(self):
        def edition(key):
            return dict(id=key, pages=4, start="2027-01-01", end="2027-01-05", offers=[{}])
        with TemporaryDirectory() as root, patch("index_flyers.gs_edition") as gs, patch("index_flyers.lotte_edition") as lotte:
            target = Path(root) / "flyers.json"
            gs.return_value = edition("a")
            lotte.return_value = edition("b")
            generate(target, "2027-01-01")
            lotte.reset_mock()
            gs.return_value = edition("c")
            generate(target, "2027-01-02", ("gsfresh",))
            self.assertEqual([e["id"] for e in json.loads(target.read_bytes())["editions"]], ["c", "b"])
            gs.return_value = dict(edition("d"), start="2027-01-06", end="2027-01-10")
            generate(target, "2027-01-06", ("gsfresh",))
            self.assertEqual([e["id"] for e in json.loads(target.read_bytes())["editions"]], ["d"])
            lotte.assert_not_called()
