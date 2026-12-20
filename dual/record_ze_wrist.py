"""Wrist recorder for the standalone ze Viewer. All robot access is read-only.

Run python -m dual.record_ze_wrist SESSION_DIR from the project root. The
session's viewer.pid and server-live.pid bound the lifetime of the recorder.
Send SIGTERM to the PID in recorder.json to close the current MP4 and exit.
"""
import argparse
from collections import deque
from datetime import datetime
import fcntl
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from queue import SimpleQueue
import shutil
import signal
import subprocess
import threading
import time
from urllib.parse import quote

FPS = 10
TAIL = 3
MIN_FREE = 1024**3
OUTPUT = Path(__file__).resolve().parents[1] / 'recordings' / 'ze-wrist'
VIEWER = 'http://127.0.0.1:18993'
CONTROL = ('127.0.0.1', 18998)


class Controls:
    def __init__(self):
        self.pending = SimpleQueue()
        self.snapshot = {'state': 'starting'}
        self.manual = False
        self.suppressed = False

    def apply(self, action, recorder, reason, now):
        if action == 'start':
            self.manual = True
            self.suppressed = False
        elif action == 'stop':
            self.manual = False
            self.suppressed = bool(reason)
            recorder.until = 0
            recorder.finish()
        if not reason and now >= recorder.until:
            self.suppressed = False
        if self.manual:
            return 'button'
        return None if self.suppressed else reason


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def allowed(self):
        host, port = self.server.server_address
        if self.headers.get('Host') != f'{host}:{port}' or self.headers.get('Origin') != VIEWER:
            self.send_error(403)
            return False
        return True

    def reply(self, snapshot):
        data = json.dumps(snapshot).encode()
        self.send_response(200)
        self.send_header('Access-Control-Allow-Origin', VIEWER)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.allowed():
            if self.path != '/status':
                return self.send_error(404)
            self.reply(self.server.controls.snapshot)

    def do_POST(self):
        if not self.allowed():
            return
        if self.path not in ('/start', '/stop') or self.headers.get('Content-Length', '0') != '0':
            return self.send_error(400)
        done = threading.Event()
        self.server.controls.pending.put((self.path[1:], done))
        if not done.wait(5):
            return self.send_error(503)
        self.reply(self.server.controls.snapshot)


def install_viewer(directory):
    """Install the standalone control after a Viewer build, without restarting RUA."""
    index = directory / 'index.html'
    html = index.read_text()
    script = '<script type="module" src="./ze-wrist.js"></script>'
    if '</head>' not in html:
        raise ValueError('Missing Viewer HTML head')
    shutil.copyfile(Path(__file__).with_name('ze-wrist.js'), directory / 'ze-wrist.js')
    if script not in html:
        temp = index.with_suffix('.html.tmp')
        temp.write_text(html.replace('</head>', script + '\n  </head>', 1))
        temp.replace(index)


def get(port, path):
    conn = HTTPConnection('127.0.0.1', port, timeout=0.45)
    try:
        conn.request('GET', path)
        response = conn.getresponse()
        if response.status != 200:
            return None
        if path.endswith('/cameras/wrist'):
            frame = response.read(2_000_000)
            if frame.startswith(b'\xff\xd8') and frame.endswith(b'\xff\xd9'):
                return frame
            return None
        return json.loads(response.read(8_000_000))
    except (OSError, HTTPException, ValueError):
        return None
    finally:
        conn.close()


def discover():
    robots = get(18991, '/v1/robots') or []
    if len(robots) == 1 and [a['name'] for a in robots[0]['arms']] == ['ze']:
        return '/v1/robots/' + quote(robots[0]['id'], safe='')
    return None


def trigger(phase, arm, started_ns, now_ns):
    if arm.get('arm') != 'ze':
        return None
    if phase in ('running', 'stopping'):
        return 'task'
    age = now_ns - int(arm.get('sampled_unix_nano') or 0)
    if not 0 <= age <= 1_000_000_000 or arm.get('mode') in (
        'faulted', 'disconnected', 'disabled'
    ):
        return None
    accepted = int((arm.get('last_command') or {}).get('accepted_unix_nano') or 0)
    recent = started_ns <= accepted <= now_ns and now_ns - accepted < 750_000_000
    if arm.get('active_command') or arm.get('mode') == 'moving' or recent:
        return 'manual'
    return None


class Clip:
    def __init__(self, directory, start):
        stamp = datetime.now().strftime('%Y%m%d_%H%M%S_%f')
        self.path = directory / f'ze-wrist_{stamp}.mp4'
        self.partial = self.path.with_suffix('.part.mp4')
        self.start = start
        self.count = 0
        self.encoder = subprocess.Popen([
            'ffmpeg', '-loglevel', 'error', '-nostdin', '-n', '-threads', '1',
            '-f', 'mjpeg', '-framerate', str(FPS), '-probesize', '32768',
            '-analyzeduration', '0', '-i', 'pipe:0', '-an', '-c:v', 'libx264',
            '-threads', '1', '-preset', 'veryfast', '-crf', '19', '-pix_fmt',
            'yuv420p', '-g', str(FPS), '-movflags',
            '+frag_keyframe+empty_moov+default_base_moof', str(self.partial)
        ], stdin=subprocess.PIPE, bufsize=0)

    def add(self, now, jpeg):
        # Preserve real elapsed time even if a local snapshot request is late.
        target = round((now - self.start) * FPS) + 1
        while self.count < target:
            data = memoryview(jpeg)
            while data:
                data = data[self.encoder.stdin.write(data):]
            self.count += 1

    def close(self):
        self.encoder.stdin.close()
        try:
            result = self.encoder.wait(timeout=8)
        except subprocess.TimeoutExpired:
            self.encoder.kill()
            self.encoder.wait()
            raise OSError('encoder timed out')
        if result or self.partial.stat().st_size < 1024:
            raise OSError('encoder failed')
        self.partial.rename(self.path)
        return self.path


class Recorder:
    def __init__(self, directory):
        self.directory = directory
        self.buffer = deque(maxlen=FPS)
        self.clip = None
        self.last_saved = None
        self.until = 0
        self.last_frame = None
        self.last_change = 0

    def finish(self):
        self.buffer.clear()
        if self.clip:
            clip, self.clip = self.clip, None
            self.last_saved = str(clip.close())

    def tick(self, now, reason, jpeg):
        if reason:
            self.until = now + TAIL
        if now - self.last_change > 1:
            self.finish()
        if jpeg and jpeg != self.last_frame:
            self.last_change = now
            self.last_frame = jpeg
        if self.last_frame is None or now - self.last_change > 1:
            return 'waiting_camera'
        if now >= self.until and self.clip:
            self.finish()
            return 'ready'
        if not jpeg:
            return 'frame_gap'
        if not self.clip:
            self.buffer.append((now, jpeg))
            if now >= self.until:
                return 'ready'
            self.clip = Clip(self.directory, self.buffer[0][0])
            for timestamp, frame in self.buffer:
                self.clip.add(timestamp, frame)
            self.buffer.clear()
        else:
            self.clip.add(now, jpeg)
        return 'recording'


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def watch(session, controls):
    pids = [int((session / name).read_text()) for name in ('viewer.pid', 'server-live.pid')]
    recorder = Recorder(OUTPUT)
    started = time.time_ns()
    stopped = False
    reason = prefix = mode = automatic = None
    poll = publish = 0
    disk_ok = True

    def stop(*_):
        nonlocal stopped
        stopped = True

    def status(state):
        controls.snapshot = dict(
            state=state, manual=controls.manual, paused=controls.suppressed,
            seconds=int(recorder.clip.count / FPS) if recorder.clip else 0,
            saved=Path(recorder.last_saved).name if recorder.last_saved else None,
            active=bool(recorder.clip)
        )
        temp = session / 'recorder.json.tmp'
        temp.write_text(json.dumps(dict(
            pid=os.getpid(), updated=datetime.now().isoformat(timespec='seconds'),
            state=state, mode=mode, trigger=reason, last_saved=recorder.last_saved,
            recording=str(recorder.clip.partial) if recorder.clip else None,
            frames=recorder.clip.count if recorder.clip else 0
        )) + '\n')
        temp.replace(session / 'recorder.json')

    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, stop)
    try:
        while not stopped and all(alive(pid) for pid in pids):
            tick = time.monotonic()
            action = done = None
            try:
                if tick >= poll:
                    prefix = discover()
                    disk_ok = shutil.disk_usage(OUTPUT).free > MIN_FREE
                    automatic = mode = None
                    if prefix:
                        state = get(18991, prefix + '/state') or {}
                        arms = state.get('arms') or []
                        arm = arms[0] if len(arms) == 1 else {}
                        mode = arm.get('mode')
                        run = get(18993, '/api/runs/current') or {}
                        phase = (run.get('phase') or {}).get('state')
                        automatic = trigger(phase, arm, started, time.time_ns())
                    poll = tick + 0.3
                if not controls.pending.empty():
                    action, done = controls.pending.get()
                reason = controls.apply(action, recorder, automatic, tick)
                if not prefix or not disk_ok:
                    recorder.finish()
                    state_name = 'waiting_ze' if not prefix else 'low_disk'
                else:
                    frame = get(18991, prefix + '/cameras/wrist')
                    state_name = recorder.tick(time.monotonic(), reason, frame)
                if action or tick >= publish or controls.snapshot['state'] != state_name:
                    status(state_name)
                    publish = tick + 0.5
                if done:
                    done.set()
                interval = 0.4 if state_name.startswith('waiting') or not disk_ok else 1 / FPS
                time.sleep(max(0, tick + interval - time.monotonic()))
            except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
                print(datetime.now(), type(exc).__name__, flush=True)
                try:
                    recorder.finish()
                except OSError:
                    pass
                status('retrying')
                if done:
                    done.set()
                time.sleep(1)
    finally:
        recorder.finish()
        status('stopped')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('session', type=Path)
    parser.add_argument('--viewer-dir', type=Path, help='install controls into dist/viewer')
    args = parser.parse_args()
    session = args.session
    os.umask(0o077)
    OUTPUT.mkdir(parents=True, exist_ok=True)
    with (session / 'recorder.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with ThreadingHTTPServer(CONTROL, Handler) as server:
            server.controls = Controls()
            if args.viewer_dir:
                install_viewer(args.viewer_dir)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                watch(session, server.controls)
            finally:
                server.shutdown()
