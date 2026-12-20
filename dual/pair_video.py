"""Local AVFoundation previews. Never select the built-in camera or a display."""
import json, os, re, subprocess, threading, time, shutil, sys

CAPTURE = os.environ.get("SO101_CAPTURE")
FF = shutil.which('ffmpeg') or '/opt/homebrew/bin/ffmpeg'
ROLES = ('left_wrist','overview','right_wrist')
frames = {}
rgbd = None
devices = {}
selection = {}
workers = {}
lock = threading.RLock()


def scan():
    if CAPTURE:
        found = json.loads(subprocess.check_output([CAPTURE], timeout=6))
        return {uid: f"{label} · {uid}" for uid, label in found.items()}
    result = subprocess.run([FF,'-hide_banner','-f','avfoundation','-list_devices','true','-i',''],
                            capture_output=True,timeout=6)
    lines = result.stderr.decode(errors='replace').split('AVFoundation audio devices:')[0]
    found = {}
    for index,label in re.findall(r'\] \[(\d+)\] (.+)',lines):
        if re.search('MacBook|FaceTime|iPhone|screen|desk view|桌上视角|内建|内置|display',label,re.I):
            continue
        if re.search('camera|webcam|USB|UVC|RealSense|摄像头|相机',label,re.I):
            found[index]=label.strip()
    # AVFoundation indexes may change on every new ffmpeg process. Keep a
    # stable selector and open unique devices by name, never by a stale index.
    labels=list(found.values())
    return {label:label for label in labels if labels.count(label)==1}


def read_frames(role,proc,depth=False):
    global rgbd
    buf=bytearray()
    try:
        if depth:
            from dual.d405 import decode
            for stamp, jpeg, sample in decode(proc.stdout):
                with lock:
                    if workers.get(role) is not proc:
                        return
                    frames[role] = (stamp, jpeg)
                    rgbd = sample
            with lock:
                if workers.get(role) is proc:
                    rgbd = None
        while proc.poll() is None:
            chunk=proc.stdout.read1(65536)
            if not chunk: break
            buf.extend(chunk)
            while (end:=buf.find(b'\xff\xd9'))>=0:
                jpeg=bytes(buf[:end+2])
                del buf[:end+2]
                with lock:
                    if jpeg.startswith(b'\xff\xd8') and workers.get(role) is proc:
                        frames[role]=(time.monotonic(),jpeg)
            if len(buf)>5000000: break
    finally:
        if proc.poll() is None: proc.terminate()
        proc.wait()


def start(role,index):
    global rgbd
    with lock:
        if role not in ROLES or (index and (index not in devices or any(k!=role and v==index for k,v in selection.items()))):
            raise ValueError('设备已占用或不可用')
        if CAPTURE and index:
            label = devices[index].split(" · ")[0].lower()
            if (role == "overview" and not ("realsense" in label and "405" in label)) or (
                    role != "overview" and "realsense" in label):
                raise ValueError("Wrong camera for this role")
        old=workers.pop(role,None)
        if old and old.poll() is None:
            old.terminate()
            try: old.wait(timeout=1)
            except subprocess.TimeoutExpired: old.kill()
        if role == "overview":
            rgbd = None
        frames.pop(role,None)
        selection.pop(role,None)
        if not index: return
        label=devices[index]
        depth = bool(CAPTURE and role == "overview" and
                     sum("realsense" in v.lower() and "405" in v for v in devices.values()) == 1)
        if CAPTURE:
            args = [CAPTURE, index]
            if depth:
                args = [sys.executable, "-m", "dual.d405", *args]
        else:
            source=label
            args=[FF,'-nostdin','-hide_banner','-loglevel','error','-f','avfoundation','-framerate','30']
            if '405' in label or label in ('USB相机','USB Camera'):
                args+=['-video_size','640x480','-pixel_format','uyvy422']
            args+=['-i',source+':none','-an','-vf','fps=10,scale=min(800\\,iw):-2','-q:v','4','-f','image2pipe','-vcodec','mjpeg','pipe:1']
        proc=subprocess.Popen(args,stdout=subprocess.PIPE)
        workers[role]=proc
        selection[role]=index
        threading.Thread(target=read_frames,args=(role,proc,depth),daemon=True).start()


def refresh():
    found=scan()
    with lock:
        for role,i in list(selection.items()):
            if devices.get(i)!=found.get(i):
                start(role,'')
            elif (CAPTURE or role=='overview') and role in workers and workers[role].poll() is not None:
                # A quick unplug/replug can leave the same name in consecutive scans.
                # Drop the failed capture so the publisher can request the D405 again.
                start(role,'')
        devices.clear()
        devices.update(found)
        return dict(devices=devices.copy(),selection=selection.copy())


def frame(role):
    stamp,jpeg=frames.get(role,(0,None))
    return jpeg if time.monotonic()-stamp<1.5 else None
