"""Publish the only external USB wrist camera to this standalone ze session."""
import asyncio, io, json, os, sys, time
from pathlib import Path
from PIL import Image
from livekit import rtc
from dual import pair_video as capture
from dual.rua_routes import ze_prefix, request

server = int(sys.argv[1])
port = 18991
def alive():
    try:
        os.kill(server, 0)
        return True
    except ProcessLookupError:
        return False

async def publish():
    found = (await asyncio.to_thread(capture.refresh))["devices"]
    labels = [k for k in found if k in ("USB相机","USB Camera")]
    if len(labels) != 1:
        raise RuntimeError("Waiting for one external USB camera")
    prefix = await asyncio.to_thread(ze_prefix, port)
    route = prefix+"/media/camera-publish-token"
    access = json.loads(await asyncio.to_thread(request,port,route,{"name":"wrist"}))
    if access["server_url"].rstrip("/") != "ws://127.0.0.1:17980":
        raise RuntimeError("Unexpected LiveKit address")
    room = rtc.Room()
    try:
        await room.connect(access["server_url"],access["token"],options=rtc.RoomOptions(auto_subscribe=False))
        capture.start("left_wrist", labels[0])
        source = rtc.VideoSource(640,480)
        track = rtc.LocalVideoTrack.create_video_track("wrist",source)
        opts = rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_CAMERA,video_codec=rtc.VideoCodec.VP8,simulcast=False)
        await room.local_participant.publish_track(track,opts)
        last_frame = None
        fresh = time.monotonic()
        while room.isconnected() and alive():
            jpg = capture.frame("left_wrist")
            if jpg and jpg is not last_frame:
                with Image.open(io.BytesIO(jpg)) as frame:
                    assert frame.size == (640,480)
                    pixels = frame.convert("RGB").tobytes()
                source.capture_frame(rtc.VideoFrame(640,480,rtc.VideoBufferType.RGB24,pixels))
                if last_frame is None: print("ze wrist publishing 640x480",flush=True)
                last_frame = jpg
                fresh = time.monotonic()
            if time.monotonic()-fresh>5:raise RuntimeError("USB video stalled")
            await asyncio.sleep(.045)
    finally:
        capture.start("left_wrist","")
        await room.disconnect()

async def main():
    while alive():
        try:await publish()
        except Exception as exc:
            print(type(exc).__name__, str(exc)[:100] if isinstance(exc,RuntimeError) else "",flush=True)
        await asyncio.sleep(2)

asyncio.run(main())
