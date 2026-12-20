"""Check only the expected right-arm endpoint, without opening a control session."""
import argparse
import json
from dual.arm_layout import RAN_PORT, RAN_PROFILE
from dual.rua_routes import ran_prefix, request


def verify(port=RAN_PORT, cameras=False):
    prefix = ran_prefix(port)
    state = json.loads(request(port, prefix + "/state"))
    if state.get("robot") != RAN_PROFILE or [a["arm"] for a in state["arms"]] != ["arm"]:
        raise RuntimeError("Expected ran on its dedicated Step 3 server")
    if not state.get("surface_guard"):
        raise RuntimeError("Missing table guard")
    if cameras:
        available = {c["name"] for c in json.loads(request(port, prefix + "/cameras")) if c["available"]}
        if not {"fixed", "wrist"}.issubset(available):
            raise RuntimeError("Step 3 requires both fixed and wrist cameras")
    return prefix, state["arms"][0]["mode"]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cameras", action="store_true")
    try:
        _, mode = verify(cameras=parser.parse_args().cameras)
        print(f"ran (right) · {RAN_PROFILE} · arm · {mode}")
    except (KeyError, OSError, RuntimeError, ValueError) as error:
        raise SystemExit(f"ran unavailable: {error}")
