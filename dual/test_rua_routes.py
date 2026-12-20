"""Exercise robot discovery and hot-plug without accessing a camera or a robot."""
import json
import unittest
from unittest.mock import Mock, patch

from dual import pair_video, publish_405, rua_routes


class CameraTests(unittest.TestCase):
    def discover(self, status, robots=None):
        with patch.object(rua_routes, "HTTPConnection") as connection:
            client = connection.return_value
            response = client.getresponse.return_value
            response.status = status
            response.read.return_value = json.dumps(robots).encode()
            try:
                return rua_routes.ze_prefix()
            finally:
                client.request.assert_called_once_with("GET", "/v1/robots")
                client.close.assert_called_once()

    def test_discovery(self):
        ze = {"id": "ze controller", "arms": [{"name": "ze"}]}
        ran = {"id": "right", "arms": [{"name": "ran"}]}
        self.assertEqual(self.discover(200, [ran, ze]), "/v1/robots/ze%20controller")
        self.assertEqual(self.discover(404), "")
        for bad in ([ran], [ze, ze], [dict(ze, arms=ran["arms"] + ze["arms"])]):
            with self.assertRaises(RuntimeError):
                self.discover(200, bad)
        for code in (403, 500):
            with self.assertRaises(RuntimeError):
                self.discover(code)

    def test_hotplug(self):
        data = {"devices": {"w": "USB相机"}, "selection": {"left_wrist": "w"}}
        with patch.object(publish_405, "request") as request, patch.object(publish_405.time, "sleep"):
            request.return_value = json.dumps(data)
            with self.assertRaisesRegex(RuntimeError, "Waiting for overview"):
                publish_405.connect_preview("overview", None)
            self.assertEqual(request.call_count, 1)
            data["devices"]["d"] = "Intel RealSense D405"
            request.return_value = json.dumps(data)
            self.assertEqual(publish_405.connect_preview("overview", None), "Intel RealSense D405")
            request.assert_called_with(18996, "/video", {"role": "overview", "index": "d"})
            data["selection"]["overview"] = "d"
            self.assertEqual(publish_405.match(data, "left_wrist", "USB相机"), "w")
            data["devices"].pop("d")
            request.return_value = json.dumps(data)
            with self.assertRaisesRegex(RuntimeError, "Camera changed"):
                publish_405.frame("overview", "Intel RealSense D405")
            data["devices"]["again"] = "RealSense D405"
            self.assertEqual(publish_405.match(data, "overview"), "again")
            data["devices"]["another"] = "RealSense 405"
            self.assertIsNone(publish_405.match(data, "overview"))

    def test_reconnect_between_scans(self):
        devices = {"d": "RealSense D405", "w": "USB Camera"}
        dead = Mock()
        dead.poll.return_value = 1
        with (
            patch.object(pair_video, "scan", return_value=devices),
            patch.object(pair_video, "devices", devices.copy()),
            patch.object(pair_video, "workers", {"overview": dead}),
            patch.object(pair_video, "selection", {"overview": "d", "left_wrist": "w"}),
            patch.object(pair_video, "frames", {}),
        ):
            result = pair_video.refresh()
            self.assertEqual(result["selection"], {"left_wrist": "w"})
            self.assertEqual(publish_405.match(result, "overview"), "d")
