"""The station tests never start a service or access a USB device."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from dual import pair_video, publish_405, rua_routes, station


class StationTests(TestCase):
    def test_parked_at_boot(self):
        for simulation in (True, False):
            with TemporaryDirectory() as tmp:
                folder = Path(tmp)
                station.prepare(folder, simulation)
                config = json.loads((folder / "main.json").read_text())["configuration"]
                self.assertEqual(config, {"parked": True, "arms": {"hi": {}}})
                record = json.loads((folder / "controllers/main.json").read_text())
                self.assertEqual(record["controller"], "main")
                setup = record["provisioning"]
                self.assertEqual(setup["deployment"]["mode"], "stand_in" if simulation else "hardware")
                profiles = {n: a["profile"] for n, a in setup["arms"].items()}
                self.assertEqual(profiles, {"ze": "so101-sim-only-no-real-arm", "hi": "so101-sim-only-no-real-arm"}
                                 if simulation else {"ze": "ze.toml", "hi": "pair-hi.toml"})

    def test_only_one_station_robot(self):
        for names in (["hi"], ["ze"], ["hi", "ze"], ["ze", "hi"], ["ran"], ["ran", "ze"], ["arm"], ["ze", "ze"], []):
            robot = {"id": "station", "arms": [{"name": name} for name in names]}
            with patch.object(rua_routes, "request", return_value=json.dumps([robot])):
                if names and sorted(names) in (["hi"], ["ze"], ["hi", "ze"]):
                    self.assertEqual(rua_routes.station_prefix(), "/v1/robots/station")
                else:
                    with self.assertRaises(RuntimeError):
                        rua_routes.station_prefix()
        with patch.object(rua_routes, "request", return_value=json.dumps([robot, robot])):
            with self.assertRaises(RuntimeError):
                rua_routes.station_prefix()

    def test_identical_wrist_names_hardware_identity(self):
        with patch.object(pair_video, "CAPTURE", "mock-capture"), patch.object(
                pair_video.subprocess, "check_output", return_value=b'{"a":"USB Camera","b":"USB Camera","d":"RealSense D405"}'):
            devices = pair_video.scan()
            self.assertNotEqual(devices["a"], devices["b"])
            data = {"devices": devices, "selection": {}, "manual_wrists": True}
            self.assertEqual(publish_405.match(data, "overview"), "d")
            self.assertIsNone(publish_405.match(data, "right_wrist"))
            data["selection"] = {"left_wrist": "b", "right_wrist": "a"}
            self.assertEqual(publish_405.match(data, "left_wrist"), "b")
            self.assertEqual(publish_405.match(data, "right_wrist"), "a")
            with patch.object(pair_video, "devices", devices), patch.object(pair_video, "selection", data["selection"]):
                for role, source in [("left_wrist", "a"), ("right_wrist", "d"), ("overview", "b")]:
                    with self.assertRaises(ValueError):
                        pair_video.start(role, source)

    def test_distinct_station_tracks(self):
        roles = ("left_wrist", "overview", "right_wrist")
        self.assertEqual(tuple(publish_405.camera_role("station", role) for role in roles), roles)
        with self.assertRaises(ValueError):
            publish_405.camera_role("station", "wrist")
