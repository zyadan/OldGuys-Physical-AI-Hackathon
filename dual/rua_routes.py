"""Resolve a local single-arm robot without relying on a cached robot UUID."""
import json
from http.client import HTTPConnection
from urllib.parse import quote


def ze_prefix(port=18994):
    return _prefix(port, "ze", legacy=True)


def station_prefix(port=18994):
    robots = json.loads(request(port, "/v1/robots"))
    if len(robots) != 1 or sorted(a["name"] for a in robots[0]["arms"]) not in (
        ["ze"], ["hi"], ["hi", "ze"]
    ):
        raise RuntimeError("Expected one SO-101 station controller")
    robot_id = robots[0]["id"]
    if not robot_id or robot_id in (".", ".."):
        raise RuntimeError("Missing station robot identity")
    return "/v1/robots/" + quote(robot_id, safe="")


def ran_prefix(port=8792):
    # The original Step 3 task uses the SDK name "arm" for the soft gripper.
    return _prefix(port, "arm", legacy=False)


def _prefix(port, arm, *, legacy):
    conn = HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        conn.request("GET", "/v1/robots")
        response = conn.getresponse()
        if response.status == 404 and legacy:
            return ""  # 0.1.x, including the original rollback server
        if response.status != 200:
            raise RuntimeError(f"Robot discovery failed: HTTP {response.status}")
        robots = json.loads(response.read(2_000_000))
    finally:
        conn.close()
    matches = [r["id"] for r in robots if [a["name"] for a in r["arms"]] == [arm]]
    if len(matches) != 1 or not matches[0] or matches[0] in (".", ".."):
        raise RuntimeError(f"Expected exactly one independent {arm} controller")
    return "/v1/robots/" + quote(matches[0], safe="")


def request(port,path,payload=None):
    conn=HTTPConnection('127.0.0.1',port,timeout=2)
    try:
        if payload is None:
            conn.request('GET',path)
        else:
            headers={'Content-Type':'application/json'}
            if port==18996:
                headers['Origin']='http://127.0.0.1:18996'
            conn.request('POST',path,json.dumps(payload),headers)
        res=conn.getresponse()
        if res.status not in (200,204):
            raise RuntimeError(f'{path} HTTP {res.status}')
        return res.read(5000000)
    finally:
        conn.close()
