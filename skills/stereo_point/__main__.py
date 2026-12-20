import argparse
import json
from pathlib import Path
from . import locate

parser = argparse.ArgumentParser(description="双目同名像素定位，输出 JSON，不发送运动指令")
parser.add_argument("calibration", type=Path)
parser.add_argument("pixels", type=float, nargs=4, metavar="UV")
args = parser.parse_args()
try:
    cfg=json.loads(args.calibration.read_text())
    print(json.dumps(locate(**cfg,pixel1=args.pixels[:2],pixel2=args.pixels[2:]),allow_nan=False))
except (KeyError,TypeError,ValueError,ArithmeticError,OSError) as e:
    parser.error(str(e))
