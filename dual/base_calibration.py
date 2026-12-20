"""Read-only SO-101 paired touch calibration. Parallel Z axes, SI internally."""
import argparse
import json
import math
import time
from pathlib import Path
from urllib.request import ProxyHandler, build_opener


def rotate(p, yaw):
    x,y,z = p
    c,s = math.cos(yaw),math.sin(yaw)
    return [c*x-s*y, s*x+c*y, z]


def sub(a,b):
    return [x-y for x,y in zip(a,b,strict=True)]


def local(world, base):
    return rotate(sub(world,base['position_meters']),-base.get('yaw_radians',0.))


def fit(pairs):
    if len(pairs)<2:
        raise ValueError('至少需要两个 XY 不同的配对点')
    def mean(side):
        return [sum(v)/len(pairs) for v in zip(*(p[side] for p in pairs))]
    l,r = mean('left'),mean('right')
    dot=cross=0.
    for p in pairs:
        x,y,_ = sub(p['right'],r)
        u,v,_ = sub(p['left'],l)
        dot += x*u+y*v
        cross += x*v-y*u
    if math.hypot(dot,cross)<1e-10:
        raise ValueError('平面点重合或配对有误，无法确定角度')
    yaw=math.atan2(cross,dot)
    return yaw,sub(l,rotate(r,yaw))


def read(port,work):
    with build_opener(ProxyHandler({})).open(f'http://127.0.0.1:{port}/state',timeout=3) as res:
        data=json.load(res)
    arms={a['arm']:a for a in data['arms']}
    result={}
    for side in ('left','right'):
        a=arms[side]
        if a['mode']!='disabled' or not a['tool'] or abs(time.time_ns()-int(a['sampled_unix_nano'] or 0))>1e9:
            raise ValueError('两臂须处于 disabled 且反馈新鲜，检查服务和工具配置')
        cfg=json.loads((work/(side+'.json')).read_text())
        if 'base_pose' not in cfg:
            raise ValueError('缺少 base_pose，请核实运行配置')
        base=cfg['base_pose'] or {'position_meters':[0,0,0]}
        world=a['tool']['position']
        result[side]=local(world,base)
        print(side,'world mm',mm(world),'local mm',mm(result[side]))
    return data['robot'],result


def mm(p):
    return [round(x*1000,3) for x in p]


def read_pair():
    from dual.arm_layout import BY_SIDE
    with build_opener(ProxyHandler({})).open('http://127.0.0.1:18996/state',timeout=2) as res:
        data=json.load(res)
    result={}
    for side,name in BY_SIDE.items():
        a=data[name]
        if a.get('mode')!='disabled' or not 0 <= time.time_ns()//1000000-a['stamp'] < 1000:
            raise ValueError(f"{name} 当前 {a.get('mode',a.get('error'))}，采点前须确认两臂均为 disabled")
        xyz=a['xyz']
        if len(xyz)!=3 or not all(map(math.isfinite,xyz)):
            raise ValueError('末端坐标无效')
        result[side]=[v/1000 for v in xyz]
        print(name,'local mm',xyz)
    return 'ze-ran',result


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('action',choices=['read','collect','fit'])
    ap.add_argument('--port',type=int)
    ap.add_argument('--work',type=Path)
    ap.add_argument('--pair',action='store_true',help='读取独立的 ran 和 ze 真机 Viewer')
    ap.add_argument('--file',type=Path,default=Path('paired_points.json'))
    ap.add_argument('--count',type=int,default=6,help='last pair held out')
    a=ap.parse_args()
    if a.action!='fit':
        if not a.pair and (not a.port or not a.work):
            ap.error('请用 --port 和 --work 指定同一 RUA 服务端口和运行目录')
        sample=read_pair if a.pair else lambda: read(a.port,a.work)
        robot,_=sample()
        if a.action=='read':
            return
        if a.count<4:
            ap.error('至少 4 对，最后一对用于独立检查')
        with a.file.open('x') as out:
            for side in ('left','right'):
                print('当前采集',side,('ze' if side=='left' else 'ran') if a.pair else '','，另一臂支撑在工作区外。')
                for i in range(1,a.count+1):
                    input(f'{side} 对准 P{i} 并保持静止，按回车记录 ')
                    name,points=sample()
                    if name!=robot:
                        raise ValueError('机器人发生变化')
                    print(json.dumps([i,side,points[side]]),file=out,flush=True)
    rows={}
    for line in a.file.read_text().splitlines():
        i,side,point=json.loads(line)
        rows.setdefault(i,{})[side]=point
    if len(rows)<4 or any(set(p)!={'left','right'} for p in rows.values()):
        raise ValueError('缺少配对点')
    ids=sorted(rows)
    yaw,t=fit([rows[i] for i in ids[:-1]])
    print('右基座相对左基座 XYZ mm',mm(t),'yaw deg',round(math.degrees(yaw),4))
    errors=[]
    for i in ids:
        p=rows[i]
        err=1000*math.dist(sub(p['left'],t),rotate(p['right'],yaw))
        print(f'P{i}', '独立验证' if i==ids[-1] else '拟合',round(err,2),'mm')
        errors.append(err)
    print('拟合 RMS mm',round(math.sqrt(sum(e*e for e in errors[:-1])/(len(ids)-1)),3))
    print('以左基座为原点的候选值，仅供核对，不自动写入')
    if a.pair:
        print('hardware-local/pair.toml 的 [right] 下填写')
        print('xyz_mm =',mm(t),'\nyaw_deg =',round(math.degrees(yaw),5))
        return
    print('[base_poses.left]\nposition_meters = [0.0, 0.0, 0.0]\nyaw_radians = 0.0')
    print('[base_poses.right]\nposition_meters =',t,'\nyaw_radians =',yaw)


if __name__=='__main__':
    main()
