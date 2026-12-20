"""Local read-only viewer for independent ran and ze RUA servers."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from http.client import HTTPConnection
import json, time, math
from dual import pair_video as video
from dual.rua_routes import ran_prefix, station_prefix, ze_prefix
from dual.arm_layout import RAN_PROFILE, RAN_PORT, WRIST, STATION_WRIST, check_profile
from dual.registered_pair import ROOT, LOCAL, JOINTS, ET

THREE = ROOT / '1_Voice_Interface/node_modules/three'
FILES = {'/': ROOT/'dual/pair_view.html', '/three.module.js': THREE/'build/three.module.js',
         '/three.core.js': THREE/'build/three.core.js',
         '/STLLoader.js': THREE/'examples/jsm/loaders/STLLoader.js',
         '/OrbitControls.js': THREE/'examples/jsm/controls/OrbitControls.js'}
MODELS = {}
MANUAL_WRISTS = False
STATION = False
SERVERS = {'ran': (18991,RAN_PROFILE,'arm'), 'ze': (18994,'so101-bimanual-hardware','ze')}


def model(name, path):
    tree = ET.parse(path)
    FILES['/'+name+'.urdf'] = path
    for mesh in tree.findall('.//visual/geometry/mesh'):
        key = mesh.attrib['filename']
        FILES['/'+name+'/'+key] = path.parent/key
    filename = 'pair-hi.toml' if name == 'hi' else f'{name}.toml'
    profile = check_profile(LOCAL/'registered'/filename, name, combined=STATION)
    MODELS[name] = profile['gripper']


def sample(name):
    port,robot,arm = SERVERS[name]
    conn = HTTPConnection('127.0.0.1',port,timeout=.45)
    try:
        prefix = station_prefix(port) if STATION else ze_prefix(port) if name == 'ze' else (ran_prefix(port) if port == RAN_PORT else '')
        conn.request('GET',prefix+'/state')
        res = conn.getresponse()
        if res.status != 200:
            raise ValueError('RUA offline')
        obj = json.loads(res.read(2_000_000))
    finally:
        conn.close()
    a, = [item for item in obj['arms'] if item['arm'] == arm]
    if not STATION and (obj['robot'] != robot or a.get('base_pose')):
        raise ValueError('Unexpected device or coordinate frame')
    if a['mode']=='disconnected' or a.get('fault') or a.get('active_trip'):
        raise ValueError('Offline or faulted')
    stamp = int(a['sampled_unix_nano'])
    if not 0 <= time.time_ns()-stamp < 1_000_000_000:
        raise ValueError('Stale feedback')
    g = MODELS[name]
    opening = a['gripper_opening']
    angle = (1-opening)*g['closed_position_radians']+opening*g['open_position_radians']
    xyz = [round(v*1000,1) for v in a['tool']['position']]
    angles = dict(zip(JOINTS,[*a['measured_joints'],angle],strict=True))
    if len(xyz)!=3 or not all(map(math.isfinite,[*xyz,*angles.values()])):
        raise ValueError('Invalid joint feedback')
    return dict(angles=angles,xyz=xyz,mode=a['mode'],stamp=stamp//1000000)


class View(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def do_POST(self):
        if (self.headers.get('Host')!='127.0.0.1:18996' or
            self.headers.get('Origin')!='http://127.0.0.1:18996' or
            self.path not in ('/video','/stereo') or self.headers.get('Content-Type')!='application/json'):
            return self.send_error(403)
        try:
            size=int(self.headers.get('Content-Length','0'))
            if self.path == '/stereo' and video.CAPTURE:
                from dual.rua_stereo import session
                if not 0 < size <= 2048:
                    return self.send_error(400)
                result = session.invoke(json.loads(self.rfile.read(size)))
                body = json.dumps(result, allow_nan=False).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path != '/video' or not 0<size<256: raise ValueError()
            req=json.loads(self.rfile.read(size))
            video.refresh()
            video.start(req['role'],req['index'])
        except Exception:
            return self.send_error(409)
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        if self.headers.get('Host')!='127.0.0.1:18996':
            return self.send_error(403)
        if self.path=='/state':
            data={}
            for name in SERVERS:
                try:
                    data[name]=sample(name)
                except Exception as exc:
                    data[name]={'error':str(exc) if type(exc) is ValueError else 'No feedback'}
            body=json.dumps(data).encode()
            mime='application/json'
        elif self.path=='/devices':
            with video.lock:
                data = dict(devices=video.devices.copy(), selection=video.selection.copy(),
                            wrists=STATION_WRIST if STATION else WRIST, manual_wrists=MANUAL_WRISTS)
                if video.rgbd and video.frame("overview"):
                    data["d405_serial"] = video.rgbd.serial
            body = json.dumps(data).encode()
            mime='application/json'
        elif self.path.startswith('/preview/') and self.path[9:] in video.ROLES:
            body=video.frame(self.path[9:])
            if not body: return self.send_error(503)
            mime='image/jpeg'
        elif self.path in FILES:
            path=FILES[self.path]
            body=path.read_bytes()
            if STATION and self.path == '/':
                body=body.replace(b'ze + ran', b'ze + hi').replace(b"'ran", b"'hi")
            mime={'.js':'text/javascript','.html':'text/html; charset=utf-8','.urdf':'application/xml'}.get(path.suffix,'application/octet-stream')
        else:
            return self.send_error(404)
        self.send_response(200)
        self.send_header('Content-Type',mime)
        self.send_header('Cache-Control','no-store')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__=='__main__':
    import threading, sys
    if '--station' in sys.argv:
        STATION = MANUAL_WRISTS = True
        SERVERS = {name: (18994, None, name) for name in STATION_WRIST}
        model('hi', LOCAL/'rua-0.2.7/source/robots/so101/model/robot-soft-gripper-camera.urdf')
    elif '--ze-only' in sys.argv:
        SERVERS.pop('ran')
    else:
        if '--ran-step3' in sys.argv:
            SERVERS['ran']=(RAN_PORT,RAN_PROFILE,'arm')
            MANUAL_WRISTS = True
        model('ran',ROOT/'rua/robots/so101/model/robot-soft-gripper-camera.urdf')
    model('ze',LOCAL/'registered/stock-camera/robot.urdf')
    def watch():
        while True:
            try: video.refresh()
            except Exception: pass
            time.sleep(6)
    video.refresh()
    for index,label in video.devices.items():
        if 'RealSense' in label and '405' in label and not video.CAPTURE:
            video.start('overview',index)
        elif not MANUAL_WRISTS and '--ze-wrist' in sys.argv and label in ('USB相机','USB Camera'):
            video.start(WRIST['ze'],index)
    threading.Thread(target=watch,daemon=True).start()
    ThreadingHTTPServer(('127.0.0.1',18996),View).serve_forever()
