import { expect, test } from "vitest";
import { cameraName, mergeWrists } from "../src/app/camera-names.js";

const left = "0x1111000abcd0000",
  right = "0x1112000abcd0000";
const live = { left_wrist: left, right_wrist: right };
test("identical USB products display their current wrist regardless of enumeration order", () => {
  for (const ids of [
    [left, right],
    [right, left],
  ]) {
    expect(cameraName(left, live, {}, ids, false)).toBe("Left wrist · ze");
    expect(cameraName(right, live, {}, ids, false)).toBe("Right wrist · hi");
  }
  expect(cameraName("fixed", { overview: "fixed" }, {}, ["fixed"], true)).toBe(
    "D405 · Overview",
  );
});
test("disconnected ports are hints and reassignment supersedes the hint", () => {
  const ids = [left, right];
  expect(cameraName(left, {}, live, ids, false)).toContain(
    "Last: Left wrist · ze",
  );
  expect(cameraName(right, {}, {}, ids, false)).toBe("USB camera · 1112");
  const reassigned = { right_wrist: left };
  expect(mergeWrists(live, reassigned)).toEqual(reassigned);
  expect(cameraName(left, reassigned, live, ids, false)).toBe(
    "Right wrist · hi",
  );
  expect(cameraName(right, reassigned, live, ids, false)).toBe(
    "USB camera · 1112",
  );
  expect(cameraName(left, {}, {}, [left, `${left}a`], false)).toContain(left);
});
