# D405 与单侧腕部相机的三角测量

工作站的 RUA 0.2.7 Viewer Agent 提供只读工具 `triangulate_point`。固定相机为 `overview`，每次再选 `left_wrist`（ze）或 `right_wrist`（hi）。只要这两张图能看到同一特征即可。坐标原点为 hi 的 `base_link`，轴方向为 X 向前、Y 向左、Z 向上。启动工作站和填写任务草稿均不会调用工具。工具描述要求模型仅在操作者明确要求时调用。

## 首次绑定实测标定

1. 在仓库根目录用 `./so101/rua027.sh station` 启动工作站。在 [Workspace](http://127.0.0.1:18997/viewer/#workspace) 确认中间是唯一的 D405，分别遮挡腕部镜头核实左右。绑定时三台相机需接入，后续测量只需固定相机和所选腕部。重新分配或移动设备后请重新核对。
2. 使用单独的标定程序，在最终安装位置、相同拍摄模式和 640 × 480 分辨率下完成实测。编码器标定、底座间距和相机支架的 CAD 偏移都不能提供完整的视觉标定。检查标定板尺寸、坐标方向、拟合质量和留出点误差，确认结果来自当前实物。只有通过人工复核的 `good` 或 `usable` 结果才可绑定。演示数据即使未标记为模拟也不可使用。
3. 用以下命令绑定本机 USB 设备、D405 SDK 序列号和工作站的机械臂映射。将路径替换为实际报告路径。命令只读取相机状态并创建 `hardware-local/registered/stereo.json`，不改动底座设置或舵机标定。已有文件会阻止覆盖，更新前先备份并移走旧文件。

```sh
./so101/rua027.sh stereo-bind /path/to/measured-result.json --confirm-physical
```

报告使用独立标定求解器的结果对象。字段 `world` 以 `hi base_link` 开头，`image_size` 为 `[640,480]`，`verdict` 记录质量。下列外参的 `matrix` 均为 4 × 4 齐次矩阵，平移单位为**米**，其中相机采用 OpenCV 光学坐标。摘要中显示的毫米数不能直接填入矩阵。

| 字段 | 变换或内容 |
| --- | --- |
| `overview_camera` | D405 彩色相机到 hi 底座 |
| `ze_base` | ze 底座到 hi 底座 |
| `hi_wrist_mount`、`ze_wrist_mount` | 各自腕部相机到对应的 `gripper_link` |
| `cameras.overview`、`cameras.ze_wrist`、`cameras.hi_wrist` | 各自的 `fx, fy, cx, cy, dist`，普通 OpenCV 畸变参数可为 0、4、5 或 8 项 |

运行时用 RUA 反馈的 TCP 和对应 URDF 的固定关节还原夹爪位姿，去掉控制器中的近似基座平移与偏航，再应用实测基座和手眼外参。所选臂的控制器基座与测量结果平移相差超过 10 mm 时暂停定位，需复查安装和底座间距。实测数据只供此工具读取。

## 可选调用

在单独的测量任务中选中 `overview` 及所需腕部画面和相应的臂。保持机械臂和目标静止。可使用下面这条英文任务，勿与操作实物的任务混用。

> Use triangulate_point with right_wrist and overview to measure the center of the marked dot. Report its position in hi_base in millimeters and the depth difference. If the measurement fails, report the reason. Do not move either arm or gripper.

Agent 每次单独调用此工具。同一批附带其他工具调用时，整批拒绝。第一次用 `{"wrist":"right_wrist","measurement":null}` 获取一对冻结的 JPEG 和 90 秒内有效的 `frame_id`。第二次使用同一次运行、同一个腕部、同一个 ID 和原图左上角为原点的像素坐标。以下数值仅展示格式。

```json
{
  "wrist": "right_wrist",
  "measurement": {
    "frame_id": "0123456789abcdef01234567",
    "point": {"fixed": [420, 290], "wrist": [295, 290]},
    "axes": null
  }
}
```

单点返回 `xyz_mm`、`xyz_m` 和 `depth_checks`，方向为 `null`。若要定义特征坐标系，给 `axes` 提供 `x` 和 `xy` 两组与 `point` 同格式的对应点。前者定义正 X，后者落在 XY 平面中 Y 为正的一侧。三点均通过检查、辅助点距原点至少 10 mm 且夹角正弦大于 0.2 时，返回右手旋转矩阵 `R_hi_from_feature`，三列分别为特征轴在 hi 坐标系中的方向。这个坐标系由所选特征定义。

## 怎样判读结果

- 工作站通过 macOS 的 `pyrealsense2-macosx==2.56.5` 取得同一帧组的彩色与 Z16 深度数据，按 [RealSense 对齐示例](https://github.com/realsenseai/librealsense/blob/master/wrappers/python/examples/align-depth2color.py) 将深度映射到彩色像素。SDK 不可用时尝试保留普通 RGB 预览，定位会拒绝无深度的测量。
- D405 两帧的 SDK 时间差上限为 20 ms。固定和腕部图像按主机时间配对，容差 50 ms，没有硬件同步。目标、机械臂或相机发生变化后需要重新采集。缓存在进程内按运行和腕部分隔，过期后不能再用。
- 默认筛选要求射线夹角至少 2°、射线间距至多 5 mm、每张图的重投影误差至多 3 px。D405 对应像素中心必须有效，3 × 3 邻域至少 5 个有效值且极差不超过 8 mm。将三角结果变换到深度相机坐标，用其光轴 Z 与深度中位数比较，差值至多 10 mm。任一点失败都不会输出位置或姿态。
- 这些阈值是初始筛选参数。相同深度的错配和共同的外参偏差仍可能通过。使用独立已知点核验真实误差后再评估结果，工具不会把结果发送给运动控制器。

## 离线复测

```sh
hardware-local/rua-0.2.7/venv/bin/python -m unittest dual.test_rua_stereo
(cd hardware-local/rua-0.2.7/source && pnpm exec vitest run examples/typescript/agent/tests/stereo.test.ts)
```

合成几何和脚本化的 Agent 对话可在无硬件条件下验证。实机首次运行还需验证 SDK 取流、相机分配、实测标定和独立参考点。
