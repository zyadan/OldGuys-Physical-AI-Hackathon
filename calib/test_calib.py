"""Offline checks on a pretend station with known truth. No hardware, no RUA."""
import math
from pathlib import Path
import unittest

import cv2
import numpy as np

from calib import geometry as g
from calib import plan, sim, solve

ROOT = Path(__file__).resolve().parents[1]
URDF = ROOT / "rua/robots/so101/model/robot-soft-gripper-camera.urdf"
STOCK = ROOT / "rua/robots/so101/model/robot.urdf"
URDFS = dict(ran=URDF, ze=URDF)


def gray(world, role):
    return cv2.imdecode(np.frombuffer(world.frame(role), np.uint8), cv2.IMREAD_GRAYSCALE)


def collect(world, name, role):
    """The capture loop of the app, without threads or waiting."""
    arm = world.arms[name]
    arm.enable()
    planner, blind = plan.Planner(arm.kin, sim.SIZE), 0
    while True:
        blind += planner.add(arm.state()["joints"], g.detect(gray(world, role))) == "blind"
        target, _ = planner.next()
        if target is None:
            break
        ok, detail = arm.move(target, speed_deg=2000)
        assert ok, detail
    return planner.samples, blind


class Geometry(unittest.TestCase):
    def test_forward_kinematics_matches_a_recorded_rua_pose(self):
        # Reference measured_joints and the gripper_frame_link position RUA reported.
        q = [0.29696023442558567, -0.48746098350909317, 0.4536260632677107, 1.6609398501832984, -1.216124226665159]
        tool = [0.16098921488123358, -0.02975594044459104, 0.08010402037389582]
        np.testing.assert_allclose(g.Arm(STOCK).fk(q, g.TOOL)[:3, 3], tool, atol=1e-6)

    def test_board_orientation_is_unique_from_any_side(self):
        rng = np.random.default_rng(0)
        K, dist = g.guess_K(sim.SIZE, 500), np.zeros(5)
        for turn in range(8):
            T = g.transform(g.rot([0, 0, turn * math.pi / 4]) @ g.rpy(math.pi + .3, .2, 0), [0, 0, .22])
            found = g.detect(sim.render(K, dist, T, rng))
            self.assertIsNotNone(found, turn)
            ids, px = found
            self.assertEqual(len(ids), 64)
            error = np.linalg.norm(g.project(K, dist, T, ids) - px, axis=1)
            self.assertLess(np.sqrt(np.mean(error ** 2)), .5)
            self.assertLess(error.max(), 2.)

    def test_partly_hidden_board_keeps_its_numbering(self):
        rng = np.random.default_rng(1)
        K, dist = g.guess_K(sim.SIZE, 500), np.zeros(5)
        T = g.transform(g.rpy(math.pi + .25, -.2, .6), [.01, .03, .2])
        ids, px = g.detect(sim.render(K, dist, T, rng, occlude=True))
        self.assertLess(len(ids), 64)
        self.assertLess(np.abs(g.project(K, dist, T, ids) - px).max(), 2.0)

    def test_blank_image_has_no_board(self):
        self.assertIsNone(g.detect(np.full((480, 640), 128, np.uint8)))


class Station(unittest.TestCase):
    """The whole flow on a pretend rig whose joints read 0.15 degrees wrong at random."""
    NOISE = .15
    BLIND = 2                      # automatic poses per arm allowed to miss the board
    BASE = (10., 2.)               # millimetres, degrees
    OVERVIEW = (10., 1.5)
    MOUNT = (10., 2.)

    @classmethod
    def setUpClass(cls):
        cls.world = sim.SimWorld(URDFS, joint_noise_deg=cls.NOISE)
        world = cls.world
        world.handheld = True
        views = []
        while len(views) < 15:
            world._hand = (0., None)
            found = g.detect(gray(world, "overview"))
            if found is not None and len(found[0]) >= 40:
                views.append(found)
        world.handheld = False
        cls.board = g.detect(gray(world, "overview"))
        cls.samples, cls.blind = {}, {}
        for name, role in (("ran", "right_wrist"), ("ze", "left_wrist")):
            cls.samples[name], cls.blind[name] = collect(world, name, role)
        kins = {name: arm.kin for name, arm in world.arms.items()}
        cls.result = solve.solve(kins, cls.samples, sim.SIZE, solve.camera_model(views, sim.SIZE), cls.board)

    def close(self, got, truth, limit, name=""):
        got = np.array(got["matrix"])
        self.assertLess(1000 * np.linalg.norm(got[:3, 3] - truth[:3, 3]), limit[0], name)
        self.assertLess(math.degrees(g.angle_between(got[:3, :3], truth[:3, :3])), limit[1], name)

    def test_automatic_poses_see_the_board(self):
        for name in ("ran", "ze"):
            self.assertLessEqual(self.blind[name], self.BLIND, name)
            self.assertGreaterEqual(len(self.samples[name]), plan.TARGET - 2, name)

    def test_automatic_poses_stay_in_range_and_above_the_table(self):
        for name, arm in self.world.arms.items():
            limits = np.array(arm.kin.limits())
            for q, _, _ in self.samples[name][1:]:
                q = np.array(q)
                self.assertTrue(((q > limits[:, 0]) & (q < limits[:, 1])).all())
                self.assertGreater(min(arm.kin.fk(q, link)[2, 3] for link in plan.CLEAR_LINKS), .03)

    def test_ze_base_in_ran_frame(self):
        self.close(self.result["ze_base"], self.world.truth()["T_ran_ze"], self.BASE)

    def test_overview_camera_in_ran_frame(self):
        self.close(self.result["overview_camera"], self.world.truth()["T_ran_overview"], self.OVERVIEW)

    def test_intrinsics(self):
        truth = self.world.truth()["K"]
        for name, key in (("ran", "ran_wrist"), ("ze", "ze_wrist"), ("overview", "overview")):
            self.assertLess(abs(self.result["cameras"][key]["fx"] / truth[name][0, 0] - 1), .02, key)

    def test_wrist_mounts(self):
        truth = self.world.truth()["X"]
        for name in ("ran", "ze"):
            self.close(self.result[name + "_wrist_mount"], truth[name], self.MOUNT, name)

    def test_verdict_is_not_redo(self):
        self.assertIn(self.result["verdict"], ("good", "usable"), self.result["notes"])


class ExactStation(Station):
    """The same flow with perfect joint readings: what the method itself can reach."""
    NOISE = 0.
    BLIND = 1
    BASE = (1.5, .4)
    OVERVIEW = (6., 1.)
    MOUNT = (2., .5)


if __name__ == "__main__":
    unittest.main()
