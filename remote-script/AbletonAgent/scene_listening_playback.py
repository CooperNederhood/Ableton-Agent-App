"""Pass-owned, message-rate observation of a single Live Scene.fire()."""

import time
import uuid

from .core_domain_commands import _number
from .errors import ProtocolFailure
from .executor import DeferredResult
from .listening_commands import inspect_listening_context, scene_sources
from .listening_playback import _overdub_state
from .system_commands import _safe_lom_getattr


def _require(condition, detail):
    if not condition:
        raise ProtocolFailure("conflict", detail)


class SceneLease(object):
    def __init__(self, context, params, identity_builder):
        self.context, self.params, self.identity_builder = context, params, identity_builder
        self.song = context.song
        self.token = {"ownerId": params["ownerId"], "passId": params["passId"],
                      "liveSetId": params["expectedLiveSetId"], "generation": str(uuid.uuid4())}
        self.origin, self.last_beat = None, None
        self.lost, self.covered = False, False
        self.monitors = []
        self.nonloop_ends = {}
        self.complete_source = True
        self.tempo = self.song.tempo
        self.deadline = time.monotonic() + 30 + params["range"]["endBeat"] * 60 / self.tempo

    def sources(self):
        _require(self.identity_builder(self.song)["liveSetId"] == self.token["liveSetId"],
                 "Scene listening Set changed")
        for field in ("record_mode", "session_record"):
            _require(_safe_lom_getattr(self.song, field) is False, "Recording state is unsafe or unknown")
        _require(_overdub_state(self.song) is False and
                 isinstance(_safe_lom_getattr(self.song, "session_automation_record"), bool),
                 "Recording state is unsafe or unknown")
        scene, observed = scene_sources(self.context, self.params["scene"]["target"])
        _require(observed == self.params["scene"], "Scene sources changed")
        return scene, observed

    def watch(self, obj, field, changed):
        add = _safe_lom_getattr(obj, "add_" + field + "_listener")
        remove = _safe_lom_getattr(obj, "remove_" + field + "_listener")
        _require(callable(add) and callable(remove), "Scene ownership monitor unavailable: " + field)
        add(changed)
        self.monitors.append((remove, changed))

    def watch_triggers(self, observed):
        index = observed["target"]["index"]
        tracks = self.song.tracks

        def watch_edge(obj, field, queued):
            seen, previous = False, False

            def changed():
                nonlocal seen, previous
                current = queued()
                if current and not previous:
                    # The initial launch can emit one rising edge per property.
                    # After onset, even a same-slot launch on a loop boundary is foreign.
                    if seen or self.origin is not None:
                        self.lost = True
                    seen = True
                previous = current
            self.watch(obj, field, changed)

        for track in tracks:
            watch_edge(track, "fired_slot_index", lambda t=track: t.fired_slot_index != -1)
        for target in observed["clips"]:
            i = target["track"]["index"]
            clip = tracks[i].clip_slots[index].clip
            _require(clip.is_triggered is False, "Scene clip has a queued launch")
            watch_edge(clip, "playing_status", lambda c=clip: c.is_triggered)
            if clip.looping is False:
                self.nonloop_ends[i] = clip.end_marker - clip.start_marker

    def sample(self):
        _require(not self.lost, "Scene playback ownership was lost")
        _, observed = self.sources()
        if self.song.is_playing is not True:
            return False
        _require(self.song.tempo == self.tempo, "Scene capture tempo changed")
        beat = self.song.current_song_time
        _require(_number(beat, 0) and (self.last_beat is None or beat >= self.last_beat),
                 "Scene playback was interrupted")
        origins = []
        index = observed["target"]["index"]
        tracks = self.song.tracks
        occupied = {target["track"]["index"] for target in observed["clips"]}
        for i, track in enumerate(tracks):
            if track.fired_slot_index != -1:
                return False
            if (i not in occupied and not _safe_lom_getattr(track, "is_foldable", False)
                    and track.playing_slot_index not in (-1, -2)):
                return False
        for target in observed["clips"]:
            i = target["track"]["index"]
            track = tracks[i]
            clip = track.clip_slots[index].clip
            if clip.is_triggered:
                return False
            if (self.origin is not None and i in self.nonloop_ends and clip.looping is False
                    and (track.playing_slot_index in (-1, index)
                         or track.playing_slot_index == -2 and clip.is_playing is False)
                    and (clip.is_playing is False or track.playing_slot_index == -1)
                    and clip.start_time in (0, self.origin)
                    and clip.playing_position in (0, clip.start_marker, clip.end_marker)):
                # The scene still owns transport after a one-shot reaches its end.
                # A short contributor cannot certify the full requested clip range.
                end = self.nonloop_ends[i]
                if (end < self.params["range"]["endBeat"] or beat - self.origin < end - 0.25):
                    self.complete_source = False
                continue
            if track.playing_slot_index != index or clip.is_playing is not True:
                return False
            start = _safe_lom_getattr(clip, "start_time")
            _require(_number(start, 0) and start <= beat, "Clip launch origin unavailable")
            if self.origin is not None and abs(start - self.origin) > 1e-6:
                length = clip.loop_end - clip.loop_start if clip.looping else 0
                wraps = round((start - self.origin) / length) if length > 0 else 0
                _require(wraps >= 1 and abs(start - self.origin - wraps * length) <= 1e-6,
                         "Scene clip was relaunched")
            origins.append(start)
        if self.origin is None:
            _require(max(origins) - min(origins) <= 1e-6, "Scene clips did not launch together")
            self.origin = origins[0]
        self.last_beat = beat
        self.covered = self.complete_source and beat - self.origin >= self.params["range"]["endBeat"]
        return True

    def release(self, confirm_stop=False):
        def receipt(stopped):
            return {"schemaVersion": 1, "ownership": "owned" if stopped else "lost",
                    "stopped": stopped, "covered": self.covered and not self.lost}

        for remove, changed in reversed(self.monitors):
            remove(changed)
        self.monitors = []
        if getattr(self.context, "_scene_listening_lease", None) is not self:
            return receipt(False)
        self.context._scene_listening_lease = None
        try:
            if self.lost or not self.sample():
                return receipt(False)
            self.song.stop_playing()
            if self.song.is_playing is False:
                return receipt(True)
        except (ProtocolFailure, RuntimeError, AttributeError):
            return receipt(False)
        if not confirm_stop:
            return receipt(False)

        # Live can apply stop on a later tick. Freeze coverage before the one stop
        # request; its acknowledgement must not extend or repair the measured interval.
        def begin(success, failure):
            deadline = time.monotonic() + 2

            def verify():
                try:
                    if getattr(self.context, "_scene_listening_lease", None) is not None:
                        success(receipt(False))
                    elif self.song.is_playing is False:
                        success(receipt(True))
                    elif time.monotonic() >= deadline:
                        success(receipt(False))
                    else:
                        self.context.schedule_message(1, verify)
                except (RuntimeError, AttributeError) as error:
                    failure(error)
            self.context.schedule_message(1, verify)
        return DeferredResult(begin)

    def poll(self):
        if getattr(self.context, "_scene_listening_lease", None) is not self:
            return
        if not self.lost:
            try:
                _require(self.sample(), "Scene clips stopped or changed")
            except (ProtocolFailure, RuntimeError, AttributeError):
                self.lost = True
        if time.monotonic() >= self.deadline:
            self.release()
        else:
            self.context.schedule_message(1, self.poll)


def start_scene(context, params, identity_builder):
    def begin(success, failure, progress):
        lease = SceneLease(context, params, identity_builder)
        try:
            _require(getattr(context, "_scene_listening_lease", None) is None and
                     getattr(context, "_session_listening_pass", None) is None, "A Session pass is already active")
            _require(context.project_revision == params["expectedProjectRevision"], "Scene project revision changed")
            inspection = inspect_listening_context(context, {
                "schemaVersion": 1, "listeners": params["listeners"], "range": params["range"],
                "scene": params["scene"]["target"], "maxClips": 64,
            })
            _require(inspection["scene"] == params["scene"] and inspection["transport"]["safeToStart"] and
                     all(item["enabled"] is True for item in inspection["listeners"]),
                     "Scene sources, listeners or recording safety changed before launch")
            scene, observed = lease.sources()
            _require(context.song.is_playing is False and
                     all(track.fired_slot_index == -1 for track in context.song.tracks),
                     "Scene requires stopped transport and no queued launches")
            lease.watch_triggers(observed)
            context._scene_listening_lease = lease
            scene.fire()
            launch_deadline = time.monotonic() + 5

            def verify():
                try:
                    _require(context._scene_listening_lease is lease, "Scene launch was released")
                    if not lease.sample():
                        _require(time.monotonic() < launch_deadline, "Scene launch was not observed")
                        context.schedule_message(1, verify)
                        return
                    context.schedule_message(1, lease.poll)
                except Exception as error:
                    lease.release()
                    failure(error)
                    return
                success({"schemaVersion": 1, "mode": "scene", "scene": observed,
                         "startedAtBeat": lease.origin, "cleanupPolicy": "stop-owned", "ownership": lease.token})

            if progress is not None:
                progress({"phase": "scene_launch_verification"})
            context.schedule_message(1, verify)
        except Exception as error:
            lease.release()
            failure(error)

    return DeferredResult(begin, supports_progress=True)
