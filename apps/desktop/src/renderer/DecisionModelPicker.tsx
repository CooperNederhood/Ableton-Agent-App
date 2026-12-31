import { useCallback, useEffect, useRef, useState } from "react";
import { decisionConfigurationSchema } from "@ableton-agent/agent-config/schemas";
import type { RequestOf, ResponseOf } from "../contracts";

type Entry = ResponseOf<"events:decision-models">[number];
type Model = Entry["model"];
const names: Record<Model, string> = {
  "tev1:0.8b": "Tev 1 · 0.8B",
  "tev1:4b": "Tev 1 · 4B",
  "d1:2b": "D1 · 2B",
};
const size = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`;
const active = (entry: Entry) =>
  entry.status === "downloading" || entry.status === "verifying";

export function useDecisionModels() {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [error, setError] = useState("");
  const revision = useRef(0);
  const request = useCallback(
    async (action: RequestOf<"events:decision-models">) => {
      const id = ++revision.current;
      try {
        const next = await window.desktop.events.decisionModels(action);
        if (id !== revision.current) return;
        setEntries(next);
        setError("");
      } catch (cause) {
        if (id === revision.current)
          setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [],
  );
  useEffect(() => {
    void request({ action: "list" });
  }, [request]);
  useEffect(() => {
    if (error || !entries.some(active)) return;
    const timer = setTimeout(() => void request({ action: "list" }), 500);
    return () => clearTimeout(timer);
  }, [entries, error, request]);
  return { entries, error, request };
}

export function DecisionModelPicker({
  models: { entries, error, request },
  value,
  onChange,
}: {
  models: ReturnType<typeof useDecisionModels>;
  value: Model | undefined;
  onChange: (model: Model) => void;
}) {
  return (
    <>
      <label className="wiring-field">
        Local model
        <select
          required
          aria-label="Local model"
          value={value ?? ""}
          disabled={!entries.length || !!error}
          onChange={(e) => {
            const model = decisionConfigurationSchema.shape.model.parse(
              e.target.value,
            );
            onChange(model);
            void request({ action: "download", model });
          }}
        >
          <option disabled value="">
            {entries.length ? "Choose a model…" : "Checking models…"}
          </option>
          {entries.map(({ model, total, status }) => (
            <option key={model} value={model}>
              {names[model]} · {status === "ready" ? "Installed" : size(total)}
            </option>
          ))}
        </select>
      </label>
      {error ? (
        <div className="model-transfer" role="alert">
          Could not check local models. {error}
          <button
            type="button"
            onClick={() => void request({ action: "list" })}
          >
            Retry
          </button>
        </div>
      ) : (
        <>
          {!value && (
            <p className="wiring-help">
              Selecting a model downloads it once. It runs on this Mac.
            </p>
          )}
          {entries
            .filter((entry) => entry.model === value || active(entry))
            .map((entry) => {
              const { model, completed, total, status } = entry;
              if (status === "ready")
                return (
                  <span key={model} className="model-ready" role="status">
                    Ready offline
                  </span>
                );
              const percent =
                status === "verifying"
                  ? 100
                  : Math.min(99, Math.floor((completed / total) * 100));
              return (
                <div key={model} className="model-transfer">
                  {active(entry) ? (
                    <>
                      <span role="status">
                        {status === "verifying" ? "Verifying" : "Downloading"}{" "}
                        {names[model]}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          void request({ action: "cancel", model })
                        }
                      >
                        Cancel
                      </button>
                      <progress
                        aria-label={`${names[model]} download`}
                        max={100}
                        value={percent}
                      />
                      <span>
                        {size(completed)} of {size(total)}
                      </span>
                      <strong>{percent}%</strong>
                    </>
                  ) : (
                    <>
                      {entry.error ? (
                        <span role="alert">Download failed. {entry.error}</span>
                      ) : (
                        <span>{size(total)} to download</span>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          void request({ action: "download", model })
                        }
                      >
                        {entry.error ? "Retry" : "Download"}
                      </button>
                    </>
                  )}
                </div>
              );
            })}
        </>
      )}
    </>
  );
}
