import { englishDetail } from "./english.js";

const effortNames = { none: "None", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

export function createPlannerPicker(backend) {
  const byId = (id) => document.getElementById(id);
  const toggle = byId("pill-brain");
  const panel = byId("planner-panel");
  const model = byId("planner-model");
  const effort = byId("planner-effort");
  const apply = byId("planner-apply");
  const local = byId("planner-local");
  const error = byId("planner-error");
  let info;
  let saving = false;

  function close() {
    panel.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
  }

  function showError(message) {
    error.hidden = !message;
    error.textContent = englishDetail(message);
  }

  function showEfforts(value) {
    const levels = info.planner.models[model.value];
    effort.replaceChildren(...levels.map((id) => new Option(effortNames[id], id)));
    effort.value = levels.includes(value) ? value : "medium";
    byId("effort-note").textContent = "Higher effort can take longer and use more tokens.";
  }

  function setSaving(active) {
    saving = active;
    model.disabled = effort.disabled = local.disabled = active;
    apply.disabled = active || !info.planner.available;
    apply.textContent = active ? "Saving…" : "Apply";
  }

  toggle.addEventListener("click", () => {
    if (!panel.hidden) return close();
    if (saving) return;
    const settings = info.planner;
    const choices = Object.keys(settings.models);
    model.replaceChildren(...choices.map((id) => new Option(id, id)));
    model.value = choices.includes(settings.model) ? settings.model : choices[0];
    showEfforts(info.effort);
    byId("planner-mode").textContent = settings.allowLocal ? "Simulation" : "Real arms";
    byId("planner-scope").textContent = "Applies to all tabs in this mode until the server restarts. " +
      (settings.local ? "Using OpenAI for simulated tasks incurs API charges." : "Voice settings stay the same.");
    local.hidden = !settings.allowLocal || settings.local;
    showError(settings.available ? "" : "No OpenAI API key is configured on this server.");
    setSaving(false);
    panel.hidden = false;
    toggle.setAttribute("aria-expanded", "true");
    model.focus();
  });
  model.addEventListener("change", () => showEfforts(effort.value));
  byId("planner-cancel").addEventListener("click", () => { close(); toggle.focus(); });
  document.addEventListener("pointerdown", (event) => {
    if (!panel.contains(event.target) && !toggle.contains(event.target)) close();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) { close(); toggle.focus(); }
  });

  async function save(choice) {
    if (saving || toggle.disabled) return;
    setSaving(true);
    showError("");
    try {
      const response = await fetch(backend + "/api/planner", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(choice),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not change the planner.");
      // The server broadcasts the active model and effort to every tab in this mode.
      close();
      toggle.focus();
    } catch (err) {
      showError(err.message || "Could not reach the planner. Check the server connection.");
    } finally {
      setSaving(false);
    }
  }
  panel.addEventListener("submit", (event) => {
    event.preventDefault();
    save({ model: model.value, effort: effort.value });
  });
  local.addEventListener("click", () => save({ local: true }));

  return {
    locked: () => toggle.disabled,
    update(next, reason) {
      info = next;
      toggle.disabled = Boolean(reason || !info.planner);
      if (toggle.disabled) close();
      toggle.title = reason || "Choose the OpenAI model and reasoning effort";
      const label = info.planner?.local ? "local rules" : [info.brain, effortNames[info.effort]].filter(Boolean).join(" · ");
      byId("planner-label").textContent = "Planner: " + (englishDetail(label) || "…");
    },
  };
}
