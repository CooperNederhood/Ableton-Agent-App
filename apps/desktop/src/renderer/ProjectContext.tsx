import type { ProjectSelection } from "@ableton-agent/agent-config/schemas";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import type {
  DesktopLiveSetSnapshot,
  DesktopTrack,
  ProjectPreviewResult,
} from "../contracts";

type Rule = ProjectSelection[number];
const modes = {
  all: "All Session clips",
  playing: "Currently playing clip",
  specific: "Specific clips",
};
const hints = {
  all: "New Session clips are included automatically.",
  playing: "Follows playback, not the Workspace selection.",
  specific: "Only these clips are included. Their contents stay up to date.",
};

function clipsFor(
  snapshot: DesktopLiveSetSnapshot | undefined,
  track: DesktopTrack,
) {
  return (
    snapshot?.sessionClips?.filter((clip) => clip.trackId === track.id) ??
    track.clips
  );
}

function clipName(clip: DesktopTrack["clips"][number]) {
  return clip.name || `Scene ${clip.sceneIndex + 1}`;
}

function summary(
  rule: Rule,
  track: DesktopTrack,
  snapshot: DesktopLiveSetSnapshot | undefined,
) {
  const clips = clipsFor(snapshot, track);
  const names =
    rule.mode === "specific"
      ? rule.clipReferences?.map((id) => {
          const clip = clips.find((c) => c.id === id);
          return clip ? clipName(clip) : "Unavailable clip · Reselect";
        })
      : clips
          .filter((c) => rule.mode === "all" || c.status === "playing")
          .map(clipName);
  return [modes[rule.mode], ...(names ?? [])].join(" · ");
}

function strip(track: DesktopTrack | undefined) {
  return {
    "--row-color": track?.color || "var(--track-none)",
  } as CSSProperties;
}

function AttachmentPreview({
  sessionId,
  selection,
  recipient,
}: {
  sessionId: string;
  selection: ProjectSelection;
  recipient: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<ProjectPreviewResult | null>();
  const [open, setOpen] = useState(false);
  // The parent keys the inspector by wire and serialized rules. Keep the same
  // request across equivalent state broadcasts, but discard it on a wire change.
  const rules = useRef(selection);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const result = await window.desktop.events.previewProjectContext({
          sessionId,
          selection: rules.current,
        });
        if (!disposed) setPreview(result);
      } catch {
        if (!disposed) setPreview(null);
      }
      if (!disposed && !open) timer = setTimeout(() => void read(), 5000);
    };
    void read();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [sessionId, open]);
  const status =
    preview === null
      ? "Unavailable"
      : preview?.status === "ready"
        ? "Ready"
        : preview?.status === "partial"
          ? "Partial"
          : "Pending";
  return (
    <>
      <div className="project-row">
        <span role="status" className="project-grow">
          <b
            className={
              preview?.status === "ready" ? "project-ready" : undefined
            }
          >
            ● {status}
          </b>
          {preview &&
            `  ${preview.clipCount} clip${preview.clipCount === 1 ? "" : "s"} · ${preview.noteCount} note${preview.noteCount === 1 ? "" : "s"}`}
        </span>
        <button
          type="button"
          onClick={() => {
            setPreview(undefined);
            setOpen(true);
            dialog.current?.showModal();
          }}
        >
          Preview…
        </button>
      </div>
      <dialog
        ref={dialog}
        className="projection-dialog project-dialog"
        aria-label="Context preview"
        onClose={() => setOpen(false)}
      >
        <header>
          <strong className="project-grow">
            Context preview · {recipient}
          </strong>
          <button
            type="button"
            onClick={() => {
              dialog.current?.close();
              setOpen(false);
            }}
          >
            Close
          </button>
        </header>
        <div className="project-body">
          <p className="wiring-help">
            This connection now. Other reports or later changes to the Set may
            affect what’s included at delivery.
          </p>
          <b role="status">{status}</b>
          {preview && <pre>{preview.text}</pre>}
        </div>
      </dialog>
    </>
  );
}

export function ProjectContext({
  sessionId,
  snapshot,
  selection = [],
  recipient,
  scheduled,
  disabled,
  onChange,
}: {
  sessionId: string;
  snapshot: DesktopLiveSetSnapshot | undefined;
  selection: ProjectSelection | undefined;
  recipient: string;
  scheduled?: boolean;
  disabled: boolean;
  onChange: (selection: ProjectSelection) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [index, setIndex] = useState(-1);
  const [draft, setDraft] = useState<Rule>();
  const tracks =
    snapshot?.tracks.filter((t) => t.kind === "midi" || t.kind === "audio") ??
    [];
  const used = (id: string, except = -1) =>
    selection.some((rule, i) => i !== except && rule.trackReference === id);
  const next = tracks.find((t) => !used(t.id));
  const edit = (i: number, rule: Rule) => {
    setIndex(i);
    setDraft(rule);
    dialog.current?.showModal();
  };
  const track = tracks.find((t) => t.id === draft?.trackReference);
  const clips = track ? clipsFor(snapshot, track) : [];
  const ids = draft?.clipReferences ?? [];
  const missing = ids.filter((id) => !clips.some((c) => c.id === id));
  const apply = () => {
    if (!track || !draft) return;
    const rule: Rule = { trackReference: track.id, mode: draft.mode };
    if (rule.mode === "specific") rule.clipReferences = ids;
    const result = [...selection];
    result[index < 0 ? result.length : index] = rule;
    dialog.current?.close();
    onChange(result);
  };
  return (
    <section className="project-context" aria-label="Project context">
      <div className="project-row">
        <b className="wiring-sub project-grow">Project context</b>
        <button
          type="button"
          disabled={disabled || !next}
          onClick={() =>
            next && edit(-1, { trackReference: next.id, mode: "playing" })
          }
        >
          + Add track…
        </button>
      </div>
      {selection.length ? (
        <>
          <div className="project-sheet">
            {selection.map((rule, i) => {
              const source = tracks.find((t) => t.id === rule.trackReference);
              const name = source?.name ?? "Unavailable track";
              const detail = source
                ? summary(rule, source, snapshot)
                : "Edit to reselect this track.";
              return (
                <div
                  key={rule.trackReference}
                  className="project-track"
                  style={strip(source)}
                >
                  <div className="project-row">
                    <b
                      className="project-grow wiring-node-name"
                      title={source?.name ?? rule.trackReference}
                    >
                      {name}
                    </b>
                    <button
                      type="button"
                      aria-label={`Edit ${name}`}
                      disabled={disabled}
                      onClick={() => edit(i, rule)}
                    >
                      Edit…
                    </button>
                    <button
                      type="button"
                      aria-label={`Remove ${name}`}
                      disabled={disabled}
                      onClick={() =>
                        onChange(selection.filter((_, j) => j !== i))
                      }
                    >
                      ×
                    </button>
                  </div>
                  <div className="project-detail" title={detail}>
                    {detail}
                  </div>
                </div>
              );
            })}
          </div>
          <AttachmentPreview
            sessionId={sessionId}
            selection={selection}
            recipient={recipient}
          />
          <p className="wiring-help">
            {scheduled
              ? "Refresh before each trigger."
              : "Stay updated as the Set changes."}
          </p>
        </>
      ) : (
        <p className="wiring-help">
          {tracks.length
            ? `Attach clips and MIDI notes to each ${scheduled ? "message" : "report"} sent to ${recipient}.`
            : "Connect a Live Set with MIDI or audio tracks to attach clips."}
        </p>
      )}
      <dialog
        ref={dialog}
        className="projection-dialog project-dialog"
        aria-label="Choose project context"
      >
        <header>
          <strong>{index < 0 ? "Add" : "Edit"} project context</strong>
          <span className="wiring-node-name" title={recipient}>
            → {recipient}
          </span>
        </header>
        {draft && (
          <div className="project-body">
            <label>
              Track
              <select
                aria-label="Track"
                value={draft.trackReference}
                onChange={(e) =>
                  setDraft({ trackReference: e.target.value, mode: "playing" })
                }
              >
                {!track && (
                  <option value={draft.trackReference} disabled>
                    Unavailable · Reselect track
                  </option>
                )}
                {tracks.map((t) => (
                  <option key={t.id} value={t.id} disabled={used(t.id, index)}>
                    {t.index === undefined ? "" : `${t.index + 1} · `}
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Include
              <select
                aria-label="Include"
                value={draft.mode}
                onChange={(e) =>
                  setDraft({ ...draft, mode: e.target.value as Rule["mode"] })
                }
              >
                {Object.entries(modes).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {track && (
              <div className="project-sheet">
                {draft.mode === "specific" &&
                  missing.map((id) => (
                    <label
                      className="project-row project-track"
                      key={id}
                      title={id}
                    >
                      <input
                        type="checkbox"
                        checked
                        onChange={() =>
                          setDraft({
                            ...draft,
                            clipReferences: ids.filter((ref) => ref !== id),
                          })
                        }
                      />
                      Unavailable clip · Uncheck to remove
                    </label>
                  ))}
                {clips
                  .filter(
                    (c) => draft.mode !== "playing" || c.status === "playing",
                  )
                  .map((c) => (
                    <label
                      key={c.id}
                      className="project-row project-track"
                      style={strip(track)}
                    >
                      {draft.mode === "specific" && (
                        <input
                          type="checkbox"
                          checked={ids.includes(c.id)}
                          onChange={(e) =>
                            setDraft({
                              ...draft,
                              clipReferences: e.target.checked
                                ? [...ids, c.id]
                                : ids.filter((id) => id !== c.id),
                            })
                          }
                        />
                      )}
                      <span>Scene {c.sceneIndex + 1}</span>
                      <b
                        className="project-grow wiring-node-name"
                        title={c.name}
                      >
                        {c.name || "Untitled"}
                      </b>
                      {c.status === "playing" && <span>▶ Playing</span>}
                      {track.kind === "audio"
                        ? "Audio · Metadata only"
                        : "noteCount" in c && typeof c.noteCount === "number"
                          ? `${c.noteCount} notes`
                          : null}
                    </label>
                  ))}
                {(draft.mode === "playing"
                  ? !clips.some((c) => c.status === "playing")
                  : !clips.length) && (
                  <div className="project-track">
                    {draft.mode === "playing"
                      ? "No playing clip shown."
                      : "No Session clips shown."}
                  </div>
                )}
              </div>
            )}
            <p className="wiring-help">{hints[draft.mode]}</p>
          </div>
        )}
        <footer>
          <button type="button" onClick={() => dialog.current?.close()}>
            Cancel
          </button>
          <button
            type="button"
            className="primary"
            disabled={
              disabled ||
              !track ||
              (draft?.mode === "specific" && (!ids.length || !!missing.length))
            }
            onClick={apply}
          >
            {index < 0 ? "Attach track" : "Apply changes"}
          </button>
        </footer>
      </dialog>
    </section>
  );
}
