"""Pixel pair to a metric point. OpenCV optical axes, rigid transforms in metres."""
import math


def vector(v, n):
    if len(v) != n or not all(type(x) in (int, float) and math.isfinite(x) for x in v):
        raise ValueError(f"需要 {n} 个有限数值")
    return list(v)


def dot(a, b):
    return sum(x*y for x, y in zip(a, b, strict=True))


def add(a, b, scale=1):
    return [x+scale*y for x, y in zip(a, b, strict=True)]


def unit(v):
    n = math.hypot(*v)
    return [x/n for x in v]


IDENTITY = [[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]]


def rigid(t):
    if len(t) != 4 or vector(t[3], 4) != [0,0,0,1]:
        raise ValueError("需要 4×4 齐次变换矩阵")
    rows = [vector(row, 4) for row in t[:3]]
    a,b,c = [row[:3] for row in rows]
    cross = [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]]
    if max(abs(math.hypot(*r)-1) for r in (a,b,c)) > 1e-5 or abs(dot(a,b)) > 1e-5 or math.dist(cross,c)>1e-5:
        raise ValueError("旋转矩阵须正交且为右手系")
    return rows + [[0,0,0,1]]


def compose(a, b):
    cols = list(zip(*rigid(b)))
    return [[dot(row,col) for col in cols] for row in rigid(a)]


def inverse(t):
    rows = rigid(t)[:3]
    origin = [r[3] for r in rows]
    return [list(col)+[-dot(col,origin)] for col in list(zip(*rows))[:3]]+[[0,0,0,1]]


def transform(t, p):
    return [dot(row, [*p,1]) for row in t[:3]]


def lens(cam):
    k = cam['K']
    k = [vector(row,3) for row in k]
    if len(k)!=3 or k[2]!=[0,0,1] or k[0][1] or k[1][0]:
        raise ValueError("K 必须是零倾斜的 3×3 针孔相机内参")
    fx,fy,cx,cy = k[0][0],k[1][1],k[0][2],k[1][2]
    if min(fx,fy)<=0:
        raise ValueError("焦距必须为正数")
    d = cam.get('dist',[])
    if len(d) not in (0,4,5,8):
        raise ValueError("支持 OpenCV 普通镜头的 4、5 或 8 项畸变参数")
    return fx,fy,cx,cy,vector(d,len(d))+[0]*(8-len(d))


def distort(x,y,d):
    k1,k2,p1,p2,k3,k4,k5,k6 = d
    r = x*x+y*y
    den = 1+r*(k4+r*(k5+r*k6))
    if abs(den)<1e-12:
        raise ValueError("畸变模型奇异")
    f = (1+r*(k1+r*(k2+r*k3)))/den
    return x*f+2*p1*x*y+p2*(r+2*x*x), y*f+p1*(r+2*y*y)+2*p2*x*y


def ray(cam, pixel, pose):
    u,v = vector(pixel,2)
    w,h = vector(cam['size'],2)
    if not (0<=u<w and 0<=v<h):
        raise ValueError("像素超出标定分辨率")
    fx,fy,cx,cy,d = lens(cam)
    x=x0=(u-cx)/fx
    y=y0=(v-cy)/fy
    for _ in range(30):
        px,py = distort(x,y,d)
        if math.hypot((px-x0)*fx,(py-y0)*fy)<1e-7:
            break
        x,y = x+x0-px,y+y0-py
    else:
        raise ValueError("去畸变未收敛，请检查标定和镜头模型")
    return [r[3] for r in pose[:3]], unit([dot(r[:3],[x,y,1]) for r in pose[:3]])


def project(cam, pose, point):
    x,y,z = transform(inverse(pose),point)
    if z<=0:
        raise ValueError("三维点在相机后方，请检查像素配对和外参方向")
    fx,fy,cx,cy,d = lens(cam)
    x,y = distort(x/z,y/z,d)
    return [fx*x+cx,fy*y+cy]


def wrist_camera(intrinsics, T_world_from_tool, T_tool_from_camera):
    """Bind a calibrated wrist camera to the tool pose at exposure time."""
    return dict(intrinsics,T_world_from_camera=compose(T_world_from_tool,T_tool_from_camera))


def locate(first, second, pixel1, pixel2, *, T_2_from_1=None):
    """Use world poses for both cameras, or OpenCV stereo extrinsics and optional first pose."""
    world = 'T_world_from_camera' in first
    t1 = rigid(first.get('T_world_from_camera',IDENTITY))
    if T_2_from_1 is not None:
        if 'T_world_from_camera' in second:
            raise ValueError("第二台相机只能指定一种外参")
        t2 = compose(t1,inverse(T_2_from_1))
    elif world and 'T_world_from_camera' in second:
        t2 = rigid(second['T_world_from_camera'])
    else:
        raise ValueError("请提供双目相对外参，或两台相机的世界位姿")
    o1,a = ray(first,pixel1,t1)
    o2,b = ray(second,pixel2,t2)
    delta = add(o2,o1,-1)
    c = dot(a,b)
    angle = math.degrees(math.acos(min(1,abs(c))))
    if math.hypot(*delta)<1e-6 or angle<2:
        raise ValueError("基线过短或射线夹角小于 2°，请换视角")
    # Closest points on the two unit rays.
    s = (dot(a,delta)-c*dot(b,delta))/(1-c*c)
    t = c*s-dot(b,delta)
    if min(s,t)<=0:
        raise ValueError("射线在相机后方相交，请检查外参和像素配对")
    p,q = add(o1,a,s),add(o2,b,t)
    mid = [(x+y)/2 for x,y in zip(p,q)]
    errors = [math.dist(project(cam,pose,mid),uv)
              for cam,pose,uv in [(first,t1,pixel1),(second,t2,pixel2)]]
    gap = math.dist(p,q)*1000
    if not all(map(math.isfinite,[*mid,*errors,gap])) or max(errors)>3 or gap>5:
        raise ValueError(f"请重选同一点或检查外参，最大重投影误差 {max(errors):.2f} px，射线间距 {gap:.2f} mm")
    return dict(frame='rua_world' if world else 'camera_1',xyz_m=mid,
                xyz_mm=[round(x*1000,3) for x in mid],ray_gap_mm=round(gap,3),
                reprojection_px=[round(e,3) for e in errors],angle_deg=round(angle,2))
