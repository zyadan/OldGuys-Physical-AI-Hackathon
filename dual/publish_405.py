"""Publish a selected local camera to one arm's LiveKit room, without a control lease."""
import argparse
import asyncio
import io
import json
import time
from dual.arm_layout import RAN_PORT, WRIST, STATION_WRIST
from dual.rua_routes import request, station_prefix, ze_prefix
from dual.pair_video import ROLES
from dual.ran_preflight import verify as verify_ran


LIVEKIT_URL = 'ws://127.0.0.1:7880'


def camera_role(robot, name):
    if robot == "station":
        if name not in ROLES:
            raise ValueError("Unknown camera role")
        return name
    fixed = {"ze": "overview", "ran": "fixed"}[robot]
    return {fixed: "overview", "wrist": WRIST[robot]}[name]


def camera_route(robot, port):
    if robot == 'station':
        return station_prefix(port)
    if robot == 'ze':
        return ze_prefix(port)
    prefix, _ = verify_ran(port)
    return prefix


def preview_devices(role, robot="ze"):
    data = json.loads(request(18996, '/devices'))
    if role in WRIST.values() and data.get('wrists') != (STATION_WRIST if robot == 'station' else WRIST):
        raise RuntimeError('Restart the camera preview with the current arm layout')
    return data


def is_405(label):
    return 'realsense' in label.lower() and '405' in label


def match(data,role,wrist_label=None):
    devices=data['devices']
    current=data['selection'].get(role)
    if current in devices:
        label=devices[current]
        if role=='overview' and is_405(label):
            return current
        if role in WRIST.values() and 'realsense' not in label.lower() and (not wrist_label or wrist_label==label):
            return current
        raise RuntimeError('Unexpected camera assigned')
    if role in WRIST.values() and data.get('manual_wrists'):
        return None
    available=[key for key,label in devices.items()
               if key not in data['selection'].values() and
               (is_405(label) if role=='overview' else
                (label==wrist_label and 'realsense' not in label.lower()))]
    return available[0] if len(available)==1 else None


def connect_preview(role,wrist_label,robot='ze'):
    data=preview_devices(role,robot)
    index=match(data,role,wrist_label)
    if index is None:
        raise RuntimeError('Waiting for '+role)
    if data['selection'].get(role)!=index:
        request(18996,'/video',{'role':role,'index':index})
        time.sleep(1)
    return data['devices'][index]


def frame(role,label,robot='ze'):
    from PIL import Image
    data=preview_devices(role,robot)
    if data['devices'].get(data['selection'].get(role))!=label:
        raise RuntimeError('Camera changed')
    with Image.open(io.BytesIO(request(18996,'/preview/'+role))) as image:
        return image.convert('RGB')


async def publish(name,wrist_label,port,robot='ze'):
    from livekit import rtc
    role=camera_role(robot,name)
    label=await asyncio.to_thread(connect_preview,role,wrist_label,robot)
    first=await asyncio.to_thread(frame,role,label,robot)
    prefix=await asyncio.to_thread(camera_route,robot,port)
    access=json.loads(request(port,prefix+'/media/camera-publish-token',{'name':name}))
    if access['server_url'].rstrip('/')!=LIVEKIT_URL:
        raise RuntimeError('Expected loopback LiveKit')
    room=rtc.Room()
    try:
        await room.connect(access['server_url'],access['token'],options=rtc.RoomOptions(auto_subscribe=False))
        source=rtc.VideoSource(*first.size)
        track=rtc.LocalVideoTrack.create_video_track(name,source)
        options=rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_CAMERA,video_codec=rtc.VideoCodec.VP8,simulcast=False)
        await room.local_participant.publish_track(track,options)
        print(name,'published locally',first.size,flush=True)
        checked=time.monotonic()
        while room.isconnected():
            if robot=="station" and time.monotonic()-checked>=1:
                checked=time.monotonic()
                if prefix!=await asyncio.to_thread(station_prefix,port):
                    break
            im=await asyncio.to_thread(frame,role,label,robot)
            if im.size!=first.size: break
            source.capture_frame(rtc.VideoFrame(*im.size,rtc.VideoBufferType.RGB24,im.tobytes()))
            await asyncio.sleep(.10)
    finally:
        await room.disconnect()


async def main(name,wrist_label,port,robot='ze'):
    previous=None
    while True:
        try:
            await publish(name,wrist_label,port,robot)
        except Exception as exc:
            message=str(exc) if isinstance(exc,RuntimeError) else type(exc).__name__
            if message!=previous:
                print(name,message,flush=True)
                previous=message
        await asyncio.sleep(3)


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--robot',choices=['ze','ran','station'],default='ze')
    parser.add_argument('--camera',choices=[*ROLES,'fixed','wrist'])
    parser.add_argument('--wrist-label')
    parser.add_argument('--server-port',type=int)
    args=parser.parse_args()
    fixed='fixed' if args.robot=='ran' else 'overview'
    name=args.camera or fixed
    if name not in (ROLES if args.robot=='station' else (fixed,'wrist')):
        parser.error(f'Expected {fixed} or wrist for {args.robot}')
    port=args.server_port or (RAN_PORT if args.robot=='ran' else 18994)
    asyncio.run(main(name,args.wrist_label,port,args.robot))
