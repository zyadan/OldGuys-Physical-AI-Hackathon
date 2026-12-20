"""Offline tests. No RUA, USB device, or live images required."""
import io
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from dual.record_ze_wrist import Controls, Recorder, trigger


class TriggerTest(unittest.TestCase):
    def test_tasks_and_manual_commands(self):
        now = 9_000_000_000
        arm = dict(arm='ze', mode='holding', sampled_unix_nano=str(now))
        def check(phase='ended'):
            return trigger(phase, arm, now-500_000_000, now)
        self.assertEqual(check('running'), 'task')
        self.assertEqual(check('stopping'), 'task')
        self.assertIsNone(check())
        arm['last_command'] = dict(accepted_unix_nano=str(now-600_000_000))
        self.assertIsNone(check())
        arm['last_command']['accepted_unix_nano'] = str(now-100_000_000)
        self.assertEqual(check(), 'manual')
        arm.update(mode='disabled')
        self.assertIsNone(check())
        arm.update(mode='moving', last_command=None)
        self.assertEqual(check(), 'manual')
        arm.update(sampled_unix_nano=now-3_000_000_000)
        self.assertIsNone(check())
        arm.update(arm='hi')
        self.assertIsNone(check('running'))


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'needs FFmpeg')
class ClipTest(unittest.TestCase):
    @staticmethod
    def jpeg(i):
        from PIL import Image
        buf = io.BytesIO()
        Image.new('RGB', (640, 480), (i % 255, 30, 50)).save(buf, 'JPEG', quality=95)
        return buf.getvalue()

    def test_preroll_duration_and_stop(self):
        with tempfile.TemporaryDirectory() as directory:
            rec = Recorder(Path(directory))
            for i in range(20):
                self.assertEqual(rec.tick(10+i/10, None, self.jpeg(i)), 'ready')
            self.assertFalse(list(Path(directory).iterdir()))
            for i in range(20, 60):
                rec.tick(10+i/10, 'task' if i <= 30 else None, self.jpeg(i))
            self.assertEqual(rec.tick(16, None, self.jpeg(60)), 'ready')
            self.assertEqual(list(Path(directory).iterdir()), [Path(rec.last_saved)])
            info = json.loads(subprocess.check_output([
                'ffprobe', '-v', 'error', '-count_frames', '-show_streams',
                '-of', 'json', rec.last_saved
            ]))
            stream, = info['streams']
            self.assertEqual(stream['codec_name'], 'h264')
            self.assertEqual((stream['width'], stream['height']), (640, 480))
            self.assertEqual(int(stream['nb_read_frames']), 49)
            self.assertAlmostEqual(float(stream['duration']), 4.9, places=1)

    def test_outage_and_recovery(self):
        with tempfile.TemporaryDirectory() as directory:
            rec = Recorder(Path(directory))
            self.assertEqual(rec.tick(10, 'task', None), 'waiting_camera')
            for i in range(5):
                rec.tick(11+i/10, 'task', self.jpeg(i))
            self.assertEqual(rec.tick(13, 'task', None), 'waiting_camera')
            self.assertEqual(rec.tick(14, 'task', self.jpeg(4)), 'waiting_camera')
            self.assertEqual(rec.tick(15, 'task', self.jpeg(100)), 'recording')
            rec.finish()
            self.assertEqual(len(list(Path(directory).glob('*.mp4'))), 2)
            self.assertFalse(list(Path(directory).glob('*.part.mp4')))

    def test_manual_start_wait_stop_and_next_run(self):
        with tempfile.TemporaryDirectory() as directory:
            rec = Recorder(Path(directory))
            controls = Controls()
            def tick(now, action=None, auto=None, camera=True):
                reason = controls.apply(action, rec, auto, now)
                return rec.tick(now, reason, self.jpeg(int(now*10)) if camera else None)
            self.assertEqual(tick(1, 'start', camera=False), 'waiting_camera')
            self.assertTrue(controls.manual)
            self.assertEqual(tick(2), 'recording')
            for i in range(1, 41):
                self.assertEqual(tick(2+i/10), 'recording')
            self.assertEqual(tick(6.1, 'stop', 'task'), 'ready')
            self.assertTrue(Path(rec.last_saved).exists())
            self.assertEqual(tick(6.2, auto='task'), 'ready')
            self.assertEqual(tick(6.3), 'ready')
            self.assertEqual(tick(6.4, auto='task'), 'recording')
            self.assertEqual(tick(6.5, 'stop', 'task'), 'ready')
            self.assertEqual(len(list(Path(directory).glob('*.mp4'))), 2)

    def test_cancel_pending(self):
        with tempfile.TemporaryDirectory() as directory:
            rec = Recorder(Path(directory))
            controls = Controls()
            rec.tick(1, controls.apply('start', rec, None, 1), None)
            rec.tick(2, controls.apply('stop', rec, None, 2), None)
            self.assertFalse(controls.manual)
            self.assertEqual(rec.tick(2.1, None, self.jpeg(5)), 'ready')
            self.assertFalse(list(Path(directory).iterdir()))
