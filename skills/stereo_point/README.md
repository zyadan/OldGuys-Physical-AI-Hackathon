# triangulate_point

This read-only tool locates a surface point from two calibrated camera views. The [RUA station integration](../../so101/rua027/STEREO.md) pairs a wrist view with the fixed D405 and checks the measured depth. A point alone does not determine grasp orientation, tool offsets or a safe trajectory.

## Example call

Select the same physical corner or feature in both original images. The center of the top-left pixel is (0, 0). The `u` coordinate increases to the right and `v` increases downward. Subpixel coordinates are valid. Use original pixel values without normalization or display scaling.

```json
{
  "a": {"camera":"overview","u":249.5,"v":142},
  "b": {"camera":"left_wrist","u":555,"v":384}
}
```

## Other cameras

Camera names come from the current observation. The caller supplies calibration so the model only needs to provide pixels and camera names.

- Use the OpenCV pinhole matrix `K` for the original resolution. The standard distortion vector `dist` accepts 0, 4, 5 or 8 coefficients. Rectify fisheye images first, then use the rectified intrinsics and an empty distortion vector.
- Extrinsics are 4 × 4 homogeneous matrices acting on column vectors, with translations in meters. `T_A_from_B` maps coordinates from B to A. In optical coordinates, X points right, Y down and Z forward.

For a fixed camera pair with known relative extrinsics, see the [example parameters](example.json). Use them only for numerical checks. With relative calibration alone, the underlying `locate` function returns coordinates in the first camera's frame. The robot tool also requires the transform from that camera to the RUA world frame.

```python
from skills.stereo_point.tool import StereoPointTool
from skills.stereo_point import wrist_camera

# Two fixed cameras. T_2_from_1 follows the OpenCV convention X2 = R @ X1 + t.
tool = StereoPointTool.from_pair(stamp, first, second, T_2_from_1, names=("top","side"))

# A fixed overhead camera and a wrist camera. Use the tool pose at exposure time.
wrist = wrist_camera(intrinsics, T_world_from_tool, T_tool_from_camera)
tool = StereoPointTool(stamp, {"overview": first, "wrist": wrist})
```

Load the fixed and hand–eye calibrations for the actual cameras. Verify synchronization and calibration independently before using a result.
