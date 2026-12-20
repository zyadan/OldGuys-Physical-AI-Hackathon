"""RGB and aligned Z16 from one D405 SDK frameset. No independent RGB polling."""
from dataclasses import dataclass
import io
import math
import time


@dataclass(frozen=True)
class AlignedDepth:
    serial: str
    raw: object
    scale: float
    # rs.align remaps samples into RGB pixels, preserving native depth Z values.
    depth_from_rgb: list
    number: int


def frames():
    import numpy as np
    import pyrealsense2 as rs
    from PIL import Image

    context = rs.context()
    devices = [d for d in context.query_devices()
               if "D405" in d.get_info(rs.camera_info.name)]
    if len(devices) != 1:
        raise RuntimeError("Select one D405 for RGB-D capture")
    serial = devices[0].get_info(rs.camera_info.serial_number)
    pipeline = rs.pipeline()
    config = rs.config()
    config.enable_device(serial)
    config.enable_stream(rs.stream.color, 640, 480, rs.format.rgb8, 30)
    config.enable_stream(rs.stream.depth, 640, 480, rs.format.z16, 30)
    align = rs.align(rs.stream.color)
    profile = pipeline.start(config)
    try:
        last_good = time.monotonic()
        color_profile = profile.get_stream(rs.stream.color)
        extr = color_profile.get_extrinsics_to(profile.get_stream(rs.stream.depth))
        transform = np.eye(4)
        transform[:3, :3] = np.array(extr.rotation).reshape(3, 3, order="F")
        transform[:3, 3] = extr.translation
        depth_from_rgb = transform.tolist()
        previous = -1
        while True:
            group = pipeline.wait_for_frames(2000)
            stamp = time.monotonic()
            if stamp - last_good > 4:
                raise RuntimeError("No matching D405 color and depth frames")
            if stamp - previous < .08:
                continue
            rgb, depth = group.get_color_frame(), group.get_depth_frame()
            if not rgb or not depth:
                continue
            if (rgb.get_frame_timestamp_domain() != depth.get_frame_timestamp_domain()
                    or not math.isfinite(rgb.get_timestamp() - depth.get_timestamp())
                    or abs(rgb.get_timestamp() - depth.get_timestamp()) > 20):
                continue
            mapped = align.process(group).get_depth_frame()
            if not mapped:
                continue
            image = Image.fromarray(np.asanyarray(rgb.get_data()))
            output = io.BytesIO()
            image.save(output, format="JPEG", quality=93)
            raw = np.asanyarray(mapped.get_data()).copy()
            if raw.shape != (image.height, image.width) or raw.dtype != np.uint16:
                raise RuntimeError("D405 depth must match the RGB resolution")
            raw.flags.writeable = False
            last_good = previous = stamp
            yield stamp, output.getvalue(), AlignedDepth(
                serial, raw, depth.get_units(), depth_from_rgb, depth.get_frame_number())
    finally:
        pipeline.stop()


def encode(stream, stamp, jpeg, depth):
    import json
    header = [stamp, len(jpeg), depth.serial, depth.scale, depth.depth_from_rgb, depth.number]
    stream.write(json.dumps(header, allow_nan=False).encode() + b"\n")
    stream.write(jpeg)
    stream.write(depth.raw.tobytes())
    stream.flush()


def decode(stream):
    import json
    import numpy as np
    while line := stream.readline(2048):
        if line == b"\n":  # Child switched to ordinary AVFoundation JPEGs
            return
        stamp, length, serial, scale, transform, number = json.loads(line)
        if not 0 < length <= 2_000_000:
            raise ValueError("Invalid D405 payload")
        jpeg = stream.read(length)
        data = stream.read(640 * 480 * 2)
        if len(data) != 640 * 480 * 2:
            return
        raw = np.frombuffer(data, dtype=np.uint16).reshape(480, 640)
        yield stamp, jpeg, AlignedDepth(serial, raw, scale, transform, number)


if __name__ == "__main__":
    import os
    import sys
    try:
        for sample in frames():
            encode(sys.stdout.buffer, *sample)
    except BrokenPipeError:
        pass
    except Exception as exc:
        print("RGB-D unavailable, keeping the RGB preview:", type(exc).__name__, str(exc)[:160],
              file=sys.stderr, flush=True)
        sys.stdout.buffer.write(b"\n")
        sys.stdout.buffer.flush()
        os.execv(sys.argv[1], sys.argv[1:])
