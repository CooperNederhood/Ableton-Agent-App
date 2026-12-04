"""Arrangement track automation ramps for Live 11.

Live 11's Python API cannot edit an Arrangement automation lane directly, and
clip envelopes only accept flat steps. Live does copy a Session clip's mixer
envelope verbatim into the track lane when the clip is duplicated into the
Arrangement. So a carrier clip whose envelope is the exact ramp is loaded from
a generated ``.alc`` (via the User Library Browser), stamped over the range,
and removed. Clips under the range are parked on the carrier track and put
back as identical copies with new clip references.
"""

from __future__ import absolute_import, unicode_literals

import gzip
import math
import os
import struct

from .core_domain_commands import _clip_reference, _resolve_track, _track_reference
from .errors import ProtocolFailure
from .system_commands import _safe_lom_getattr, _same_lom_object

CARRIER_FOLDER = "Signature Automation"
CARRIER_NAME = "Signature automation carrier"
SILENCE_NAME = "silence.wav"
SILENCE_RATE = 48000
TEMPLATE_DIRECTORY = os.path.join(os.path.dirname(__file__), "automation_carriers")
PARAMETERS = {"volume": "volume", "pan": "panning"}
# Mixer AutomationTarget ids of the template track in automation_carriers/*.alc.
TEMPLATE_TARGETS = {
    "audio": {"pan": "146843", "volume": "146849"},
    "midi": {"pan": "146651", "volume": "146657"},
}
MAX_RAMP_BEATS = 16384.0
VALUE_TOLERANCE = 1e-5
CLIP_FIELDS = (
    "name", "start_time", "end_time", "looping", "start_marker", "end_marker",
    "loop_start", "loop_end", "muted", "color_index", "file_path", "warping",
    "gain", "pitch_coarse", "pitch_fine",
)


def carrier_folder():
    """User Library folder Live's Browser indexes; the script lives in it."""
    remote_scripts = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if os.path.basename(remote_scripts) != "Remote Scripts":
        raise ProtocolFailure(
            "unsupported_capability",
            "Arrangement automation needs the Remote Script installed in the User Library",
        )
    return os.path.join(os.path.dirname(remote_scripts), CARRIER_FOLDER)


def _silence_bytes():
    frames = SILENCE_RATE
    data = b"\x00\x00" * frames
    return b"".join((
        b"RIFF", struct.pack("<I", 36 + len(data)), b"WAVE",
        b"fmt ", struct.pack("<IHHIIHH", 16, 1, 1, SILENCE_RATE, SILENCE_RATE * 2, 2, 16),
        b"data", struct.pack("<I", len(data)), data,
    ))


def _attribute(value):
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


def _number(value):
    return "%.17g" % value


def _carrier_document(kind, folder, parameter_name=None, length=4.0, start=0.0, end=0.0):
    # Live's embedded Python has no pyexpat, so the templates carry placeholders.
    with gzip.open(os.path.join(TEMPLATE_DIRECTORY, kind + ".alc"), "rb") as handle:
        text = handle.read().decode("utf-8")
    envelope = ""
    if parameter_name is not None:
        events = "".join(
            '<FloatEvent Id="%d" Time="%s" Value="%s" />' % (index, _number(time), _number(value))
            for index, (time, value) in enumerate(((-63072000, start), (0, start), (length, end)))
        )
        envelope = (
            '<ClipEnvelope Id="0"><EnvelopeTarget><PointeeId Value="%s" /></EnvelopeTarget>'
            "<Automation><Events>%s</Events><AutomationTransformViewState>"
            '<IsTransformPending Value="false" /><TimeAndValueTransforms />'
            "</AutomationTransformViewState></Automation><LoopSlot><Value /></LoopSlot>"
            '<ScrollerTimePreserver><LeftTime Value="0" /><RightTime Value="0" />'
            "</ScrollerTimePreserver></ClipEnvelope>"
        ) % (TEMPLATE_TARGETS[kind][parameter_name], events)
    silence = os.path.join(folder, SILENCE_NAME)
    replacements = {
        "{{LENGTH}}": _number(length),
        "{{ENVELOPES}}": envelope,
        "{{SAMPLE_PATH}}": _attribute(silence),
        "{{SAMPLE_SIZE}}": str(os.path.getsize(silence)) if kind == "audio" else "",
    }
    for placeholder, value in replacements.items():
        text = text.replace(placeholder, value)
    return text.encode("utf-8")


def _write_atomic(path, data, compress=True):
    temporary = path + ".tmp"
    if compress:
        with gzip.open(temporary, "wb") as handle:
            handle.write(data)
    else:
        with open(temporary, "wb") as handle:
            handle.write(data)
    os.rename(temporary, path)


def prepare_carriers(folder=None):
    """Create indexed carrier files early; Live's Browser indexes new files asynchronously."""
    folder = folder or carrier_folder()
    if not os.path.isdir(folder):
        os.makedirs(folder)
    silence = os.path.join(folder, SILENCE_NAME)
    if not os.path.exists(silence):
        _write_atomic(silence, _silence_bytes(), compress=False)
    for kind in ("audio", "midi"):
        path = os.path.join(folder, kind + ".alc")
        if not os.path.exists(path):
            _write_atomic(path, _carrier_document(kind, folder))
    return folder


def validate_write_ramp(params):
    keys = {"action", "view", "track", "parameter", "startBeat", "endBeat", "startValue", "endValue"}
    if not isinstance(params, dict) or set(params) != keys or params["action"] != "write-ramp":
        return "Invalid Arrangement ramp parameters"
    track = params["track"]
    numbers = [params[key] for key in ("startBeat", "endBeat", "startValue", "endValue")]
    if (
        params["view"] != "arrangement"
        or params["parameter"] not in PARAMETERS
        or not isinstance(track, dict)
        or track.get("kind") != "regular"
        or any(isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) for value in numbers)
        or params["startBeat"] < 0
        or not 0 < params["endBeat"] - params["startBeat"] <= MAX_RAMP_BEATS
    ):
        return "Invalid Arrangement ramp target, parameter, range, or values"
    return None


def _clip_state(clip):
    return tuple(_safe_lom_getattr(clip, name) for name in CLIP_FIELDS)


def _overlapping(track, start, end):
    return [
        clip for clip in tuple(_safe_lom_getattr(track, "arrangement_clips", ()) or ())
        if clip.end_time > start and clip.start_time < end
    ]


def _browser_item(browser, file_name):
    for folder in tuple(browser.user_library.children):
        if folder.name == CARRIER_FOLDER:
            for item in tuple(folder.children):
                if item.name == file_name and item.is_loadable:
                    return item
    raise ProtocolFailure(
        "conflict",
        "Live's Browser has not indexed the automation carrier yet; retry in a few seconds",
        retryable=True,
    )


def _view_state(application, song):
    view = application.view
    return {
        "session": bool(view.is_view_visible("Session")),
        "track": song.view.selected_track,
        "slot": song.view.highlighted_clip_slot,
    }


def _restore_view(application, song, state):
    try:
        song.view.selected_track = state["track"]
        if state["slot"] is not None:
            song.view.highlighted_clip_slot = state["slot"]
    except Exception:
        pass
    application.view.show_view("Session" if state["session"] else "Arranger")


def _load_carrier(context, track, kind, document):
    folder = prepare_carriers()
    _write_atomic(os.path.join(folder, kind + ".alc"), document)
    application, song = context.application, context.song
    item = _browser_item(application.browser, kind + ".alc")
    before = tuple(song.tracks)
    application.view.show_view("Session")
    song.view.selected_track = track
    application.browser.load_item(item)
    added = [candidate for candidate in tuple(song.tracks) if not any(_same_lom_object(candidate, old) for old in before)]
    if len(added) != 1:
        for extra in added:
            _delete_track(song, extra)
        raise ProtocolFailure("conflict", "Live did not load exactly one automation carrier track")
    return added[0]


def _delete_track(song, track):
    for index, candidate in enumerate(tuple(song.tracks)):
        if _same_lom_object(candidate, track):
            song.delete_track(index)
            return


def execute_write_ramp(context, params):
    song, application = context.song, context.application
    track = _resolve_track(context, params["track"], bounded=True)
    if bool(_safe_lom_getattr(track, "is_foldable", False)):
        raise ProtocolFailure("unsupported_capability", "Group tracks have no Arrangement clips to carry automation")
    if song.is_playing or song.record_mode:
        raise ProtocolFailure("conflict", "Stop playback and Arrangement recording before writing automation")
    attribute = PARAMETERS[params["parameter"]]
    parameter = getattr(track.mixer_device, attribute)
    start_value, end_value = float(params["startValue"]), float(params["endValue"])
    if not all(parameter.min - VALUE_TOLERANCE <= value <= parameter.max + VALUE_TOLERANCE for value in (start_value, end_value)):
        raise ProtocolFailure("invalid_params", "Automation values are outside the parameter range %g..%g" % (parameter.min, parameter.max))
    start, end = float(params["startBeat"]), float(params["endBeat"])
    length = end - start
    kind = "midi" if bool(_safe_lom_getattr(track, "has_midi_input", False)) else "audio"
    originals = _overlapping(track, start, end)
    expected = sorted(_clip_state(clip) for clip in originals)
    low = min([start] + [clip.start_time for clip in originals])
    high = max([end] + [clip.end_time for clip in originals])
    folder = carrier_folder()
    view = _view_state(application, song)
    position = song.current_song_time
    carrier_track = None
    parked = []
    stamped = False
    song.begin_undo_step()
    try:
        carrier_track = _load_carrier(context, track, kind, _carrier_document(
            kind, prepare_carriers(folder), params["parameter"], length, start_value, end_value))
        slot = carrier_track.clip_slots[0]
        carrier = slot.clip if slot.has_clip else None
        envelope = carrier and carrier.automation_envelope(getattr(carrier_track.mixer_device, attribute))
        if (
            envelope is None
            or abs(carrier.length - length) > VALUE_TOLERANCE
            or any(
                abs(envelope.value_at_time(length * fraction) - (start_value + (end_value - start_value) * fraction)) > VALUE_TOLERANCE
                for fraction in (0.0, 0.25, 0.5, 0.75, 1.0)
            )
        ):
            raise ProtocolFailure("conflict", "Loaded automation carrier does not match the requested ramp")
        for clip in originals:
            parked.append((carrier_track.duplicate_clip_to_arrangement(clip, clip.start_time), clip.start_time))
        stamp = track.duplicate_clip_to_arrangement(carrier, start)
        stamped = True
        if abs(stamp.start_time - start) > VALUE_TOLERANCE or abs(stamp.end_time - end) > VALUE_TOLERANCE:
            raise ProtocolFailure("conflict", "Automation carrier landed at the wrong Arrangement position")
    finally:
        try:
            if stamped:
                for clip in _overlapping(track, low, high):
                    track.delete_clip(clip)
                for copy, time in parked:
                    track.duplicate_clip_to_arrangement(copy, time)
            if carrier_track is not None:
                _delete_track(song, carrier_track)
        finally:
            # Duplicating into the Arrangement moves the stopped playhead to the pasted clip.
            song.current_song_time = position
            _restore_view(application, song, view)
            song.end_undo_step()
    restored = _overlapping(track, low, high)
    if sorted(_clip_state(clip) for clip in restored) != expected:
        raise ProtocolFailure("conflict", "Arrangement clips under the ramp were not restored exactly")
    return {
        "action": "write-ramp",
        "view": "arrangement",
        "trackReference": _track_reference(context, track),
        "parameter": params["parameter"],
        "startBeat": start,
        "endBeat": end,
        "startValue": start_value,
        "endValue": end_value,
        "restoredClips": [
            {
                "clipId": _clip_reference(context, clip),
                "name": _safe_lom_getattr(clip, "name", "") or "",
                "startBeat": clip.start_time,
                "endBeat": clip.end_time,
            }
            for clip in sorted(restored, key=lambda clip: clip.start_time)
        ],
        "automationState": int(_safe_lom_getattr(parameter, "automation_state", 0) or 0),
        "verified": True,
        "warnings": (
            ["Clips under the ramp were restored as identical copies with new clip references."]
            if restored else []
        ),
    }
