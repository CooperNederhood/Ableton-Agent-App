"""Automation ramps for Live 11 clip envelopes and Arrangement track lanes.

Live 11's Python API cannot edit an Arrangement automation lane directly, and
clip envelopes only accept flat steps. Live does copy a Session clip's
envelopes into the track lane when the clip is duplicated into the
Arrangement, matching each device by its position and type in the chain.

* Mixer volume/pan: a carrier clip whose envelope is the exact two-point line
  is loaded from a generated ``.alc`` (via the User Library Browser).
* Sends and device parameters: the target track is duplicated, so the carrier
  has the same chain, and a Session clip on it gets fine flat steps.

The carrier clip is stamped over the range and its track removed. Clips under
the range are parked on the carrier track and put back as identical copies
with new clip references.
"""

from __future__ import absolute_import, unicode_literals

import gzip
import math
import os
import struct

from .core_domain_commands import _clip_reference, _resolve_track, _track_reference
from .device_commands import _device_reference, _parameter_reference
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
# Clip envelopes only take flat steps: 1/16 beat apart, at most MAX_STEPS per ramp.
STEP_BEATS = 1.0 / 16
MAX_STEPS = 1024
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


def ramp_steps(start_time, end_time, start_value, end_value):
    """Flat steps for a linear ramp: the first holds start_value, the last end_value."""
    length = end_time - start_time
    count = max(2, min(MAX_STEPS, int(math.ceil(length / STEP_BEATS - 1e-9))))
    duration = length / count
    return [
        (start_time + duration * index, duration,
         start_value + (end_value - start_value) * index / (count - 1))
        for index in range(count)
    ]


def step_midpoint(time, duration):
    """Where to read a step back: at its start time Live reports the value before the jump."""
    return time + duration / 2


def write_ramp_steps(envelope, start_time, end_time, start_value, end_value):
    """Write the ramp; returns the values read back at the first and last step."""
    steps = ramp_steps(start_time, end_time, start_value, end_value)
    for time, duration, value in steps:
        envelope.insert_step(time, duration, value)
    first, last = steps[0], steps[-1]
    return (len(steps), float(envelope.value_at_time(step_midpoint(*first[:2]))),
            float(envelope.value_at_time(step_midpoint(*last[:2]))))


def _is_index(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _is_name(value):
    return isinstance(value, str) and len(value) <= 256


def _valid_parameter(selector):
    if not isinstance(selector, dict):
        return False
    kind = selector.get("kind")
    if kind == "mixer":
        return set(selector) == {"kind", "name"} and selector["name"] in PARAMETERS
    identity = ("expectedParameterReference", "expectedParameterName")
    if kind == "send":
        return (
            set(selector) == {"kind", "sendIndex"} | set(identity)
            and _is_index(selector["sendIndex"])
            and all(_is_name(selector[key]) for key in identity)
        )
    device = ("expectedDeviceReference", "expectedDeviceName")
    return (
        kind == "device"
        and set(selector) == {"kind", "deviceIndex", "parameterIndex"} | set(identity) | set(device)
        and _is_index(selector["deviceIndex"])
        and _is_index(selector["parameterIndex"])
        and all(_is_name(selector[key]) for key in identity + device)
    )


def validate_write_ramp(params):
    keys = {"action", "track", "parameter", "startBeat", "endBeat", "startValue", "endValue"}
    if not isinstance(params, dict) or set(params) != keys or params["action"] != "write-ramp":
        return "Invalid Arrangement ramp parameters"
    track = params["track"]
    numbers = [params[key] for key in ("startBeat", "endBeat", "startValue", "endValue")]
    if (
        not _valid_parameter(params["parameter"])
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


def _parameter_path(track, selector):
    """The selected (device, parameter) on ``track``, or a carrier copy of it."""
    kind = selector["kind"]
    mixer = track.mixer_device
    if kind == "mixer":
        return None, getattr(mixer, PARAMETERS[selector["name"]])
    if kind == "send":
        sends = tuple(_safe_lom_getattr(mixer, "sends", ()) or ())
        index = selector["sendIndex"]
        return None, sends[index] if index < len(sends) else None
    devices = tuple(_safe_lom_getattr(track, "devices", ()) or ())
    index = selector["deviceIndex"]
    device = devices[index] if index < len(devices) else None
    parameters = tuple(_safe_lom_getattr(device, "parameters", ()) or ()) if device is not None else ()
    index = selector["parameterIndex"]
    return device, parameters[index] if index < len(parameters) else None


def automation_parameters(context, track):
    """Every (selector, parameter) on ``track`` that can carry automation, in mixer-then-device order."""
    mixer = track.mixer_device
    found = [({"kind": "mixer", "name": name}, getattr(mixer, attribute)) for name, attribute in PARAMETERS.items()]
    for index, send in enumerate(tuple(_safe_lom_getattr(mixer, "sends", ()) or ())):
        found.append(({"kind": "send", "sendIndex": index,
                       "expectedParameterReference": _parameter_reference(context, send),
                       "expectedParameterName": _safe_lom_getattr(send, "name", "") or ""}, send))
    for device_index, device in enumerate(tuple(_safe_lom_getattr(track, "devices", ()) or ())):
        device_identity = {"expectedDeviceReference": _device_reference(context, device),
                           "expectedDeviceName": _safe_lom_getattr(device, "name", "") or ""}
        for index, parameter in enumerate(tuple(_safe_lom_getattr(device, "parameters", ()) or ())):
            found.append((dict({"kind": "device", "deviceIndex": device_index, "parameterIndex": index,
                                "expectedParameterReference": _parameter_reference(context, parameter),
                                "expectedParameterName": _safe_lom_getattr(parameter, "name", "") or ""},
                               **device_identity), parameter))
    return found


def resolve_parameter(context, track, selector):
    device, parameter = _parameter_path(track, selector)
    if parameter is None:
        raise ProtocolFailure("not_found", "Automation parameter no longer exists")
    if selector["kind"] == "mixer":
        return parameter
    if selector["kind"] == "device" and (
        _device_reference(context, device) != selector["expectedDeviceReference"]
        or (_safe_lom_getattr(device, "name", "") or "") != selector["expectedDeviceName"]
    ):
        raise ProtocolFailure("stale_reference", "Device identity changed")
    if (
        _parameter_reference(context, parameter) != selector["expectedParameterReference"]
        or (_safe_lom_getattr(parameter, "name", "") or "") != selector["expectedParameterName"]
    ):
        raise ProtocolFailure("stale_reference", "Parameter identity changed")
    return parameter


def _duplicate_carrier(song, track):
    before = tuple(song.tracks)
    index = next(index for index, candidate in enumerate(before) if _same_lom_object(candidate, track))
    song.duplicate_track(index)
    added = [candidate for candidate in tuple(song.tracks) if not any(_same_lom_object(candidate, old) for old in before)]
    if len(added) != 1:
        for extra in added:
            _delete_track(song, extra)
        raise ProtocolFailure("conflict", "Live did not duplicate exactly one automation carrier track")
    return added[0]


def _stepped_carrier(carrier_track, kind, folder, selector, parameter_name, length, start_value, end_value):
    """A Session clip of ``length`` on the duplicated track, stepping the same parameter."""
    _, parameter = _parameter_path(carrier_track, selector)
    if parameter is None or (_safe_lom_getattr(parameter, "name", "") or "") != parameter_name:
        raise ProtocolFailure("conflict", "Automation carrier track lacks the target parameter")
    slot = carrier_track.clip_slots[0]
    if slot.has_clip:
        slot.delete_clip()
    if kind == "midi":
        slot.create_clip(length)
        clip = slot.clip
    else:
        slot.create_audio_clip(os.path.join(folder, SILENCE_NAME))
        clip = slot.clip
        clip.warping = True
        clip.looping = True
        clip.loop_start = 0.0
        clip.loop_end = length
        clip.end_marker = length
    envelope = clip.create_automation_envelope(parameter)
    _, first, last = write_ramp_steps(envelope, 0.0, length, start_value, end_value)
    if (
        abs(clip.length - length) > VALUE_TOLERANCE
        or abs(first - start_value) > VALUE_TOLERANCE
        or abs(last - end_value) > VALUE_TOLERANCE
    ):
        raise ProtocolFailure("conflict", "Stepped automation carrier does not match the requested ramp")
    return clip


def _linear_carrier(carrier_track, name, length, start_value, end_value):
    slot = carrier_track.clip_slots[0]
    carrier = slot.clip if slot.has_clip else None
    envelope = carrier and carrier.automation_envelope(getattr(carrier_track.mixer_device, PARAMETERS[name]))
    if (
        envelope is None
        or abs(carrier.length - length) > VALUE_TOLERANCE
        or any(
            abs(envelope.value_at_time(length * fraction) - (start_value + (end_value - start_value) * fraction)) > VALUE_TOLERANCE
            for fraction in (0.0, 0.25, 0.5, 0.75, 1.0)
        )
    ):
        raise ProtocolFailure("conflict", "Loaded automation carrier does not match the requested ramp")
    return carrier


def execute_write_ramp(context, params):
    song, application = context.song, context.application
    track = _resolve_track(context, params["track"], bounded=True)
    if bool(_safe_lom_getattr(track, "is_foldable", False)):
        raise ProtocolFailure("unsupported_capability", "Group tracks have no Arrangement clips to carry automation")
    if song.is_playing or song.record_mode:
        raise ProtocolFailure("conflict", "Stop playback and Arrangement recording before writing automation")
    selector = params["parameter"]
    parameter = resolve_parameter(context, track, selector)
    start_value, end_value = float(params["startValue"]), float(params["endValue"])
    if not all(parameter.min - VALUE_TOLERANCE <= value <= parameter.max + VALUE_TOLERANCE for value in (start_value, end_value)):
        raise ProtocolFailure("invalid_params", "Automation values are outside the parameter range %g..%g" % (parameter.min, parameter.max))
    start, end = float(params["startBeat"]), float(params["endBeat"])
    length = end - start
    kind = "midi" if bool(_safe_lom_getattr(track, "has_midi_input", False)) else "audio"
    linear = selector["kind"] == "mixer"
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
        prepare_carriers(folder)
        if linear:
            name = selector["name"]
            carrier_track = _load_carrier(context, track, kind, _carrier_document(
                kind, folder, name, length, start_value, end_value))
            carrier = _linear_carrier(carrier_track, name, length, start_value, end_value)
        else:
            carrier_track = _duplicate_carrier(song, track)
            carrier = _stepped_carrier(
                carrier_track, kind, folder, selector, parameter.name, length, start_value, end_value)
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
        "trackReference": _track_reference(context, track),
        "parameter": dict(selector),
        "shape": "line" if linear else "steps",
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
        "verified": True,
        "warnings": (
            ["Clips under the ramp were restored as identical copies with new clip references."]
            if restored else []
        ),
    }
