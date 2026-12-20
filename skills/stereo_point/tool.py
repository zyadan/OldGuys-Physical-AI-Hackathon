"""Model-facing perception tool. The host binds intrinsics and poses at capture."""
from copy import deepcopy
import json
from . import compose, inverse, locate, rigid

NAME = 'triangulate_point'


class StereoPointTool:
    def __init__(self, stamp, cameras):
        self.stamp = str(stamp)
        self.cameras = deepcopy(cameras)
        if len(cameras)<2:
            raise ValueError('需要至少两个视角')
        for cam in self.cameras.values():
            rigid(cam['T_world_from_camera'])
        self.calls = []

    @classmethod
    def from_pair(cls, stamp, first, second, T_2_from_1, names=('overview','wrist')):
        """Bind stereo calibration for this exposure to the RUA world."""
        if 'T_world_from_camera' not in first or 'T_world_from_camera' in second:
            raise ValueError('相对标定只需提供第一台相机的世界位姿')
        second=dict(second,T_world_from_camera=compose(first['T_world_from_camera'],inverse(T_2_from_1)))
        return cls(stamp,{names[0]:first,names[1]:second})

    def definition(self):
        properties = {
            'camera': dict(type='string', enum=list(self.cameras)),
            'u': dict(type='number',description='Original pixel column from left, zero-based'),
            'v': dict(type='number',description='Original pixel row from top, zero-based'),
        }
        mark = dict(type='object', properties=properties, required=list(properties),
                    additionalProperties=False)
        return dict(type='function', name=NAME, strict=True,
                    description=('Estimate one 3D surface point from the same physical feature in '
                                 'two distinct current images. Use original pixel coordinates, not '
                                 'normalized values. No motion. Check frame and errors before use.'),
                    parameters=dict(type='object', properties={'a':mark,'b':mark},
                                    required=['a','b'], additionalProperties=False))

    def describe_images(self):
        return [{'camera':key,'size_px':cam['size']} for key,cam in self.cameras.items()]

    def invoke(self, arguments):
        result = dict(frame_id=self.stamp, ok=False)
        marks = []
        try:
            args = json.loads(arguments)
            if not isinstance(args,dict) or set(args)!={'a','b'}:
                raise ValueError('需要两组相机和像素')
            for key in ('a','b'):
                item=args[key]
                if not isinstance(item,dict) or set(item)!={'camera','u','v'} or item['camera'] not in self.cameras:
                    raise ValueError('相机或参数错误')
                marks.append((item['camera'],[item['u'],item['v']]))
            (a,p),(b,q)=marks
            if a==b:
                raise ValueError('请选择两个不同相机')
            found=locate(self.cameras[a],self.cameras[b],p,q)
            if found['frame']!='rua_world':
                raise ValueError('缺少世界坐标变换')
            result.update(found,ok=True)
        except (KeyError,TypeError,ArithmeticError,json.JSONDecodeError):
            result['error']='无效像素或标定数据'
        except ValueError as exc:
            result['error']=str(exc)[:180]
        record=dict(name=NAME,output=result)
        if result['ok']:
            record['pixels']=marks
        self.calls.append(record)
        return json.dumps(result,ensure_ascii=False,allow_nan=False)
