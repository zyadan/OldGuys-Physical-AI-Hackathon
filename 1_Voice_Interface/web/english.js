// Presentation only. Keep the original words for the stop detector, planner and controller.
// Match whole phrases so a negation or a past event cannot become a current fault.
const localized = /[\p{Script=Han}\u3000-\u303f\uff01-\uffef]/u;
const phrases = new Map([
  ["急停", "Emergency stop"], ["紧急停止", "Emergency stop"],
  ["碰撞", "Collision"], ["自碰撞", "Self-collision"], ["碰撞保护", "Collision protection"],
  ["触发碰撞保护", "Collision protection triggered"], ["双臂碰撞", "Arm collision"],
  ["电机过热", "Motor overheated"], ["舵机过热", "Servo overheated"],
  ["超时", "Timeout"], ["连接超时", "Connection timed out"], ["请求超时", "Request timed out"],
  ["连接失败", "Connection failed"], ["连接断开", "Connection lost"], ["未连接", "Disconnected"],
  ["相机离线", "Camera offline"], ["无画面", "No signal"], ["抓取失败", "Grasp failed"],
  ["停", "Stop"], ["停止", "Stop"], ["等一下", "Wait"], ["疼", "Ouch"], ["痛", "Ouch"],
  ["继续", "Continue"], ["开始清洁", "Start cleaning"], ["轻一点", "More gently"],
]);

// Keep surrounding English diagnostics, device names, error codes and measurements.
export function englishDetail(value, fallback = "[detail unavailable in English]") {
  if (typeof value !== "string" || !localized.test(value)) return value;
  return value.replace(/[\p{Script=Han}\u3000-\u303f\uff01-\uffef]+/gu, (part) =>
    phrases.get(part.replace(/[，。！？：]+$/u, "")) ?? fallback);
}

export function englishReply(line) {
  if (!localized.test(line)) return line;
  return phrases.get(line.trim().replace(/[。！？]+$/u, "")) ??
    "I couldn't give this update in English. Please check the task status and event log.";
}

export function englishInput(text) {
  if (!localized.test(text)) return text;
  return phrases.get(text.trim().replace(/[。！？]+$/u, "")) ?? "Non-English input received";
}
