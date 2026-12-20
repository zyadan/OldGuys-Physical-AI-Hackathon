import { KeyRound, SlidersHorizontal } from "lucide-react";
import { Input } from "@/components/ui/input.js";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select.js";
import {
  DEFAULT_INFERENCE_MODE,
  DEFAULT_REASONING_EFFORT,
  type ReasoningEffort,
  unsupportedInferenceMode,
  unsupportedReasoningEffort,
} from "../../../../agent/src/providers/types.js";
import {
  inferenceModeSchema,
  providerSchema,
  reasoningEffortSchema,
} from "../../../shared/run-api.js";
import { inferenceModeOptions } from "../../run-logic.js";
import type { AgentModelSelection } from "../settings/preferences.js";
import type { useAgentRun } from "./use-agent-run.js";

const CUSTOM_MODEL_OPTION = "__custom__";
const LEGACY_EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh"];
const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  persistent: "Persistent",
};

type Agent = Pick<ReturnType<typeof useAgentRun>, "providers" | "browserKey">;

// Resolve the displayed values and the outgoing request together. Never change
// a saved model to another model or provider when a key is removed.
export function resolveModelPicker(
  agent: Agent,
  selection: AgentModelSelection,
) {
  const { providers, browserKey } = agent;
  const current = selection
    ? providers?.find(({ provider }) => provider === selection.provider)
    : (providers?.find(
        ({ available, provider }) => available || browserKey(provider),
      ) ?? providers?.[0]);
  const provider = current?.provider;
  const custom = current !== undefined && selection?.custom === true;
  const preset = current?.models.find(
    ({ id }) => id === selection?.model?.trim(),
  );
  const model = custom ? (selection.model ?? "") : (preset?.id ?? "");
  const id = model.trim();
  const key = `${provider}:${id}`;
  const saved = selection?.optionsByModel?.[key];
  const efforts = (preset?.reasoningEfforts ?? LEGACY_EFFORTS).filter(
    (effort) => !provider || !unsupportedReasoningEffort(provider, id, effort),
  );
  const modes = inferenceModeOptions(provider).filter(
    ({ value }) => !provider || !unsupportedInferenceMode(provider, id, value),
  );
  const reasoningEffort =
    saved && efforts.includes(saved.reasoningEffort)
      ? saved.reasoningEffort
      : DEFAULT_REASONING_EFFORT;
  const inferenceMode =
    modes.find(({ value }) => value === saved?.inferenceMode)?.value ??
    DEFAULT_INFERENCE_MODE;
  return {
    providers,
    current,
    selection,
    custom,
    key,
    efforts,
    modes,
    needsKey:
      !!current && !current.available && !browserKey(current.provider)?.trim(),
    settings: { provider, model, reasoningEffort, inferenceMode },
  };
}

export function ModelPicker({
  picker,
  locked,
  onChange,
}: {
  picker: ReturnType<typeof resolveModelPicker>;
  locked: boolean;
  onChange: (selection: AgentModelSelection) => void;
}) {
  const {
    providers,
    current,
    selection,
    custom,
    key,
    efforts,
    modes,
    needsKey,
  } = picker;
  const { provider, model, reasoningEffort, inferenceMode } = picker.settings;
  function select(next: NonNullable<AgentModelSelection>) {
    onChange({ ...next, optionsByModel: selection?.optionsByModel });
  }
  function saveOptions(options: {
    reasoningEffort: ReasoningEffort;
    inferenceMode: typeof inferenceMode;
  }) {
    if (!selection || !model.trim()) return;
    onChange({
      ...selection,
      optionsByModel: { ...selection.optionsByModel, [key]: options },
    });
  }
  return (
    <fieldset className="agent-model-picker" disabled={locked}>
      <legend className="sr-only">Model selection</legend>
      <div className="col-span-full flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2">
          <SlidersHorizontal aria-hidden="true" className="size-4" />
          Model settings
        </h3>
        <a
          className="flex items-center gap-1 text-xs underline underline-offset-2"
          href="#settings/model-keys"
        >
          <KeyRound aria-hidden="true" className="size-3.5" />
          {needsKey ? "Add API key" : "Manage keys"}
        </a>
      </div>
      <label htmlFor="agent-provider">
        Provider
        <NativeSelect
          id="agent-provider"
          name="provider"
          disabled={!providers?.length}
          value={provider ?? ""}
          onChange={(event) =>
            select({
              provider: providerSchema.parse(event.currentTarget.value),
              model: null,
            })
          }
        >
          {!current && (
            <NativeSelectOption value="" disabled>
              {providers === null ? "Loading…" : "Select a provider"}
            </NativeSelectOption>
          )}
          {providers?.map((entry) => (
            <NativeSelectOption key={entry.provider} value={entry.provider}>
              {entry.label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </label>
      <label htmlFor="agent-model">
        Model
        <NativeSelect
          id="agent-model"
          name="model"
          disabled={!provider}
          value={custom ? CUSTOM_MODEL_OPTION : model}
          onChange={(event) => {
            if (!provider) return;
            const { value } = event.currentTarget;
            select(
              value === CUSTOM_MODEL_OPTION
                ? { provider, model: null, custom: true }
                : { provider, model: value },
            );
          }}
        >
          <NativeSelectOption value="" disabled>
            Select a model
          </NativeSelectOption>
          {current?.models.map(({ id, label }) => (
            <NativeSelectOption key={id} value={id}>
              {label}
            </NativeSelectOption>
          ))}
          <NativeSelectOption value={CUSTOM_MODEL_OPTION}>
            Custom model…
          </NativeSelectOption>
        </NativeSelect>
      </label>
      {custom && provider && (
        <label className="col-span-full" htmlFor="agent-custom-model">
          Model ID
          <Input
            id="agent-custom-model"
            name="customModel"
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={model}
            onChange={(event) =>
              select({
                provider,
                model: event.currentTarget.value || null,
                custom: true,
              })
            }
          />
        </label>
      )}
      <label htmlFor="agent-reasoning">
        Reasoning effort
        <NativeSelect
          id="agent-reasoning"
          disabled={!model.trim()}
          value={reasoningEffort}
          onChange={(event) =>
            saveOptions({
              reasoningEffort: reasoningEffortSchema.parse(
                event.currentTarget.value,
              ),
              inferenceMode,
            })
          }
        >
          {efforts.map((value) => (
            <NativeSelectOption key={value} value={value}>
              {EFFORT_LABELS[value]}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </label>
      <label htmlFor="agent-inference-mode">
        Inference speed
        <NativeSelect
          id="agent-inference-mode"
          disabled={!model.trim()}
          value={inferenceMode}
          onChange={(event) =>
            saveOptions({
              reasoningEffort,
              inferenceMode: inferenceModeSchema.parse(
                event.currentTarget.value,
              ),
            })
          }
        >
          {modes.map(({ value, label }) => (
            <NativeSelectOption key={value} value={value}>
              {label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </label>
      {reasoningEffort === "persistent" && (
        <p className="col-span-full text-xs">
          Persistent reasoning may run for up to 24 hours and increase costs.
        </p>
      )}
      {(inferenceMode !== "standard" || reasoningEffort === "max") && (
        <p className="col-span-full text-xs">
          {inferenceMode !== "standard"
            ? "Faster inference may cost more."
            : "Max effort may take longer and cost more."}
        </p>
      )}
    </fieldset>
  );
}
