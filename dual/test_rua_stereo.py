"""Offline stereo regression tests. No hardware, server, credentials or model calls."""
from dataclasses import replace
from io import BytesIO
import json
import math
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from uuid import uuid4

import numpy as np
from PIL import Image

from dual import d405, pair_video as video, rua_stereo as s
from skills.stereo_point import IDENTITY, compose

FIXED = [[0, 0, 1, .05], [1, 0, 0, -.1], [0, 1, 0, .025], [0, 0, 0, 1]]
IDS = dict(overview="d", left_wrist="l", right_wrist="r")
DEVICES = dict(selection=IDS, devices=dict(d="D405", l="USB", r="USB"), d405_serial="sensor")
INTRINSICS = dict(fx=500, fy=500, cx=320, cy=240, dist=[0]*5)


def shift(x=0, y=0, z=0):
    return s.xyz_rpy([x, y, z], [0, 0, 0])


def depth():
    return d405.AlignedDepth("sensor", np.full((480, 640), 4030, np.uint16),
                             .0001, shift(z=.003), 56)


def report():
    return dict(world="hi base_link", image_size=[640, 480], verdict="good",
                cameras={k: INTRINSICS for k in ("overview", "ze_wrist", "hi_wrist")},
                ze_base=dict(matrix=shift(y=.155)), overview_camera=dict(matrix=FIXED),
                hi_wrist_mount=dict(matrix=shift(x=.01)), ze_wrist_mount=dict(matrix=shift(x=.01)))


def marks(u=420, v=290, offset=125):
    return dict(fixed=[u, v], wrist=[u-offset, v])


def pair(x=.1):
    r = report()
    return s.optics(r, "overview", FIXED), s.optics(r, "hi_wrist", compose(FIXED, shift(x=x)))


def state(arm, stamp):
    # The fixed transform cycles xyz. The gripper is 90 mm along the optical X axis.
    # With its 10 mm mount and 20 mm TCP offset this gives 100 mm stereo baseline.
    return dict(arm=arm, sampled_unix_nano=stamp, revision=1, mode="disabled",
                measured_joints=[0]*5, base_pose=dict(position_meters=[0, .15 if arm == "ze" else 0, 0],
                                                      yaw_radians=0),
                tool=dict(position=[.05, .01, .025], quaternion=[.5, .5, .5, .5]))


class Measurement(unittest.TestCase):
    def test_each_wrist_uses_optical_depth_not_range_or_world_height(self):
        for baseline, px in ((.1, 125), (-.1, -125)):
            result = s.measure(pair(baseline), depth(), dict(point=marks(offset=px), axes=None))
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["xyz_mm"], [450, -20, 65])
            self.assertEqual(result["frame"], "hi_base")
            self.assertEqual(result["depth_checks"][0]["triangulated_z_mm"], 403)
            self.assertIsNone(result["R_hi_from_feature"])

    def test_pose_checks_every_landmark_and_rejects_degenerate_axes(self):
        d = depth()
        axes = dict(x=marks(445), xy=marks(v=315))
        value = dict(point=marks(), axes=axes)
        result = s.measure(pair(), d, value)
        np.testing.assert_allclose(result["R_hi_from_feature"], np.array(FIXED)[:3, :3], atol=1e-9)
        self.assertEqual(len(result["depth_checks"]), 3)
        d.raw[314:317, 419:422] += 120
        self.assertRejected(s.measure(pair(), d, value))
        for xy in (marks(470), marks(424, 291)):
            axes["xy"] = xy
            self.assertRejected(s.measure(pair(), depth(), value))

    def assertRejected(self, result):
        self.assertFalse(result["ok"], result)
        self.assertNotIn("xyz_m", result)
        self.assertNotIn("xyz_mm", result)
        self.assertNotIn("R_hi_from_feature", result)

    def test_no_coordinate_on_invalid_depth_or_bad_rays(self):
        for center in (0, 4500):
            d = depth()
            d.raw[290, 420] = center
            self.assertRejected(s.measure(pair(), d, dict(point=marks(), axes=None)))
        d = depth()
        d.raw[289:292, 419:422] += 100
        self.assertTrue(s.measure(pair(), d, dict(point=marks(), axes=None))["ok"])
        d.raw[289:292, 419:422] += 10
        result = s.measure(pair(), d, dict(point=marks(), axes=None))
        self.assertRejected(result)
        self.assertEqual(result["depth_checks"][0]["difference_mm"], 11)
        for p in (marks(offset=0), marks(offset=-125), marks(u=650), marks(v=math.nan),
                  dict(fixed=[420, 290], wrist=[295, 350]), dict(marks(), depth=403)):
            self.assertRejected(s.measure(pair(), depth(), dict(point=p, axes=None)))

    def test_framed_rgb_depth_pipe_and_rgb_fallback(self):
        pipe = BytesIO()
        d405.encode(pipe, 10., b"jpeg", depth())
        pipe.write(b"\nfallback")
        pipe.seek(0)
        (stamp, jpeg, d), = d405.decode(pipe)
        self.assertEqual((stamp, jpeg, d.number, d.serial), (10., b"jpeg", 56, "sensor"))
        self.assertAlmostEqual(s.depth_at(d, (420, 290)), 403)
        self.assertEqual(pipe.read(), b"fallback")
        self.assertFalse(list(d405.decode(BytesIO(pipe.getvalue()[:400]))))


class Capture(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "binding.json"
        xml = Path(tmp.name) / "test.urdf"
        xml.write_text('<robot><joint name="gripper_frame_joint" type="fixed">'
                       '<parent link="gripper_link"/><child link="gripper_frame_link"/>'
                       '<origin xyz=".02 0 0" rpy="0 0 0"/></joint></robot>')
        self.enterContext(patch.dict(s.URDF, ze=xml, hi=xml))
        self.clock = self.enterContext(patch.object(s.time, "monotonic", return_value=10.))
        jpeg = BytesIO()
        Image.new("RGB", (640, 480)).save(jpeg, format="JPEG")
        frames = {k: (10., jpeg.getvalue()) for k in ("overview", "right_wrist")}
        self.enterContext(patch.multiple(video, selection=dict(IDS), rgbd=depth(), frames=frames))
        self.session = s.StereoSession(self.path)
        self.req = dict(robot=str(uuid4()), run=str(uuid4()), wrist="right_wrist", measurement=None)

    def test_binding_quality_identity_and_no_overwrite(self):
        self.assertFalse(self.session.invoke(self.req)["ok"])
        for invalid in (dict(verdict="redo"), dict(simulation=True), dict(mode="demo"),
                        dict(motion_allowed=False), dict(world="ze"), dict(image_size=[800, 600])):
            with self.assertRaises(ValueError):
                s.bind(dict(report(), **invalid), DEVICES, self.path)
        with self.assertRaises(ValueError):
            s.bind(report(), dict(DEVICES, d405_serial=None), self.path)
        s.bind(report(), DEVICES, self.path)
        with self.assertRaises(FileExistsError):
            s.bind(report(), DEVICES, self.path)
        binding = json.loads(self.path.read_text())
        for ids, sensor in ((dict(IDS, left_wrist="r"), "sensor"), (IDS, "other")):
            with self.assertRaises(ValueError):
                s.calibrated_pair(binding, "left_wrist", state("ze", 1), ids, sensor)
        # The station uses 150 mm. Measured base spacing is 155 mm. Correct exactly once.
        _, left = s.calibrated_pair(binding, "left_wrist", state("ze", 1), IDS, "sensor")
        self.assertAlmostEqual(left["T_world_from_camera"][1][3], .005)

    def snapshot(self):
        s.bind(report(), DEVICES, self.path)
        with patch.object(s, "read_arm", side_effect=[state("hi", 1), state("hi", 2)]):
            reply = self.session.invoke(self.req)
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(set(reply["images"]), {"overview", "right_wrist"})
        return dict(self.req, measurement=dict(frame_id=reply["frame_id"], point=marks(), axes=None))

    def test_same_frames_only_and_static_arm(self):
        req = self.snapshot()
        video.rgbd = replace(depth(), raw=np.zeros((480, 640), np.uint16), number=59)
        with patch.object(s, "read_arm", return_value=state("hi", 3)) as read:
            result = self.session.invoke(req)
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["xyz_mm"], [450, -20, 65])
            self.assertEqual(result["d405_frame"], 56)
            read.return_value["measured_joints"][3] = .02
            self.assertFalse(self.session.invoke(req)["ok"])
        for invalid in (dict(run=str(uuid4())), dict(robot=str(uuid4())), dict(wrist="left_wrist")):
            self.assertFalse(self.session.invoke(dict(req, **invalid))["ok"])
        video.selection["overview"] = "other"
        self.assertIn("assignment", self.session.invoke(req)["error"])
        self.clock.return_value += s.TTL_SECONDS + 1
        self.assertIn("Stale", self.session.invoke(req)["error"])

    def test_asynchronous_pair_and_stale_feedback(self):
        s.bind(report(), DEVICES, self.path)
        video.frames["overview"] = (10.08, video.frames["overview"][1])
        with patch.object(s, "read_arm", return_value=state("hi", 1)):
            self.clock.side_effect = [10., 10.09, 12.]
            self.assertIn("50 ms", self.session.invoke(self.req)["error"])
        for a in (state("hi", 1), dict(state("hi", s.time.time_ns()), mode="moving")):
            with patch.object(s, "request", return_value=json.dumps(dict(arms=[a]))):
                with self.assertRaises(ValueError):
                    s.read_arm(self.req["robot"], "right_wrist")


if __name__ == "__main__":
    unittest.main()
