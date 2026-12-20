"""Fetch verified SO-101 models and assemble the left wrist camera locally."""
from pathlib import Path
from rua.tooling.rua_dev.robot_assets import prepare_robot_assets
from dual.registered_pair import stock_camera_model

if __name__ == "__main__":
    files = prepare_robot_assets(Path(__file__).resolve().parent / "rua")
    if not files:
        raise SystemExit("Missing SO-101 manifest")
    print(f"Verified {len(files)} model files")
    print(stock_camera_model())
