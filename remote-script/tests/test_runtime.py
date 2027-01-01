import hashlib
import os
import socket
import sys
import tempfile
import threading
import unittest
import uuid
from pathlib import Path
from unittest import mock

REMOTE_SCRIPT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REMOTE_SCRIPT_ROOT))

from AbletonAgent.capabilities import build_capability_document  # noqa: E402
from AbletonAgent.errors import ProtocolFailure  # noqa: E402
from AbletonAgent.identity import build_live_identity  # noqa: E402
from AbletonAgent.executor import MainThreadExecutor  # noqa: E402
from AbletonAgent.messages import PROTOCOL_VERSION, success  # noqa: E402
from AbletonAgent.protocol import FrameDecoder, encode_frame  # noqa: E402
from AbletonAgent.registry import CommandRegistry  # noqa: E402
from AbletonAgent.server import LOOPBACK_HOST, RemoteScriptServer  # noqa: E402
from AbletonAgent.system_commands import (  # noqa: E402
    _same_cue_point,
    _same_lom_object,
    register_system_commands,
)
from AbletonAgent.token_store import load_or_create_token  # noqa: E402


def request(command, params=None):
    return {
        "protocolVersion": PROTOCOL_VERSION,
        "kind": "request",
        "requestId": str(uuid.uuid4()),
        "command": command,
        "params": params or {},
    }


def drain_scheduled(scheduled, context):
    while scheduled or context.scheduled:
        if scheduled:
            scheduled.pop(0)()
        else:
            context.scheduled.pop(0)[1]()


class FakeTrack(object):
    def delete_device(self, index):
        del self.devices[index]

    def __init__(self, name, midi=True, group=False):
        self.name = name
        self.has_midi_input = midi
        self.is_foldable = group
        self.can_be_armed = not group
        self.color = 10
        self.mute = False
        self.solo = False
        self.arm = True
        self.mixer_device = FakeMixerDevice()
        self.devices = [FakeDevice("Instrument Rack")]
        self.playing_slot_index = -1
        self.clip_slots = [
            FakeClipSlot(self, 0),
            FakeClipSlot(self, 1),
        ]
        self.arrangement_clips = []
        self.fail_arrangement_create_after_mutation = False
        self.fail_arrangement_duplicate_after_mutation = False
        self.fail_arrangement_duplicate_on_call = None
        self.fail_arrangement_delete = False
        self.arrangement_duplicate_calls = 0
        self.arrangement_duplicate_return = "clip"

    def create_midi_clip(self, start_time, length):
        clip = FakeClip(length, start_time=start_time)
        self.arrangement_clips.append(clip)
        if self.fail_arrangement_create_after_mutation:
            raise RuntimeError("simulated arrangement create failure")
        return clip

    def delete_clip(self, clip):
        if self.fail_arrangement_delete:
            raise RuntimeError("simulated arrangement delete failure")
        self.arrangement_clips.remove(clip)

    def duplicate_clip_to_arrangement(self, source, destination_time):
        self.arrangement_duplicate_calls += 1
        clip = FakeClip(
            source.length,
            start_time=destination_time,
            midi=source.is_midi_clip,
            warping=source.warping,
        )
        clip.name = source.name
        clip.notes = list(source.notes)
        clip.muted = source.muted
        clip.looping = source.looping
        self.arrangement_clips.append(clip)
        if self.fail_arrangement_duplicate_after_mutation or (
            self.fail_arrangement_duplicate_on_call
            == self.arrangement_duplicate_calls
        ):
            self.fail_arrangement_duplicate_after_mutation = False
            raise RuntimeError("simulated arrangement duplicate failure")
        if self.arrangement_duplicate_return == "none":
            return None
        if self.arrangement_duplicate_return == "scalar":
            return 1
        return clip


class FakeParameter(object):
    def __init__(
        self,
        value,
        name="Parameter",
        minimum=0.0,
        maximum=1.0,
        quantized=False,
        enabled=True,
        value_items=(),
    ):
        self.name = name
        self.original_name = name
        self.min = minimum
        self.max = maximum
        self.is_quantized = quantized
        self.is_enabled = enabled
        self.is_writable = True
        self._value_items = value_items
        self._value = value
        self.fail_next_set_after_mutation = False

    @property
    def value(self):
        return self._value

    @property
    def value_items(self):
        if not self.is_quantized:
            raise RuntimeError(
                "value_items is unavailable for continuous parameters"
            )
        return self._value_items

    @value.setter
    def value(self, value):
        self._value = value
        if self.fail_next_set_after_mutation:
            self.fail_next_set_after_mutation = False
            raise RuntimeError("simulated parameter setter failure")


class FakeChain(object):
    def delete_device(self, index):
        del self.devices[index]

    def __init__(self, name, devices=None):
        self.fail_next_color_index_set_after_mutation = False
        self.name = name
        self.color_index = 5
        self.devices = list(devices or [])
        self.mute = False
        self.solo = False
        self.mixer_device = FakeMixerDevice(chain=True)

    def __setattr__(self, key, value):
        if (
            key == "color_index"
            and getattr(
                self, "fail_next_color_index_set_after_mutation", False
            )
        ):
            object.__setattr__(self, key, value)
            object.__setattr__(self, "color", (value + 1) * 0x010101)
            object.__setattr__(
                self, "fail_next_color_index_set_after_mutation", False
            )
            raise RuntimeError("simulated chain color index setter failure")
        if key == "color_index":
            object.__setattr__(self, "color", (value + 1) * 0x010101)
        object.__setattr__(self, key, value)


class FakeDrumPad(object):
    def __init__(self, note, name, chains=None):
        self.note = note
        self.name = name
        self.mute = False
        self.solo = False
        self.chains = list(chains or [])


class FakeDevice(object):
    def __init__(self, name):
        self.name = name
        self.class_name = "InstrumentGroupDevice"
        self.class_display_name = "Instrument Rack"
        self.parameters = [
            FakeParameter(
                1.0,
                name="Device On",
                quantized=True,
                value_items=("Off", "On"),
            ),
            FakeParameter(0.25, name="Dry/Wet"),
            FakeParameter(
                1.0,
                name="Mode",
                minimum=0.0,
                maximum=2.0,
                quantized=True,
                value_items=("A", "B", "C"),
            ),
        ]
        self.can_have_chains = name in ("Instrument Rack", "Drum Rack")
        self.can_have_drum_pads = name == "Drum Rack"
        if name == "Drum Rack":
            kick_chain = FakeChain("Kick", [FakeDevice("Simpler")])
            snare_chain = FakeChain("Snare", [FakeDevice("Simpler")])
            self.chains = [kick_chain, snare_chain]
            self.drum_pads = [
                FakeDrumPad(
                    note,
                    "Kick" if note == 36 else "Snare" if note == 38 else "",
                    [kick_chain]
                    if note == 36
                    else [snare_chain]
                    if note == 38
                    else [],
                )
                for note in range(128)
            ]
        elif self.can_have_chains:
            self.chains = [FakeChain("Main", [FakeDevice("Operator")])]
            self.drum_pads = []
        else:
            self.chains = []
            self.drum_pads = []


class FakeMixerDevice(object):
    def __init__(self, chain=False):
        self.volume = FakeParameter(0.8, name="Chain Volume" if chain else "Volume")
        self.panning = FakeParameter(0.0, name="Chain Pan" if chain else "Pan")
        self.sends = (
            [FakeParameter(0.0, name="Send A"), FakeParameter(0.0, name="Send B")]
            if chain
            else []
        )


class FakeClip(object):
    def __init__(self, length, start_time=0.0, midi=True, warping=None):
        self.length = length
        self.is_midi_clip = midi
        self.warping = midi if warping is None else warping
        self.start_time = start_time
        self.end_time = start_time + length
        self.start_marker = 0.0
        self.loop_start = 0.0
        self._end_marker = length
        self._loop_end = length
        self.name = ""
        self.muted = False
        self.looping = True
        self.notes = []
        self.fail_next_add = False
        self.get_notes_calls = 0
        self.fail_get_notes_call = None
        self.is_playing = False
        self.is_triggered = False
        self._slot = None

    @property
    def end_marker(self):
        return self._end_marker

    @end_marker.setter
    def end_marker(self, value):
        self._end_marker = value
        self.length = value - self.start_marker
        self.end_time = self.start_time + self.length

    @property
    def loop_end(self):
        return self._loop_end

    @loop_end.setter
    def loop_end(self, value):
        self._loop_end = value

    def get_all_notes_extended(self):
        self.get_notes_calls += 1
        if self.get_notes_calls == self.fail_get_notes_call:
            raise RuntimeError("simulated note read failure")
        return tuple(self.notes)

    def remove_notes_by_id(self, note_ids):
        self.notes = [
            note for note in self.notes if note.note_id not in note_ids
        ]

    def add_new_notes(self, notes):
        if self.fail_next_add:
            self.fail_next_add = False
            raise RuntimeError("simulated add failure")
        added_ids = []
        for note in notes:
            note.note_id = len(self.notes) + 1
            self.notes.append(note)
            added_ids.append(note.note_id)
        return tuple(added_ids)

    def stop(self):
        self.is_playing = False
        self.is_triggered = False
        if (
            self._slot is not None
            and self._slot.track.playing_slot_index == self._slot.index
        ):
            self._slot.track.playing_slot_index = -1


class FailingMutedClip(FakeClip):
    def __init__(self, length, start_time=0.0):
        self.fail_muted_set = False
        super(FailingMutedClip, self).__init__(length, start_time)

    def __setattr__(self, key, value):
        if key == "muted" and getattr(self, "fail_muted_set", False):
            self.fail_muted_set = False
            raise RuntimeError("simulated muted setter failure")
        super(FailingMutedClip, self).__setattr__(key, value)


class FakeMidiNoteSpecification(object):
    def __init__(
        self,
        pitch,
        start_time,
        duration,
        velocity,
        mute=False,
        probability=1.0,
        velocity_deviation=0.0,
        release_velocity=64.0,
    ):
        self.pitch = pitch
        self.start_time = start_time
        self.duration = duration
        self.velocity = velocity
        self.mute = mute
        self.probability = probability
        self.velocity_deviation = velocity_deviation
        self.release_velocity = release_velocity
        self.note_id = None


class FakeClipSlot(object):
    def __init__(self, track=None, index=0):
        self.track = track
        self.index = index
        self._clip = None
        self.fail_duplicate_after_mutation = False
        self.fail_fire_after_mutation = False
        self.fire_calls = 0

    @property
    def clip(self):
        return self._clip

    @clip.setter
    def clip(self, value):
        self._clip = value
        if value is not None:
            value._slot = self

    @property
    def has_clip(self):
        return self._clip is not None

    def create_clip(self, length):
        self.clip = FakeClip(length)

    def delete_clip(self):
        if (
            self.track is not None
            and self.track.playing_slot_index == self.index
        ):
            self.track.playing_slot_index = -1
        self.clip = None

    def fire(self):
        if not self.has_clip:
            raise RuntimeError("cannot fire an empty clip slot")
        self.fire_calls += 1
        for slot in self.track.clip_slots:
            if slot.has_clip:
                slot.clip.is_playing = False
                slot.clip.is_triggered = False
        self.clip.is_playing = True
        self.track.playing_slot_index = self.index
        if self.fail_fire_after_mutation:
            self.fail_fire_after_mutation = False
            raise RuntimeError("simulated Session launch failure")

    def stop(self):
        if self.has_clip:
            self.clip.is_playing = False
            self.clip.is_triggered = False
        if (
            self.track is not None
            and self.track.playing_slot_index == self.index
        ):
            self.track.playing_slot_index = -1

    def duplicate_clip_to(self, destination):
        source = self.clip
        duplicated = FakeClip(source.length, midi=source.is_midi_clip)
        duplicated.name = source.name
        duplicated.notes = list(source.notes)
        duplicated.muted = source.muted
        duplicated.looping = source.looping
        destination.clip = duplicated
        if self.fail_duplicate_after_mutation:
            raise RuntimeError("simulated Session duplicate failure")


class FakeUnsupportedClip(object):
    def __init__(self, length):
        self.length = length
        self.name = ""


class FakeUnsupportedClipSlot(FakeClipSlot):
    def create_clip(self, length):
        self.clip = FakeUnsupportedClip(length)


class FakeCreateThenFailClipSlot(FakeClipSlot):
    def create_clip(self, length):
        self.clip = FakeClip(length)
        raise RuntimeError("simulated create failure")


class FakeCuePoint(object):
    def __init__(self, time, name):
        self.time = time
        self.name = name


class ReadOnlyNameCuePoint(object):
    def __init__(self, time, name):
        self.time = time
        self._name = name

    @property
    def name(self):
        return self._name


class FakeSongView(object):
    def __init__(self):
        self.selected_track = None


class FakeSong(object):
    def __init__(self):
        self.tempo = 124.0
        self.signature_numerator = 4
        self.signature_denominator = 4
        self.is_playing = True
        self.current_song_time = 4.0
        self.file_path = "/tmp/example.als"
        self.name = "Example"
        self._loop = False
        self._loop_start = 0.0
        self._loop_length = 16.0
        self.fail_loop_length_set_after_mutation = False
        self.fail_cue_create_after_mutation = False
        self.cue_create_return = "cue"
        self.read_only_cue_names = False
        self.cue_points = [
            FakeCuePoint(0.0, "Intro"),
            FakeCuePoint(16.0, "Verse"),
        ]
        self.tracks = [FakeTrack("Drums"), FakeTrack("Bass")]
        self.view = FakeSongView()
        self.view.selected_track = self.tracks[0]
        self.find_device_position_offset = 0
        self.fail_move_verification = False

    @property
    def loop(self):
        return self._loop

    @loop.setter
    def loop(self, value):
        self._loop = value

    @property
    def loop_start(self):
        return self._loop_start

    @loop_start.setter
    def loop_start(self, value):
        self._loop_start = value

    @property
    def loop_length(self):
        return self._loop_length

    @loop_length.setter
    def loop_length(self, value):
        self._loop_length = value
        if self.fail_loop_length_set_after_mutation:
            self.fail_loop_length_set_after_mutation = False
            raise RuntimeError("simulated loop length failure")

    def start_playing(self):
        self.is_playing = True

    def stop_playing(self):
        self.is_playing = False

    def create_midi_track(self, index):
        self.tracks.insert(index, FakeTrack("MIDI", midi=True))

    def create_audio_track(self, index):
        self.tracks.insert(index, FakeTrack("Audio", midi=False))

    def delete_track(self, index):
        del self.tracks[index]

    def _device_parents(self):
        tracks = self.tracks + list(getattr(self, "return_tracks", ()))
        if hasattr(self, "master_track"):
            tracks.append(self.master_track)
        parents = list(tracks)
        for track in tracks:
            for device in track.devices:
                parents.extend(getattr(device, "chains", ()))
                for pad in getattr(device, "drum_pads", ()):
                    parents.extend(getattr(pad, "chains", ()))
        return parents

    def find_device_position(self, device, target, target_position):
        if target not in self._device_parents():
            raise RuntimeError("unsupported target")
        if not any(
            device in getattr(parent, "devices", ())
            for parent in self._device_parents()
        ):
            raise RuntimeError("unknown device")
        maximum = len(target.devices)
        return max(
            0,
            min(maximum, target_position + self.find_device_position_offset),
        )

    def move_device(self, device, target, target_position):
        source = next(
            parent
            for parent in self._device_parents()
            if device in getattr(parent, "devices", ())
        )
        source_index = source.devices.index(device)
        source.devices.remove(device)
        final_index = (
            target_position - 1
            if source is target and source_index < target_position
            else target_position
        )
        if self.fail_move_verification:
            self.fail_move_verification = False
            final_index = max(0, final_index - 1)
        target.devices.insert(final_index, device)
        return final_index

    def set_or_delete_cue(self):
        existing = next(
            (
                cue_point
                for cue_point in self.cue_points
                if abs(cue_point.time - self.current_song_time) < 0.000001
            ),
            None,
        )
        if existing is not None:
            self.cue_points.remove(existing)
            return None
        cue_class = (
            ReadOnlyNameCuePoint
            if self.read_only_cue_names
            else FakeCuePoint
        )
        cue_point = cue_class(
            self.current_song_time, str(len(self.cue_points) + 1)
        )
        self.cue_points.append(cue_point)
        if self.fail_cue_create_after_mutation:
            self.fail_cue_create_after_mutation = False
            raise RuntimeError("simulated cue-point create failure")
        if self.cue_create_return == "none":
            return None
        if self.cue_create_return == "scalar":
            return 1
        return cue_point


class FakeBrowserItem(object):
    def __init__(
        self,
        name,
        uri,
        children=None,
        loadable=False,
        folder=None,
        device=False,
        source="",
    ):
        self.name = name
        self.uri = uri
        self.children = list(children or [])
        self.is_folder = bool(self.children) if folder is None else folder
        self.is_loadable = loadable
        self.is_device = device
        self.source = source

    def iter_children(self):
        return iter(self.children)


class FakeBrowser(object):
    def __init__(self, song=None):
        self.song = song
        self.hotswap_target = None
        self.fail_after_load = False
        operator = FakeBrowserItem(
            "Operator",
            "ableton://instruments/operator",
            loadable=True,
            device=True,
            source="instrument",
        )
        analog = FakeBrowserItem(
            "Analog",
            "ableton://instruments/analog",
            loadable=True,
            device=True,
            source="instrument",
        )
        instruments_folder = FakeBrowserItem(
            "Synths",
            "ableton://instruments/synths",
            [operator, analog],
            folder=True,
        )
        self.instruments = FakeBrowserItem(
            "Instruments",
            "ableton://instruments",
            [instruments_folder],
            folder=True,
        )
        self.audio_effects = FakeBrowserItem(
            "Audio Effects",
            "ableton://audio-effects",
            [
                FakeBrowserItem(
                    "Echo",
                    "ableton://audio-effects/echo",
                    loadable=True,
                    device=True,
                    source="audio_effect",
                )
            ],
            folder=True,
        )
        self.midi_effects = FakeBrowserItem(
            "MIDI Effects",
            "ableton://midi-effects",
            [
                FakeBrowserItem(
                    "Arpeggiator",
                    "ableton://midi-effects/arpeggiator",
                    loadable=True,
                    device=True,
                    source="midi_effect",
                )
            ],
            folder=True,
        )
        # Live 11 virtual containers (Drums, Packs, User Library) can
        # report is_folder=False while still exposing children that mix
        # loadable devices/presets with unsupported content (samples).
        drum_rack_preset = FakeBrowserItem(
            "808 Core Kit.adg",
            "ableton://drums/808-core-kit",
            loadable=True,
            device=False,
            source="drums",
        )
        drum_one_shot_sample = FakeBrowserItem(
            "808 Kick.wav",
            "ableton://drums/808-kick",
            loadable=True,
            device=False,
            source="drums",
        )
        self.drums = FakeBrowserItem(
            "Drums",
            "ableton://drums",
            [drum_rack_preset, drum_one_shot_sample],
            folder=False,
        )
        pack_device_preset = FakeBrowserItem(
            "Warm Pad.adg",
            "ableton://packs/warm-pad",
            loadable=True,
            device=True,
            source="packs",
        )
        self.packs = FakeBrowserItem(
            "Packs",
            "ableton://packs",
            [pack_device_preset],
            folder=True,
        )
        user_device_preset = FakeBrowserItem(
            "My Bass.adv",
            "file:///Users/test/Music/Ableton/User Library/My Bass.adv",
            loadable=True,
            device=True,
            source="user_library",
        )
        user_recorded_sample = FakeBrowserItem(
            "Recorded Loop.wav",
            "ableton://user-library/recorded-loop",
            loadable=True,
            device=False,
            source="user_library",
        )
        self.user_library = FakeBrowserItem(
            "User Library",
            "ableton://user_library",
            [user_device_preset, user_recorded_sample],
            folder=True,
        )
        for root, name in (
            ("sounds", "Sounds"),
            ("max_for_live", "Max for Live"),
            ("plugins", "Plug-ins"),
            ("clips", "Clips"),
            ("samples", "Samples"),
            ("current_project", "Current Project"),
        ):
            setattr(
                self,
                root,
                FakeBrowserItem(
                    name, "ableton://{0}".format(root), folder=True
                ),
            )

    def load_item(self, item):
        if self.song is None or self.song.view.selected_track is None:
            raise RuntimeError("no selected track")
        self.song.view.selected_track.devices.append(FakeDevice(item.name))
        if self.fail_after_load:
            self.fail_after_load = False
            raise RuntimeError("simulated browser load failure")


class FakeApplication(object):
    def __init__(self, song=None):
        self.browser = FakeBrowser(song)

    def get_version_string(self):
        return "11.3-test"


class FakeContext(object):
    def __init__(self):
        self.song = FakeSong()
        self.application = FakeApplication(self.song)
        self.scheduled = []
        self.midi_note_factory = FakeMidiNoteSpecification

    def schedule_message(self, delay, callback):
        self.scheduled.append((delay, callback))


class ExecutorTests(unittest.TestCase):
    def test_executes_registered_commands_only_when_scheduled(self):
        scheduled = []
        responses = []
        registry = CommandRegistry()
        register_system_commands(registry)
        context = FakeContext()
        context.song.tracks[1].has_midi_input = False
        context.song.tracks[1].clip_slots[0].clip = FakeClip(
            2.0, midi=False
        )
        executor = MainThreadExecutor(
            lambda delay, callback: scheduled.append((delay, callback)),
            registry,
            context,
        )

        executor.submit(request("session.inspect"), responses.append)

        self.assertEqual(responses, [])
        self.assertEqual(len(scheduled), 1)
        scheduled[0][1]()
        self.assertTrue(responses[0]["ok"])
        self.assertEqual(responses[0]["result"]["trackCount"], 2)
        self.assertEqual(responses[0]["result"]["tracks"][0]["name"], "Drums")
        self.assertEqual(responses[0]["result"]["tracks"][0]["kind"], "midi")
        self.assertEqual(
            responses[0]["result"]["tracks"][0]["devices"][0]["name"],
            "Instrument Rack",
        )
        self.assertEqual(
            responses[0]["result"]["tracks"][0]["devices"][0][
                "parameterCount"
            ],
            3,
        )
        self.assertTrue(
            responses[0]["result"]["tracks"][0]["devices"][0]["enabled"]
        )
        self.assertFalse(
            responses[0]["result"]["tracks"][0]["devicesTruncated"]
        )
        self.assertEqual(responses[0]["result"]["clips"][0]["kind"], "audio")
        snapshot = responses[0]["result"]
        self.assertFalse(snapshot["clipsTruncated"])
        self.assertEqual(snapshot["tracks"][1]["emptySceneIndices"], [1])
        self.assertEqual(snapshot["clips"][0]["loopStart"], 0.0)
        self.assertEqual(snapshot["clips"][0]["loopEnd"], 2.0)
        self.assertEqual(snapshot["clips"][0]["positionUnit"], "seconds")
        self.assertIsNone(
            responses[0]["result"]["clips"][0]["noteCount"]
        )

    def test_session_inspection_ignores_live_eleven_group_arm_error(self):
        class LiveElevenGroupTrack(FakeTrack):
            @property
            def arm(self):
                raise RuntimeError(
                    "Master and Return Tracks have no 'Arm' state!"
                )

            @arm.setter
            def arm(self, _value):
                pass

            @property
            def arrangement_clips(self):
                raise RuntimeError(
                    "Master, Group and Return Tracks have no arrangement clips"
                )

            @arrangement_clips.setter
            def arrangement_clips(self, _value):
                pass

        responses = []
        registry = CommandRegistry()
        register_system_commands(registry)
        context = FakeContext()
        context.song.tracks = [
            LiveElevenGroupTrack("Group", midi=False, group=True),
            FakeTrack("MIDI"),
        ]
        context.song.tracks[1].clip_slots[0].clip = FakeClip(1.0)
        scheduled = []
        executor = MainThreadExecutor(
            lambda delay, callback: scheduled.append((delay, callback)),
            registry,
            context,
        )

        executor.submit(request("session.inspect"), responses.append)
        scheduled[0][1]()

        self.assertTrue(responses[0]["ok"])
        self.assertFalse(
            responses[0]["result"]["tracks"][0]["isArmed"]
        )

    def test_session_inspection_bounds_top_level_devices(self):
        scheduled = []
        responses = []
        registry = CommandRegistry()
        register_system_commands(registry)
        context = FakeContext()
        context.song.tracks[0].devices = [
            FakeDevice("Device {0}".format(index))
            for index in range(33)
        ]
        executor = MainThreadExecutor(
            lambda delay, callback: scheduled.append((delay, callback)),
            registry,
            context,
        )

        executor.submit(request("session.inspect"), responses.append)
        scheduled[0][1]()

        track = responses[0]["result"]["tracks"][0]
        self.assertEqual(len(track["devices"]), 32)
        self.assertTrue(track["devicesTruncated"])

    def test_rejects_unknown_commands(self):
        responses = []
        executor = MainThreadExecutor(
            lambda _delay, _callback: None,
            CommandRegistry(),
            FakeContext(),
        )

        executor.submit(request("missing.command"), responses.append)

        self.assertEqual(responses[0]["error"]["code"], "unknown_command")

    def test_reports_queue_saturation(self):
        responses = []
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, _callback: None,
            registry,
            FakeContext(),
            max_queue=1,
        )

        executor.submit(request("system.ping"), responses.append)
        executor.submit(request("system.ping"), responses.append)

        self.assertEqual(responses[0]["error"]["code"], "queue_full")

    def test_executor_yields_after_bounded_command_batch(self):
        scheduled = []
        responses = []
        logs = []
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda delay, callback: scheduled.append((delay, callback)),
            registry,
            FakeContext(),
            max_commands_per_drain=2,
            logger=logs.append,
        )

        for _index in range(5):
            executor.submit(request("system.ping"), responses.append)

        self.assertEqual(len(scheduled), 1)
        scheduled.pop(0)[1]()
        self.assertEqual(len(responses), 2)
        self.assertEqual(len(scheduled), 1)
        scheduled.pop(0)[1]()
        self.assertEqual(len(responses), 4)
        self.assertEqual(len(scheduled), 1)
        scheduled.pop(0)[1]()
        self.assertEqual(len(responses), 5)
        self.assertEqual(len(scheduled), 0)
        self.assertEqual(
            len([message for message in logs if " queued " in message]),
            5,
        )
        self.assertTrue(
            any("drain completed processed=2" in message for message in logs)
        )
        self.assertTrue(
            any("durationMs=" in message for message in logs)
        )

    def test_close_rejects_queued_work(self):
        responses = []
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, _callback: None,
            registry,
            FakeContext(),
        )
        executor.submit(request("system.ping"), responses.append)

        executor.close()

        self.assertEqual(responses[0]["error"]["code"], "internal_error")
        self.assertTrue(responses[0]["error"]["retryable"])

    def test_tempo_mutation_is_validated_and_verified(self):
        scheduled = []
        responses = []
        context = FakeContext()
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request("transport.set_tempo", {"tempo": 130.5}),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(context.song.tempo, 130.5)
        self.assertEqual(
            responses[0]["result"],
            {
                "beforeTempo": 124.0,
                "afterTempo": 130.5,
                "verified": True,
            },
        )

    def test_tempo_mutation_rejects_out_of_range_values(self):
        scheduled = []
        responses = []
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            FakeContext(),
        )

        executor.submit(
            request("transport.set_tempo", {"tempo": 2}),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "invalid_params")

    def test_transport_play_state_is_changed_and_verified(self):
        scheduled = []
        responses = []
        context = FakeContext()
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request("transport.set_playing", {"isPlaying": False}),
            responses.append,
        )
        scheduled.pop()()
        delay, verify = context.scheduled.pop()
        self.assertEqual(delay, 1)
        self.assertEqual(responses, [])
        verify()

        self.assertFalse(context.song.is_playing)
        self.assertEqual(
            responses[0]["result"],
            {
                "beforeIsPlaying": True,
                "afterIsPlaying": False,
                "verified": True,
            },
        )

    def test_arrangement_transport_inspection_is_bounded_and_stable(self):
        scheduled = []
        responses = []
        context = FakeContext()
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "transport.inspect_arrangement",
                {"offset": 1, "limit": 1},
            ),
            responses.append,
        )
        scheduled.pop()()
        first_reference = responses[0]["result"]["cuePoints"][0][
            "reference"
        ]
        executor.submit(
            request(
                "transport.inspect_arrangement",
                {"offset": 1, "limit": 1},
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(
            responses[0]["result"]["loop"],
            {"enabled": False, "start": 0.0, "length": 16.0},
        )
        self.assertEqual(responses[0]["result"]["totalCuePoints"], 2)
        self.assertEqual(len(responses[0]["result"]["cuePoints"]), 1)
        self.assertEqual(
            responses[1]["result"]["cuePoints"][0]["reference"],
            first_reference,
        )

    def test_arrangement_loop_update_verifies_and_rolls_back_partial_failure(self):
        scheduled = []
        responses = []
        context = FakeContext()
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "transport.set_arrangement_loop",
                {"enabled": True, "start": 8.0, "length": 24.0},
            ),
            responses.append,
        )
        scheduled.pop()()
        self.assertEqual(
            responses[0]["result"]["after"],
            {"enabled": True, "start": 8.0, "length": 24.0},
        )

        context.song.fail_loop_length_set_after_mutation = True
        executor.submit(
            request(
                "transport.set_arrangement_loop",
                {"enabled": False, "start": 12.0, "length": 8.0},
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[1]["error"]["code"], "lom_error")
        self.assertEqual(
            {
                "enabled": context.song.loop,
                "start": context.song.loop_start,
                "length": context.song.loop_length,
            },
            {"enabled": True, "start": 8.0, "length": 24.0},
        )

    def test_arrangement_loop_rejects_non_finite_and_out_of_bounds_values(self):
        scheduled = []
        responses = []
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            FakeContext(),
        )

        executor.submit(
            request(
                "transport.set_arrangement_loop",
                {"start": float("nan")},
            ),
            responses.append,
        )
        scheduled.pop()()
        executor.submit(
            request(
                "transport.set_arrangement_loop",
                {"start": 1576800, "length": 1},
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "invalid_params")
        self.assertEqual(responses[1]["error"]["code"], "invalid_params")

    def test_cue_point_creation_and_identity_bound_deletion(self):
        scheduled = []
        responses = []
        context = FakeContext()
        context.song.is_playing = False
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "transport.create_cue_point",
                {"time": 32.0, "name": "Chorus"},
            ),
            responses.append,
        )
        drain_scheduled(scheduled, context)
        created = responses[0]["result"]["cuePoint"]
        executor.submit(
            request(
                "transport.delete_cue_point",
                {
                    "expectedReference": created["reference"],
                    "expectedName": "Wrong",
                    "expectedTime": 32.0,
                },
            ),
            responses.append,
        )
        drain_scheduled(scheduled, context)
        executor.submit(
            request(
                "transport.delete_cue_point",
                {
                    "expectedReference": created["reference"],
                    "expectedName": "Chorus",
                    "expectedTime": 32.0,
                },
            ),
            responses.append,
        )
        drain_scheduled(scheduled, context)

        self.assertEqual(responses[0]["result"]["beforeCuePointCount"], 2)
        self.assertEqual(responses[1]["error"]["code"], "stale_reference")
        self.assertEqual(responses[2]["result"]["afterCuePointCount"], 2)
        self.assertFalse(
            any(cue.name == "Chorus" for cue in context.song.cue_points)
        )
        self.assertEqual(context.song.current_song_time, 4.0)

    def test_cue_point_creation_rolls_back_after_lom_failure(self):
        scheduled = []
        responses = []
        context = FakeContext()
        context.song.is_playing = False
        context.song.fail_cue_create_after_mutation = True
        before = list(context.song.cue_points)
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "transport.create_cue_point",
                {"time": 32.0, "name": "Chorus"},
            ),
            responses.append,
        )
        drain_scheduled(scheduled, context)

        self.assertEqual(responses[0]["error"]["code"], "lom_error")
        self.assertEqual(len(context.song.cue_points), len(before))
        self.assertEqual(context.song.current_song_time, 4.0)
        self.assertTrue(
            all(
                any(current is previous for current in context.song.cue_points)
                for previous in before
            )
        )
        self.assertTrue(responses[0]["error"]["retryable"])
        self.assertEqual(
            responses[0]["error"]["details"]["outcome"], "rolled_back"
        )

    def test_cue_point_creation_ignores_undocumented_return_value(self):
        for return_mode in ("none", "scalar"):
            scheduled = []
            responses = []
            context = FakeContext()
            context.song.is_playing = False
            context.song.cue_create_return = return_mode
            registry = CommandRegistry()
            register_system_commands(registry)
            executor = MainThreadExecutor(
                lambda _delay, callback: scheduled.append(callback),
                registry,
                context,
            )

            executor.submit(
                request(
                    "transport.create_cue_point",
                    {"time": 32.0, "name": "Chorus"},
                ),
                responses.append,
            )
            drain_scheduled(scheduled, context)

            self.assertEqual(
                responses[0]["result"]["cuePoint"]["name"], "Chorus"
            )
            self.assertEqual(context.song.current_song_time, 4.0)

    def test_cue_point_creation_keeps_live_name_when_read_only(self):
        scheduled = []
        responses = []
        context = FakeContext()
        context.song.is_playing = False
        context.song.read_only_cue_names = True
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "transport.create_cue_point",
                {"time": 32.0, "name": "Chorus"},
            ),
            responses.append,
        )
        drain_scheduled(scheduled, context)

        result = responses[0]["result"]
        self.assertTrue(result["verified"])
        self.assertEqual(result["cuePoint"]["name"], "3")
        self.assertEqual(result["cuePoint"]["time"], 32.0)
        self.assertEqual(
            [(cue.time, cue.name) for cue in context.song.cue_points],
            [(0.0, "Intro"), (16.0, "Verse"), (32.0, "3")],
        )
        self.assertEqual(context.song.current_song_time, 4.0)

    def test_cue_point_mutation_requires_stopped_transport(self):
        scheduled = []
        responses = []
        context = FakeContext()
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "transport.create_cue_point",
                {"time": 32.0, "name": "Chorus"},
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "conflict")
        self.assertEqual(context.song.current_song_time, 4.0)

    def test_track_create_and_delete_are_verified(self):
        scheduled = []
        responses = []
        context = FakeContext()
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request("tracks.create", {"kind": "audio", "name": "Vocals"}),
            responses.append,
        )
        scheduled.pop()()
        created_reference = responses[0]["result"]["track"]["reference"]
        executor.submit(
            request(
                "tracks.delete",
                {
                    "index": 2,
                    "expectedReference": created_reference,
                    "expectedName": "Vocals",
                    "expectedKind": "audio",
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["result"]["track"]["name"], "Vocals")
        self.assertEqual(responses[0]["result"]["track"]["kind"], "audio")
        self.assertTrue(responses[0]["result"]["verified"])
        self.assertEqual(responses[1]["result"]["track"]["name"], "Vocals")
        self.assertTrue(responses[1]["result"]["verified"])
        self.assertEqual(len(context.song.tracks), 2)

    def test_create_track_verifies_identity_via_equivalent_proxy_wrapper(self):
        # Live may hand back a fresh LOM proxy wrapper for the same
        # underlying track on subsequent reads. Postcondition verification
        # must recognize these as the same track via equality, not `is`.
        class EquivalentTrackProxy(object):
            def __init__(self, target):
                object.__setattr__(self, "_target", target)

            def __getattr__(self, name):
                return getattr(object.__getattribute__(self, "_target"), name)

            def __setattr__(self, name, value):
                setattr(object.__getattribute__(self, "_target"), name, value)

            def __eq__(self, other):
                target = object.__getattribute__(self, "_target")
                other_target = getattr(other, "_target", other)
                return target is other_target

            def __ne__(self, other):
                return not self.__eq__(other)

        class WrappingTrackList(list):
            def __getitem__(self, index):
                return EquivalentTrackProxy(list.__getitem__(self, index))

        scheduled = []
        responses = []
        context = FakeContext()
        context.song.tracks = WrappingTrackList(context.song.tracks)
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request("tracks.create", {"kind": "audio", "name": "Vocals"}),
            responses.append,
        )
        scheduled.pop()()

        self.assertTrue(responses[0]["ok"])
        self.assertTrue(responses[0]["result"]["verified"])
        self.assertEqual(responses[0]["result"]["track"]["name"], "Vocals")
        self.assertEqual(responses[0]["result"]["afterTrackCount"], 3)

    def test_create_track_reports_not_applied_when_nothing_is_added(self):
        scheduled = []
        responses = []
        context = FakeContext()
        # Simulate a mutation call that silently does nothing.
        context.song.create_audio_track = lambda _index: None
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request("tracks.create", {"kind": "audio", "name": "Silent"}),
            responses.append,
        )
        scheduled.pop()()

        self.assertFalse(responses[0]["ok"])
        self.assertEqual(responses[0]["error"]["code"], "conflict")
        self.assertFalse(responses[0]["error"]["retryable"])
        self.assertEqual(
            responses[0]["error"]["details"]["outcome"], "not_applied"
        )
        self.assertEqual(
            responses[0]["error"]["details"]["beforeTrackCount"],
            responses[0]["error"]["details"]["afterTrackCount"],
        )

    def test_create_track_reports_applied_indeterminate_on_kind_mismatch(
        self,
    ):
        scheduled = []
        responses = []
        context = FakeContext()

        # Simulate Live inserting a track whose kind does not match what
        # was requested; a track was added (count delta correct) but the
        # postcondition cannot be fully verified.
        def mismatched_create_midi_track(index):
            context.song.tracks.insert(index, FakeTrack("MIDI", midi=False))

        context.song.create_midi_track = mismatched_create_midi_track
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request("tracks.create", {"kind": "midi", "name": "Lead"}),
            responses.append,
        )
        scheduled.pop()()

        self.assertFalse(responses[0]["ok"])
        self.assertEqual(responses[0]["error"]["code"], "conflict")
        self.assertFalse(responses[0]["error"]["retryable"])
        self.assertEqual(
            responses[0]["error"]["details"]["outcome"],
            "applied_indeterminate",
        )
        self.assertEqual(
            responses[0]["error"]["details"]["afterTrackCount"], 3
        )
        self.assertEqual(len(context.song.tracks), 3)

    def test_track_delete_guards_last_track(self):
        scheduled = []
        responses = []
        context = FakeContext()
        context.song.tracks = [FakeTrack("Only")]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "tracks.delete",
                {
                    "index": 0,
                    "expectedReference": "00000000-0000-4000-8000-000000000001",
                    "expectedName": "Only",
                    "expectedKind": "midi",
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "conflict")

    def test_track_delete_rejects_stale_identity_and_group_tracks(self):
        scheduled = []
        responses = []
        context = FakeContext()
        context.song.tracks[0] = FakeTrack("Group", group=True)
        context._track_references = [
            (
                context.song.tracks[0],
                "00000000-0000-4000-8000-000000000001",
            ),
            (
                context.song.tracks[1],
                "00000000-0000-4000-8000-000000000002",
            ),
        ]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "tracks.delete",
                {
                    "index": 1,
                    "expectedReference": "00000000-0000-4000-8000-000000000099",
                    "expectedName": "Moved Track",
                    "expectedKind": "midi",
                },
            ),
            responses.append,
        )
        scheduled.pop()()
        executor.submit(
            request(
                "tracks.delete",
                {
                    "index": 0,
                    "expectedReference": "00000000-0000-4000-8000-000000000001",
                    "expectedName": "Group",
                    "expectedKind": "midi",
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "stale_reference")
        self.assertEqual(responses[1]["error"]["code"], "conflict")
        self.assertEqual(len(context.song.tracks), 2)

    def test_track_rename_and_mixer_updates_are_verified(self):
        scheduled = []
        responses = []
        context = FakeContext()
        reference = "00000000-0000-4000-8000-000000000002"
        context._track_references = [(context.song.tracks[1], reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "tracks.set_mixer",
                {
                    "index": 1,
                    "expectedReference": reference,
                    "expectedName": "Bass",
                    "isMuted": True,
                    "volume": 0.6,
                    "pan": 0.25,
                },
            ),
            responses.append,
        )
        scheduled.pop()()
        executor.submit(
            request(
                "tracks.rename",
                {
                    "index": 1,
                    "expectedReference": reference,
                    "expectedName": "Bass",
                    "name": "Sub Bass",
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertTrue(responses[0]["result"]["after"]["isMuted"])
        self.assertEqual(responses[0]["result"]["after"]["volume"], 0.6)
        self.assertEqual(responses[0]["result"]["after"]["pan"], 0.25)
        self.assertEqual(responses[1]["result"]["beforeName"], "Bass")
        self.assertEqual(responses[1]["result"]["afterName"], "Sub Bass")
        self.assertEqual(context.song.tracks[1].name, "Sub Bass")

    def test_track_mixer_rejects_unarmable_track_before_other_changes(self):
        scheduled = []
        responses = []
        context = FakeContext()
        context.song.tracks[0] = FakeTrack("Group", group=True)
        reference = "00000000-0000-4000-8000-000000000001"
        context._track_references = [(context.song.tracks[0], reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "tracks.set_mixer",
                {
                    "index": 0,
                    "expectedReference": reference,
                    "expectedName": "Group",
                    "isMuted": True,
                    "isArmed": True,
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(
            responses[0]["error"]["code"], "unsupported_capability"
        )
        self.assertFalse(context.song.tracks[0].mute)

    def test_midi_clip_creation_and_note_replacement_are_verified(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track_reference = "00000000-0000-4000-8000-000000000001"
        context._track_references = [
            (context.song.tracks[0], track_reference)
        ]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "clips.create_midi",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "length": 4.0,
                    "name": "Beat",
                },
            ),
            responses.append,
        )
        scheduled.pop()()
        clip_reference = responses[0]["result"]["clip"]["reference"]
        outside_note = FakeMidiNoteSpecification(48, 8.0, 0.5, 90)
        outside_note.note_id = 1
        context.song.tracks[0].clip_slots[0].clip.notes = [outside_note]
        executor.submit(
            request(
                "clips.replace_notes",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "expectedClipReference": clip_reference,
                    "allowPerNoteExpressionLoss": True,
                    "notes": [
                        {
                            "pitch": 36,
                            "startTime": 0.0,
                            "duration": 0.25,
                            "velocity": 110,
                        },
                        {
                            "pitch": 36,
                            "startTime": 1.0,
                            "duration": 0.25,
                            "velocity": 110,
                        },
                        {
                            "pitch": 36,
                            "startTime": 2.0,
                            "duration": 0.25,
                            "velocity": 110,
                        },
                        {
                            "pitch": 36,
                            "startTime": 3.0,
                            "duration": 0.25,
                            "velocity": 110,
                        },
                    ],
                },
            ),
            responses.append,
        )
        scheduled.pop()()
        executor.submit(
            request(
                "clips.inspect_notes",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "expectedClipReference": clip_reference,
                    "offset": 0,
                    "limit": 16,
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["result"]["clip"]["name"], "Beat")
        self.assertEqual(responses[0]["result"]["clip"]["noteCount"], 0)
        self.assertEqual(responses[1]["result"]["beforeNoteCount"], 1)
        self.assertEqual(responses[1]["result"]["afterNoteCount"], 4)
        self.assertTrue(responses[1]["result"]["verified"])
        self.assertEqual(responses[2]["result"]["totalNotes"], 4)
        self.assertEqual(
            [note["startTime"] for note in responses[2]["result"]["notes"]],
            [0.0, 1.0, 2.0, 3.0],
        )
        self.assertTrue(
            all(
                note["pitch"] == 36
                for note in responses[2]["result"]["notes"]
            )
        )

    def test_midi_clip_creation_refuses_occupied_slot(self):
        scheduled = []
        responses = []
        context = FakeContext()
        context.song.tracks[0].clip_slots[0].create_clip(4.0)
        track_reference = "00000000-0000-4000-8000-000000000001"
        context._track_references = [
            (context.song.tracks[0], track_reference)
        ]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "clips.create_midi",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "length": 4.0,
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "conflict")

    def test_devices_are_bounded_identity_bound_and_mutated_safely(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track_reference = "00000000-0000-4000-8000-000000000001"
        context._track_references = [
            (context.song.tracks[0], track_reference)
        ]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )
        track_target = {
            "index": 0,
            "expectedReference": track_reference,
            "expectedName": "Drums",
        }

        executor.submit(
            request(
                "devices.inspect",
                dict(track_target, offset=0, limit=1),
            ),
            responses.append,
        )
        scheduled.pop()()
        device = responses[-1]["result"]["devices"][0]
        self.assertEqual(responses[-1]["result"]["total"], 1)
        self.assertEqual(device["parameterCount"], 3)
        self.assertTrue(device["enabled"])

        device_target = dict(
            track_target,
            deviceIndex=0,
            expectedDeviceReference=device["reference"],
            expectedDeviceName=device["name"],
        )
        context.song.tracks[0].devices[0].parameters[2].str_for_value = (
            lambda value: ("Low", "Mid", "High")[int(value)]
        )
        executor.submit(
            request(
                "devices.inspect_parameters",
                dict(device_target, offset=1, limit=2),
            ),
            responses.append,
        )
        scheduled.pop()()
        parameter_page = responses[-1]["result"]
        self.assertEqual(parameter_page["total"], 3)
        self.assertEqual(len(parameter_page["parameters"]), 2)
        dry_wet = parameter_page["parameters"][0]
        mode = parameter_page["parameters"][1]
        self.assertNotIn("displayValue", dry_wet)
        self.assertEqual(mode["displayValue"], ("Low", "Mid", "High")[int(mode["value"])])

        executor.submit(
            request(
                "devices.set_parameter",
                dict(
                    device_target,
                    parameterIndex=2,
                    expectedParameterReference=mode["reference"],
                    expectedParameterName="Mode",
                    normalizedValue=0.6,
                ),
            ),
            responses.append,
        )
        scheduled.pop()()
        self.assertEqual(responses[-1]["result"]["after"]["value"], 1.0)
        self.assertEqual(responses[-1]["result"]["after"]["displayValue"], "Mid")
        self.assertEqual(
            responses[-1]["result"]["after"]["normalizedValue"], 0.5
        )

        executor.submit(
            request(
                "devices.set_enabled",
                dict(device_target, enabled=False),
            ),
            responses.append,
        )
        scheduled.pop()()
        self.assertFalse(responses[-1]["result"]["afterEnabled"])

        context.song.tracks[0].devices[0].parameters[1].is_enabled = False
        executor.submit(
            request(
                "devices.set_parameter",
                dict(
                    device_target,
                    parameterIndex=1,
                    expectedParameterReference=dry_wet["reference"],
                    expectedParameterName="Dry/Wet",
                    normalizedValue=0.75,
                ),
            ),
            responses.append,
        )
        scheduled.pop()()
        self.assertEqual(responses[-1]["error"]["code"], "conflict")

        context.song.tracks[0].devices[0].parameters[1].is_enabled = True
        context.song.tracks[0].devices[0].parameters[1].is_writable = False
        executor.submit(
            request(
                "devices.set_parameter",
                dict(
                    device_target,
                    parameterIndex=1,
                    expectedParameterReference=dry_wet["reference"],
                    expectedParameterName="Dry/Wet",
                    normalizedValue=0.75,
                ),
            ),
            responses.append,
        )
        scheduled.pop()()
        self.assertEqual(responses[-1]["error"]["code"], "conflict")

        executor.submit(
            request(
                "devices.set_parameter",
                dict(
                    device_target,
                    parameterIndex=1,
                    expectedParameterReference=dry_wet["reference"],
                    expectedParameterName="Changed",
                    normalizedValue=0.75,
                ),
            ),
            responses.append,
        )
        scheduled.pop()()
        self.assertEqual(responses[-1]["error"]["code"], "stale_reference")

        removed = context.song.tracks[0].devices[0]
        context.song.tracks[0].devices.append(FakeDevice("Second"))
        context.song.tracks[0].devices.pop(0)
        executor.submit(
            request(
                "devices.inspect",
                dict(track_target, offset=0, limit=1),
            ),
            responses.append,
        )
        scheduled.pop()()
        second = responses[-1]["result"]["devices"][0]
        executor.submit(
            request(
                "devices.inspect_parameters",
                dict(
                    track_target,
                    deviceIndex=0,
                    expectedDeviceReference=second["reference"],
                    expectedDeviceName="Second",
                    offset=0,
                    limit=1,
                ),
            ),
            responses.append,
        )
        scheduled.pop()()
        self.assertFalse(
            any(
                candidate is removed
                for candidate, _reference in context._device_references
            )
        )
        self.assertFalse(
            any(
                parameter in removed.parameters
                for parameter, _reference in context._parameter_references
            )
        )

    def test_large_device_parameter_page_scans_reachable_parameters_once(self):
        from AbletonAgent import device_commands

        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        device = track.devices[0]
        device.name = "Operator"
        device.parameters = [
            FakeParameter(0.5, name="Parameter {0}".format(index))
            for index in range(195)
        ]
        track_reference = "00000000-0000-4000-8000-000000000001"
        context._track_references = [(track, track_reference)]
        device_reference = device_commands._device_reference(context, device)
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        with mock.patch.object(
            device_commands,
            "all_reachable_parameters",
            wraps=device_commands.all_reachable_parameters,
        ) as reachable_parameters:
            executor.submit(
                request(
                    "devices.inspect_parameters",
                    {
                        "index": 0,
                        "expectedReference": track_reference,
                        "expectedName": track.name,
                        "deviceIndex": 0,
                        "expectedDeviceReference": device_reference,
                        "expectedDeviceName": device.name,
                        "offset": 0,
                        "limit": 128,
                    },
                ),
                responses.append,
            )
            scheduled.pop()()

        result = responses[-1]["result"]
        self.assertEqual(result["total"], 195)
        self.assertEqual(len(result["parameters"]), 128)
        self.assertEqual(
            len(set(parameter["reference"] for parameter in result["parameters"])),
            128,
        )
        self.assertEqual(reachable_parameters.call_count, 1)

    def test_device_parameter_rolls_back_partial_setter_failure(self):
        scheduled = []
        responses = []
        context = FakeContext()
        context.schedule_message = (
            lambda _delay, callback: scheduled.append(callback)
        )
        track = context.song.tracks[0]
        track_reference = "00000000-0000-4000-8000-000000000001"
        device_reference = "00000000-0000-4000-8000-000000000040"
        parameter_reference = "00000000-0000-4000-8000-000000000041"
        context._track_references = [(track, track_reference)]
        context._device_references = [(track.devices[0], device_reference)]
        parameter = track.devices[0].parameters[1]
        context._parameter_references = [(parameter, parameter_reference)]
        parameter.fail_next_set_after_mutation = True
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "devices.set_parameter",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "deviceIndex": 0,
                    "expectedDeviceReference": device_reference,
                    "expectedDeviceName": "Instrument Rack",
                    "parameterIndex": 1,
                    "expectedParameterReference": parameter_reference,
                    "expectedParameterName": "Dry/Wet",
                    "normalizedValue": 0.75,
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "lom_error")
        self.assertEqual(parameter.value, 0.25)

    def test_bounded_instrument_tree_is_recursive_stable_and_read_only(self):
        scheduled = []
        responses = []
        context = FakeContext()
        rack = FakeDevice("Drum Rack")
        rack.chains[0].devices = [FakeDevice("Instrument Rack")]
        rack.return_chains = [FakeChain("Return", [FakeDevice("Reverb")])]
        context.song.tracks[0].devices = [rack]
        reference = "00000000-0000-4000-8000-000000000001"
        context._track_references = [(context.song.tracks[0], reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(lambda _delay, callback: scheduled.append(callback), registry, context)
        params = dict(index=0, expectedReference=reference, expectedName="Drums", offset=0, limit=8)

        def execute(extra):
            executor.submit(request("devices.inspect", dict(params, **extra)), responses.append)
            scheduled.pop()()
            return responses[-1]

        first = execute(dict(includeInstrumentTree=True))
        self.assertTrue(first["ok"], first)
        nodes = first["result"]["instrumentTree"]
        self.assertEqual([node["path"] for node in nodes], [
            "0", "0/c0/0", "0/c0/0/c0/0", "0/c1/0", "0/r0/0"
        ])
        self.assertEqual(nodes[0]["pads"][36]["chainPaths"], ["0/c0"])
        self.assertEqual(len(nodes[2]["parameters"]), 3)
        self.assertNotIn("instrumentTree", execute({})["result"])
        self.assertEqual(first["result"], execute(dict(includeInstrumentTree=True))["result"])
        self.assertEqual(rack.chains[0].devices[0].chains[0].devices[0].parameters[1].value, 0.25)
        for extra in (dict(includeInstrumentTree="yes"), dict(includeInstrumentTree=True, offset=1)):
            self.assertFalse(execute(extra)["ok"])
        rack.chains[0].devices = [rack]
        self.assertFalse(execute(dict(includeInstrumentTree=True))["ok"])
        rack.chains[0].devices = [FakeDevice("Simpler") for _ in range(65)]
        self.assertFalse(execute(dict(includeInstrumentTree=True))["ok"])
        rack.chains[0].devices = [FakeDevice("Simpler")]
        rack.chains[0].devices[0].parameters = [FakeParameter(0.5) for _ in range(257)]
        self.assertFalse(execute(dict(includeInstrumentTree=True))["ok"])
        rack.chains[0].devices[0].parameters = []
        rack.drum_pads[36].chains = [FakeChain("Foreign")]
        self.assertFalse(execute(dict(includeInstrumentTree=True))["ok"])

    def test_repeated_instrument_tree_reuses_references_without_rescanning(self):
        # Each Live object comparison crosses into Live; a Drum Rack walk that
        # rescanned every cached reference blocked Live for ~4.7 s.
        scheduled = []
        responses = []
        context = FakeContext()
        rack = FakeDevice("Drum Rack")
        rack.chains = [FakeChain("Pad %d" % i, [FakeDevice("Simpler")]) for i in range(16)]
        for chain in rack.chains:
            chain.devices[0].parameters = [FakeParameter(0.5) for _ in range(100)]
        for pad in rack.drum_pads:
            pad.chains = []
        context.song.tracks[0].devices = [rack]
        reference = "00000000-0000-4000-8000-000000000001"
        context._track_references = [(context.song.tracks[0], reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(lambda _delay, callback: scheduled.append(callback), registry, context)
        params = dict(index=0, expectedReference=reference, expectedName="Drums",
                      offset=0, limit=8, includeInstrumentTree=True)

        def execute():
            executor.submit(request("devices.inspect", params), responses.append)
            scheduled.pop()()
            return responses[-1]

        first = execute()
        self.assertTrue(first["ok"], first)
        import AbletonAgent.device_commands as device_commands
        original = device_commands._same_lom_object
        calls = [0]

        def counting(left, right):
            calls[0] += 1
            return original(left, right)

        with mock.patch.object(device_commands, "_same_lom_object", counting):
            second = execute()
        self.assertEqual(first["result"], second["result"])
        self.assertLess(calls[0], 5000)

    def test_live_eleven_device_moves_and_chain_edits_are_exact_and_verified(self):
        scheduled = []
        responses = []
        context = FakeContext()
        context.song.tracks[0].devices[0] = FakeDevice("Drum Rack")
        track_references = [
            "00000000-0000-4000-8000-000000000001",
            "00000000-0000-4000-8000-000000000002",
        ]
        context._track_references = list(
            zip(context.song.tracks, track_references)
        )
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        def execute(command, params):
            executor.submit(request(command, params), responses.append)
            scheduled.pop()()
            return responses[-1]

        drums = {
            "index": 0,
            "expectedReference": track_references[0],
            "expectedName": "Drums",
        }
        bass = {
            "index": 1,
            "expectedReference": track_references[1],
            "expectedName": "Bass",
        }
        rack = execute(
            "devices.inspect", dict(drums, offset=0, limit=1)
        )["result"]["devices"][0]
        chain = execute(
            "devices.inspect_rack_chains",
            {
                **drums,
                "deviceIndex": 0,
                "expectedDeviceReference": rack["reference"],
                "expectedDeviceName": rack["name"],
                "offset": 0,
                "limit": 1,
            },
        )["result"]["chains"][0]
        source_device = execute(
            "devices.inspect", dict(bass, offset=0, limit=1)
        )["result"]["devices"][0]
        chain_device = execute(
            "devices.inspect_rack_chain_devices",
            {
                **drums,
                "deviceIndex": 0,
                "expectedDeviceReference": rack["reference"],
                "expectedDeviceName": rack["name"],
                "chainIndex": 0,
                "expectedChainReference": chain["reference"],
                "expectedChainName": chain["name"],
                "offset": 0,
                "limit": 1,
            },
        )["result"]["devices"][0]
        pad = execute(
            "devices.inspect_drum_rack_pads",
            {
                **drums,
                "deviceIndex": 0,
                "expectedDeviceReference": rack["reference"],
                "expectedDeviceName": rack["name"],
                "offset": 36,
                "limit": 1,
            },
        )["result"]["pads"][0]
        pad_chain = execute(
            "devices.inspect_drum_pad_chains",
            {
                **drums,
                "deviceIndex": 0,
                "expectedDeviceReference": rack["reference"],
                "expectedDeviceName": rack["name"],
                "padIndex": pad["index"],
                "expectedPadReference": pad["reference"],
                "expectedPadNote": pad["note"],
                "expectedPadName": pad["name"],
                "offset": 0,
                "limit": 1,
            },
        )["result"]["chains"][0]
        ambiguous = execute(
            "devices.find_position",
            {
                "source": {
                    "kind": "rack-chain-device",
                    "track": drums,
                    "rack": {
                        "index": 0,
                        "expectedReference": rack["reference"],
                        "expectedName": rack["name"],
                    },
                    "chain": {
                        "index": 0,
                        "expectedReference": chain["reference"],
                        "expectedName": chain["name"],
                    },
                    "device": {
                        "index": 0,
                        "expectedReference": chain_device["reference"],
                        "expectedName": chain_device["name"],
                    },
                },
                "destination": {
                    "kind": "drum-pad-chain",
                    "track": drums,
                    "rack": {
                        "index": 0,
                        "expectedReference": rack["reference"],
                        "expectedName": rack["name"],
                    },
                    "pad": {
                        "index": pad["index"],
                        "expectedReference": pad["reference"],
                        "expectedNote": pad["note"],
                        "expectedName": pad["name"],
                    },
                    "chain": {
                        "index": 0,
                        "expectedReference": pad_chain["reference"],
                        "expectedName": pad_chain["name"],
                    },
                    "deviceIndex": 0,
                },
            },
        )
        self.assertEqual(ambiguous["error"]["code"], "ambiguous_reference")
        source = {
            "kind": "track-device",
            "track": bass,
            "device": {
                "index": 0,
                "expectedReference": source_device["reference"],
                "expectedName": source_device["name"],
            },
        }
        destination = {
            "kind": "rack-chain",
            "track": drums,
            "rack": {
                "index": 0,
                "expectedReference": rack["reference"],
                "expectedName": rack["name"],
            },
            "chain": {
                "index": 0,
                "expectedReference": chain["reference"],
                "expectedName": chain["name"],
            },
            "deviceIndex": 1,
        }
        preflight = execute(
            "devices.find_position",
            {"source": source, "destination": destination},
        )["result"]
        self.assertTrue(preflight["exact"])
        moved = execute(
            "devices.move", {"source": source, "destination": destination}
        )["result"]
        self.assertTrue(moved["verified"])
        self.assertEqual(moved["after"]["kind"], "rack-chain-device")
        self.assertEqual(moved["after"]["device"]["index"], 1)
        self.assertEqual(
            moved["deviceReference"], source_device["reference"]
        )

        same_parent_source = {
            "kind": "rack-chain-device",
            "track": drums,
            "rack": destination["rack"],
            "chain": destination["chain"],
            "device": {
                "index": 0,
                "expectedReference": execute(
                    "devices.inspect_rack_chain_devices",
                    {
                        **drums,
                        "deviceIndex": 0,
                        "expectedDeviceReference": rack["reference"],
                        "expectedDeviceName": rack["name"],
                        "chainIndex": 0,
                        "expectedChainReference": chain["reference"],
                        "expectedChainName": chain["name"],
                        "offset": 0,
                        "limit": 2,
                    },
                )["result"]["devices"][0]["reference"],
                "expectedName": "Simpler",
            },
        }
        same_parent_destination = dict(destination, deviceIndex=1)
        reordered = execute(
            "devices.move",
            {
                "source": same_parent_source,
                "destination": same_parent_destination,
            },
        )["result"]
        self.assertTrue(reordered["sameParent"])
        self.assertEqual(reordered["after"]["device"]["index"], 1)

        properties = execute(
            "devices.set_chain_properties",
            {
                "target": {
                    "kind": "rack-chain",
                    "track": drums,
                    "rack": destination["rack"],
                    "chain": destination["chain"],
                },
                "name": "Layer",
                "colorIndex": 17,
            },
        )["result"]
        self.assertEqual(properties["after"]["name"], "Layer")
        self.assertEqual(properties["before"]["colorIndex"], 5)
        self.assertEqual(properties["after"]["colorIndex"], 17)
        self.assertEqual(properties["after"]["color"], 0x121212)

        chain_target = {
            "kind": "rack-chain",
            "track": drums,
            "rack": destination["rack"],
            "chain": {
                **destination["chain"],
                "expectedName": "Layer",
            },
        }
        target_chain = context.song.tracks[0].devices[0].chains[0]
        target_chain.fail_next_color_index_set_after_mutation = True
        failed_properties = execute(
            "devices.set_chain_properties",
            {
                "target": chain_target,
                "name": "Broken",
                "colorIndex": 23,
            },
        )
        self.assertEqual(failed_properties["error"]["code"], "lom_error")
        self.assertEqual(target_chain.name, "Layer")
        self.assertEqual(target_chain.color_index, 17)
        self.assertEqual(target_chain.color, 0x121212)

        for invalid_color_index in (-1, 70):
            invalid_properties = execute(
                "devices.set_chain_properties",
                {
                    "target": chain_target,
                    "colorIndex": invalid_color_index,
                },
            )
            self.assertEqual(
                invalid_properties["error"]["code"], "invalid_params"
            )

        legacy_color = execute(
            "devices.set_chain_properties",
            {
                "target": chain_target,
                "color": 0x445566,
            },
        )
        self.assertEqual(legacy_color["error"]["code"], "invalid_params")

        mixer = execute(
            "devices.inspect_chain_mixer",
            {"target": chain_target},
        )["result"]["mixer"]
        changed = execute(
            "devices.set_chain_mixer",
            {
                "target": chain_target,
                "mute": True,
                "volume": {
                    "expectedParameterReference": mixer["volume"]["reference"],
                    "expectedParameterName": mixer["volume"]["name"],
                    "normalizedValue": 0.5,
                },
                "sends": [
                    {
                        "index": 0,
                        "expectedParameterReference": mixer["sends"][0][
                            "reference"
                        ],
                        "expectedParameterName": mixer["sends"][0]["name"],
                        "normalizedValue": 0.25,
                    }
                ],
            },
        )["result"]
        self.assertTrue(changed["after"]["mute"])
        self.assertEqual(changed["after"]["volume"]["normalizedValue"], 0.5)

        target_chain.mixer_device.volume.fail_next_set_after_mutation = True
        failed = execute(
            "devices.set_chain_mixer",
            {
                "target": chain_target,
                "mute": False,
                "volume": {
                    "expectedParameterReference": mixer["volume"]["reference"],
                    "expectedParameterName": mixer["volume"]["name"],
                    "normalizedValue": 0.75,
                },
            },
        )
        self.assertEqual(failed["error"]["code"], "lom_error")
        self.assertTrue(target_chain.mute)
        self.assertAlmostEqual(target_chain.mixer_device.volume.value, 0.5)

        stale = dict(same_parent_source)
        stale["device"] = dict(
            same_parent_source["device"],
            index=1,
            expectedName="Changed",
        )
        failed = execute(
            "devices.find_position",
            {
                "source": stale,
                "destination": same_parent_destination,
            },
        )
        self.assertEqual(failed["error"]["code"], "stale_reference")

    def test_device_move_rejects_nearest_position_and_restores_verification_failure(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        track.devices.append(FakeDevice("Second"))
        track_reference = "00000000-0000-4000-8000-000000000001"
        context._track_references = [(track, track_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        def target(index, device):
            return {
                "kind": "track-device",
                "track": {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                },
                "device": {
                    "index": index,
                    "expectedReference": device,
                    "expectedName": track.devices[index].name,
                },
            }

        from AbletonAgent.device_commands import _device_reference

        first_reference = _device_reference(context, track.devices[0])
        params = {
            "source": target(0, first_reference),
            "destination": {
                "kind": "track",
                "track": {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                },
                "deviceIndex": 1,
            },
        }
        context.song.find_device_position_offset = -1
        executor.submit(
            request("devices.move", params), responses.append
        )
        scheduled.pop()()
        self.assertEqual(responses[-1]["error"]["code"], "conflict")

        context.song.find_device_position_offset = 0
        context.song.fail_move_verification = True
        executor.submit(
            request("devices.move", params), responses.append
        )
        scheduled.pop()()
        self.assertEqual(responses[-1]["error"]["code"], "lom_error")
        self.assertEqual(
            _device_reference(context, track.devices[0]), first_reference
        )

    def test_device_move_rollback_restores_leftward_same_parent_move(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        track.devices.extend([FakeDevice("Second"), FakeDevice("Third")])
        original_devices = list(track.devices)
        moved_device = track.devices[2]
        track_reference = "00000000-0000-4000-8000-000000000001"
        context._track_references = [(track, track_reference)]

        from AbletonAgent.device_commands import _device_reference

        device_reference = _device_reference(context, moved_device)
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )
        context.song.fail_move_verification = True
        executor.submit(
            request(
                "devices.move",
                {
                    "source": {
                        "kind": "track-device",
                        "track": {
                            "index": 0,
                            "expectedReference": track_reference,
                            "expectedName": "Drums",
                        },
                        "device": {
                            "index": 2,
                            "expectedReference": device_reference,
                            "expectedName": moved_device.name,
                        },
                    },
                    "destination": {
                        "kind": "track",
                        "track": {
                            "index": 0,
                            "expectedReference": track_reference,
                            "expectedName": "Drums",
                        },
                        "deviceIndex": 1,
                    },
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "lom_error")
        self.assertIsNone(responses[0]["error"]["details"]["rollbackError"])
        self.assertEqual(track.devices, original_devices)
        self.assertIs(track.devices[2], moved_device)

    def test_rack_chain_and_drum_pad_inspection_is_bounded_and_identity_safe(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        track.devices[0] = FakeDevice("Drum Rack")
        track_reference = "00000000-0000-4000-8000-000000000001"
        context._track_references = [(track, track_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )
        track_target = {
            "index": 0,
            "expectedReference": track_reference,
            "expectedName": "Drums",
        }
        executor.submit(
            request(
                "devices.inspect",
                dict(track_target, offset=0, limit=1),
            ),
            responses.append,
        )
        scheduled.pop()()
        rack = responses[-1]["result"]["devices"][0]
        self.assertTrue(rack["canHaveChains"])
        self.assertTrue(rack["canHaveDrumPads"])
        rack_target = dict(
            track_target,
            deviceIndex=0,
            expectedDeviceReference=rack["reference"],
            expectedDeviceName=rack["name"],
        )

        executor.submit(
            request(
                "devices.inspect_rack_chains",
                dict(rack_target, offset=0, limit=1),
            ),
            responses.append,
        )
        scheduled.pop()()
        chain_page = responses[-1]["result"]
        self.assertEqual(chain_page["total"], 2)
        chain = chain_page["chains"][0]
        chain_target = dict(
            rack_target,
            chainIndex=chain["index"],
            expectedChainReference=chain["reference"],
            expectedChainName=chain["name"],
        )
        executor.submit(
            request(
                "devices.inspect_rack_chain_devices",
                dict(chain_target, offset=0, limit=1),
            ),
            responses.append,
        )
        scheduled.pop()()
        self.assertEqual(responses[-1]["result"]["total"], 1)
        self.assertEqual(
            responses[-1]["result"]["devices"][0]["name"], "Simpler"
        )

        executor.submit(
            request(
                "devices.inspect_drum_rack_pads",
                dict(rack_target, offset=36, limit=1),
            ),
            responses.append,
        )
        scheduled.pop()()
        pad_page = responses[-1]["result"]
        self.assertEqual(pad_page["total"], 128)
        self.assertEqual(len(pad_page["pads"]), 1)
        pad = pad_page["pads"][0]
        pad_target = dict(
            rack_target,
            padIndex=pad["index"],
            expectedPadReference=pad["reference"],
            expectedPadNote=pad["note"],
            expectedPadName=pad["name"],
        )
        executor.submit(
            request(
                "devices.inspect_drum_pad_chains",
                dict(pad_target, offset=0, limit=1),
            ),
            responses.append,
        )
        scheduled.pop()()
        pad_chain = responses[-1]["result"]["chains"][0]
        self.assertEqual(pad_chain["reference"], chain["reference"])
        pad_chain_target = dict(
            pad_target,
            chainIndex=pad_chain["index"],
            expectedChainReference=pad_chain["reference"],
            expectedChainName=pad_chain["name"],
        )
        executor.submit(
            request(
                "devices.inspect_drum_pad_chain_devices",
                dict(pad_chain_target, offset=0, limit=1),
            ),
            responses.append,
        )
        scheduled.pop()()
        self.assertEqual(
            responses[-1]["result"]["devices"][0]["name"], "Simpler"
        )

        executor.submit(
            request(
                "devices.inspect_rack_chain_devices",
                dict(
                    chain_target,
                    expectedChainName="Changed",
                    offset=0,
                    limit=1,
                ),
            ),
            responses.append,
        )
        scheduled.pop()()
        self.assertEqual(responses[-1]["error"]["code"], "stale_reference")

        old_chain = track.devices[0].chains[0]
        old_pad = track.devices[0].drum_pads[36]
        old_nested = old_chain.devices[0]
        track.devices[0] = FakeDevice("Drum Rack")
        executor.submit(
            request(
                "devices.inspect",
                dict(track_target, offset=0, limit=1),
            ),
            responses.append,
        )
        scheduled.pop()()
        replacement = responses[-1]["result"]["devices"][0]
        replacement_target = dict(
            track_target,
            deviceIndex=0,
            expectedDeviceReference=replacement["reference"],
            expectedDeviceName=replacement["name"],
        )
        executor.submit(
            request(
                "devices.inspect_rack_chains",
                dict(replacement_target, offset=0, limit=1),
            ),
            responses.append,
        )
        scheduled.pop()()
        replacement_chain = responses[-1]["result"]["chains"][0]
        executor.submit(
            request(
                "devices.inspect_rack_chain_devices",
                dict(
                    replacement_target,
                    chainIndex=0,
                    expectedChainReference=replacement_chain["reference"],
                    expectedChainName=replacement_chain["name"],
                    offset=0,
                    limit=1,
                ),
            ),
            responses.append,
        )
        scheduled.pop()()
        executor.submit(
            request(
                "devices.inspect_drum_rack_pads",
                dict(replacement_target, offset=0, limit=1),
            ),
            responses.append,
        )
        scheduled.pop()()
        self.assertFalse(
            any(
                candidate is old_chain
                for candidate, _reference in context._chain_references
            )
        )
        self.assertFalse(
            any(
                candidate is old_pad
                for candidate, _reference in context._pad_references
            )
        )
        self.assertFalse(
            any(
                candidate is old_nested
                for candidate, _reference in context._chain_device_references
            )
        )

    def test_midi_clip_creation_rolls_back_when_summary_is_unsupported(self):
        scheduled = []
        responses = []
        context = FakeContext()
        context.song.tracks[0].clip_slots[0] = FakeUnsupportedClipSlot()
        track_reference = "00000000-0000-4000-8000-000000000001"
        context._track_references = [
            (context.song.tracks[0], track_reference)
        ]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "clips.create_midi",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "length": 4.0,
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(
            responses[0]["error"]["code"], "unsupported_capability"
        )
        self.assertFalse(context.song.tracks[0].clip_slots[0].has_clip)

    def test_midi_clip_creation_rolls_back_when_create_raises_after_mutation(
        self,
    ):
        scheduled = []
        responses = []
        context = FakeContext()
        context.song.tracks[0].clip_slots[0] = FakeCreateThenFailClipSlot()
        track_reference = "00000000-0000-4000-8000-000000000001"
        context._track_references = [
            (context.song.tracks[0], track_reference)
        ]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "clips.create_midi",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "length": 4.0,
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "lom_error")
        self.assertFalse(context.song.tracks[0].clip_slots[0].has_clip)

    def test_midi_note_replacement_restores_originals_after_add_failure(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        track.clip_slots[0].create_clip(4.0)
        clip = track.clip_slots[0].clip
        original = FakeMidiNoteSpecification(48, 0.0, 0.5, 90)
        original.note_id = 1
        clip.notes = [original]
        clip.fail_next_add = True
        track_reference = "00000000-0000-4000-8000-000000000001"
        clip_reference = "00000000-0000-4000-8000-000000000010"
        context._track_references = [(track, track_reference)]
        context._clip_references = [(clip, clip_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "clips.replace_notes",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "expectedClipReference": clip_reference,
                    "allowPerNoteExpressionLoss": True,
                    "notes": [
                        {
                            "pitch": 36,
                            "startTime": 0.0,
                            "duration": 0.25,
                            "velocity": 110,
                        }
                    ],
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "lom_error")
        self.assertEqual(len(clip.notes), 1)
        self.assertEqual(clip.notes[0].pitch, 48)

    def test_midi_note_replacement_requires_expression_loss_opt_in(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        track.clip_slots[0].create_clip(4.0)
        clip = track.clip_slots[0].clip
        original = FakeMidiNoteSpecification(48, 0.0, 0.5, 90)
        original.note_id = 1
        clip.notes = [original]
        track_reference = "00000000-0000-4000-8000-000000000001"
        clip_reference = "00000000-0000-4000-8000-000000000010"
        context._track_references = [(track, track_reference)]
        context._clip_references = [(clip, clip_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "clips.replace_notes",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "expectedClipReference": clip_reference,
                    "allowPerNoteExpressionLoss": False,
                    "notes": [],
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "conflict")
        self.assertEqual(len(clip.notes), 1)

    def test_midi_note_replacement_restores_originals_after_read_failure(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        track.clip_slots[0].create_clip(4.0)
        clip = track.clip_slots[0].clip
        original = FakeMidiNoteSpecification(48, 0.0, 0.5, 90)
        original.note_id = 1
        clip.notes = [original]
        clip.fail_get_notes_call = 3
        track_reference = "00000000-0000-4000-8000-000000000001"
        clip_reference = "00000000-0000-4000-8000-000000000010"
        context._track_references = [(track, track_reference)]
        context._clip_references = [(clip, clip_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "clips.replace_notes",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "expectedClipReference": clip_reference,
                    "allowPerNoteExpressionLoss": True,
                    "notes": [
                        {
                            "pitch": 36,
                            "startTime": 0.0,
                            "duration": 0.25,
                            "velocity": 110,
                        }
                    ],
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "lom_error")
        self.assertEqual(len(clip.notes), 1)
        self.assertEqual(clip.notes[0].pitch, 48)

    def test_session_clip_launch_duplicate_properties_and_delete_are_verified(
        self,
    ):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        track.clip_slots[0].create_clip(4.0)
        source = track.clip_slots[0].clip
        source.name = "Beat"
        track_reference = "00000000-0000-4000-8000-000000000001"
        clip_reference = "00000000-0000-4000-8000-000000000010"
        context._track_references = [(track, track_reference)]
        context._clip_references = [(source, clip_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )
        target = {
            "index": 0,
            "expectedReference": track_reference,
            "expectedName": "Drums",
            "sceneIndex": 0,
            "expectedClipReference": clip_reference,
        }

        executor.submit(
            request("clips.launch", target),
            responses.append,
        )
        scheduled.pop()()
        delay, verify = context.scheduled.pop()
        self.assertEqual(delay, 1)
        verify()
        executor.submit(
            request(
                "clips.duplicate",
                dict(
                    target,
                    destinationTrackIndex=0,
                    expectedDestinationTrackReference=track_reference,
                    expectedDestinationTrackName="Drums",
                    destinationSceneIndex=1,
                ),
            ),
            responses.append,
        )
        scheduled.pop()()
        duplicated_reference = responses[1]["result"]["clip"]["reference"]
        executor.submit(
            request(
                "clips.set_properties",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 1,
                    "expectedClipReference": duplicated_reference,
                    "name": "Beat Copy",
                    "muted": True,
                    "looping": False,
                },
            ),
            responses.append,
        )
        scheduled.pop()()
        executor.submit(
            request(
                "clips.delete",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 1,
                    "expectedClipReference": duplicated_reference,
                },
            ),
            responses.append,
        )
        scheduled.pop()()
        executor.submit(request("clips.launch", target), responses.append)
        scheduled.pop()()

        self.assertTrue(responses[0]["result"]["after"]["targetIsPlaying"])
        self.assertEqual(
            responses[1]["result"]["sourceClip"]["reference"],
            clip_reference,
        )
        self.assertEqual(
            responses[2]["result"]["after"],
            {"name": "Beat Copy", "muted": True, "looping": False},
        )
        self.assertEqual(responses[3]["result"]["beforeClipCount"], 2)
        self.assertEqual(responses[3]["result"]["afterClipCount"], 1)
        self.assertFalse(track.clip_slots[1].has_clip)
        self.assertEqual(responses[4]["result"]["before"], responses[4]["result"]["after"])
        self.assertEqual(track.clip_slots[0].fire_calls, 1)

    def test_jam_launch_requires_live_window_and_never_recovers_by_firing(self):
        from AbletonAgent.system_commands import launch_session_clip
        context = FakeContext()
        song = context.song
        track = song.tracks[0]
        slot = track.clip_slots[0]
        slot.create_clip(4.0)
        slot.clip.name = "Sparse"
        slot.clip.legato = False
        slot.clip.launch_mode = 0
        slot.clip.is_recording = False
        track.playing_slot_index = track.fired_slot_index = -1
        song.record_mode = song.session_record = song.overdub = False
        song.session_automation_record = True
        song.clip_trigger_quantization = 4
        target = {
            "index": 0, "expectedName": "Drums", "sceneIndex": 0,
            "expectedReference": str(uuid.uuid4()), "expectedClipReference": str(uuid.uuid4()),
            "jam": {"tempo": song.tempo, "targetBeat": 8, "playing": None, "clipName": "Sparse",
                    "requireSilence": False, "notBeforeBeat": 4,
                    "playingSlotIndex": -1, "liveSetId": build_live_identity(song)["liveSetId"]},
        }
        context._track_references = [(track, target["expectedReference"])]
        context._clip_references = [(slot.clip, target["expectedClipReference"])]
        with mock.patch("AbletonAgent.session_listening_source._clip_launch_quantization", return_value=0):
            for obj, name, value in (
                (song, "is_playing", False), (song, "current_song_time", 7.9),
                (song, "session_record", True), (track, "fired_slot_index", 1),
                (song, "clip_trigger_quantization", 0),
            ):
                pending = launch_session_clip(context, target)
                with mock.patch.object(obj, name, value):
                    errors = []
                    pending.start(self.fail, errors.append)
                    self.assertEqual(len(errors), 1)
                    self.assertEqual(slot.fire_calls, 0)
            with mock.patch.dict(target["jam"], notBeforeBeat=5):
                errors = []
                launch_session_clip(context, target).start(self.fail, errors.append)
                self.assertEqual(len(errors), 1)
                self.assertEqual(slot.fire_calls, 0)
            with mock.patch.dict(target["jam"], requireSilence=True):
                pending = launch_session_clip(context, target)
                with mock.patch.object(slot.clip, "get_all_notes_extended", return_value=[object()]):
                    errors = []
                    pending.start(self.fail, errors.append)
                    self.assertIn("Silence requires", str(errors[0]))
                    self.assertEqual(slot.fire_calls, 0)
            track.playing_slot_index = -2
            target["jam"]["playingSlotIndex"] = -2
            with mock.patch.object(track, "arrangement_clips", [object()]):
                with self.assertRaises(ProtocolFailure):
                    launch_session_clip(context, target)
            pending = launch_session_clip(context, target)
            with mock.patch.object(track, "arrangement_clips", [object()]):
                errors = []
                pending.start(self.fail, errors.append)
                self.assertEqual(len(errors), 1)
                self.assertEqual(slot.fire_calls, 0)
            launch_session_clip(context, target).start(lambda result: None, self.fail)
            self.assertEqual(slot.fire_calls, 1)

    def test_session_clip_launch_fires_clip_left_playing_after_stop(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        track.clip_slots[0].create_clip(4.0)
        source = track.clip_slots[0].clip
        track_reference = "00000000-0000-4000-8000-000000000001"
        clip_reference = "00000000-0000-4000-8000-000000000010"
        context._track_references = [(track, track_reference)]
        context._clip_references = [(source, clip_reference)]
        source.is_playing = True
        track.playing_slot_index = 0
        context.song.is_playing = False
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "clips.launch",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "expectedClipReference": clip_reference,
                },
            ),
            responses.append,
        )
        scheduled.pop()()
        context.scheduled.pop()[1]()

        self.assertEqual(track.clip_slots[0].fire_calls, 1)
        self.assertTrue(responses[0]["result"]["verified"])

    def test_session_audio_clip_duplication_and_properties_are_supported(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[1]
        track.has_midi_input = False
        track.clip_slots[0].clip = FakeClip(8.0, midi=False)
        source = track.clip_slots[0].clip
        source.name = "Vocal"
        track_reference = "00000000-0000-4000-8000-000000000002"
        clip_reference = "00000000-0000-4000-8000-000000000020"
        context._track_references = [(track, track_reference)]
        context._clip_references = [(source, clip_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "clips.duplicate",
                {
                    "index": 1,
                    "expectedReference": track_reference,
                    "expectedName": "Bass",
                    "sceneIndex": 0,
                    "expectedClipReference": clip_reference,
                    "destinationTrackIndex": 1,
                    "expectedDestinationTrackReference": track_reference,
                    "expectedDestinationTrackName": "Bass",
                    "destinationSceneIndex": 1,
                },
            ),
            responses.append,
        )
        scheduled.pop()()
        duplicated_reference = responses[0]["result"]["clip"]["reference"]
        executor.submit(
            request(
                "clips.set_properties",
                {
                    "index": 1,
                    "expectedReference": track_reference,
                    "expectedName": "Bass",
                    "sceneIndex": 1,
                    "expectedClipReference": duplicated_reference,
                    "name": "Vocal Copy",
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["result"]["clip"]["kind"], "audio")
        self.assertIsNone(responses[0]["result"]["clip"]["noteCount"])
        self.assertEqual(responses[1]["result"]["after"]["name"], "Vocal Copy")

    def test_session_clip_mutations_restore_safe_before_state_on_failure(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        track.clip_slots[0].create_clip(4.0)
        previous = track.clip_slots[0].clip
        track.clip_slots[0].fire()
        track.clip_slots[1].clip = FailingMutedClip(4.0)
        target = track.clip_slots[1].clip
        target.name = "Before"
        track.clip_slots[1].fail_fire_after_mutation = True
        track.clip_slots[1].fail_duplicate_after_mutation = True
        track_reference = "00000000-0000-4000-8000-000000000001"
        destination_track_reference = (
            "00000000-0000-4000-8000-000000000002"
        )
        clip_reference = "00000000-0000-4000-8000-000000000010"
        context._track_references = [
            (track, track_reference),
            (context.song.tracks[1], destination_track_reference),
        ]
        context._clip_references = [(target, clip_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )
        target_params = {
            "index": 0,
            "expectedReference": track_reference,
            "expectedName": "Drums",
            "sceneIndex": 1,
            "expectedClipReference": clip_reference,
        }

        executor.submit(
            request("clips.launch", target_params),
            responses.append,
        )
        scheduled.pop()()
        delay, verify_recovery = context.scheduled.pop()
        self.assertEqual(delay, 1)
        verify_recovery()
        executor.submit(
            request(
                "clips.duplicate",
                dict(
                    target_params,
                    destinationTrackIndex=1,
                    expectedDestinationTrackReference=(
                        destination_track_reference
                    ),
                    expectedDestinationTrackName="Bass",
                    destinationSceneIndex=0,
                ),
            ),
            responses.append,
        )
        scheduled.pop()()
        target.fail_muted_set = True
        executor.submit(
            request(
                "clips.set_properties",
                dict(target_params, name="After", muted=True),
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "lom_error")
        self.assertTrue(previous.is_playing)
        self.assertEqual(track.playing_slot_index, 0)
        self.assertEqual(responses[1]["error"]["code"], "lom_error")
        self.assertFalse(context.song.tracks[1].clip_slots[0].has_clip)
        self.assertEqual(responses[2]["error"]["code"], "lom_error")
        self.assertEqual(target.name, "Before")
        self.assertFalse(target.muted)

    def test_arrangement_midi_clip_creation_guards_overlap(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        track_reference = "00000000-0000-4000-8000-000000000001"
        context._track_references = [(track, track_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )
        params = {
            "index": 0,
            "expectedReference": track_reference,
            "expectedName": "Drums",
            "startTime": 8.0,
            "length": 4.0,
            "name": "Verse",
        }

        executor.submit(
            request("arrangement.create_midi_clip", params),
            responses.append,
        )
        scheduled.pop()()
        executor.submit(
            request("arrangement.create_midi_clip", params),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["result"]["clip"]["startTime"], 8.0)
        self.assertEqual(responses[0]["result"]["clip"]["endTime"], 12.0)
        self.assertTrue(responses[0]["result"]["verified"])
        self.assertEqual(responses[1]["error"]["code"], "conflict")
        self.assertEqual(len(track.arrangement_clips), 1)

        executor.submit(
            request("arrangement.inspect", {"offset": 0, "limit": 10}),
            responses.append,
        )
        scheduled.pop()()
        clip_reference = responses[2]["result"]["clips"][0]["reference"]
        executor.submit(
            request(
                "arrangement.replace_notes",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "expectedClipReference": clip_reference,
                    "expectedStartTime": 8.0,
                    "allowPerNoteExpressionLoss": False,
                    "notes": [
                        {
                            "pitch": 60,
                            "startTime": 0.0,
                            "duration": 1.0,
                            "velocity": 100,
                        }
                    ],
                },
            ),
            responses.append,
        )
        scheduled.pop()()
        executor.submit(
            request(
                "arrangement.inspect_notes",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "expectedClipReference": clip_reference,
                    "expectedStartTime": 8.0,
                    "offset": 0,
                    "limit": 16,
                },
            ),
            responses.append,
        )
        scheduled.pop()()
        executor.submit(
            request(
                "arrangement.replace_notes",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "expectedClipReference": clip_reference,
                    "expectedStartTime": 8.0,
                    "allowPerNoteExpressionLoss": True,
                    "notes": [
                        {
                            "pitch": 64,
                            "startTime": 4.0,
                            "duration": 1.0,
                            "velocity": 100,
                        }
                    ],
                },
            ),
            responses.append,
        )
        scheduled.pop()()
        executor.submit(
            request(
                "arrangement.delete_clip",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "expectedClipReference": clip_reference,
                    "expectedStartTime": 8.0,
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[2]["result"]["total"], 1)
        self.assertEqual(responses[2]["result"]["clips"][0]["kind"], "midi")
        self.assertEqual(responses[3]["result"]["beforeNoteCount"], 0)
        self.assertEqual(responses[3]["result"]["afterNoteCount"], 1)
        self.assertEqual(responses[4]["result"]["totalNotes"], 1)
        self.assertEqual(responses[4]["result"]["notes"][0]["pitch"], 60)
        self.assertEqual(responses[4]["result"]["notes"][0]["startTime"], 0.0)
        self.assertEqual(responses[5]["error"]["code"], "invalid_params")
        self.assertEqual(responses[6]["result"]["beforeClipCount"], 1)
        self.assertEqual(responses[6]["result"]["afterClipCount"], 0)
        self.assertEqual(track.arrangement_clips, [])

    def test_arrangement_creation_rolls_back_when_create_raises(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        track.fail_arrangement_create_after_mutation = True
        track_reference = "00000000-0000-4000-8000-000000000001"
        context._track_references = [(track, track_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "arrangement.create_midi_clip",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "startTime": 8.0,
                    "length": 4.0,
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "lom_error")
        self.assertEqual(track.arrangement_clips, [])

    def test_arrangement_duplication_supports_audio_and_guards_overlap(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        midi_source = FakeClip(4.0)
        midi_source.name = "MIDI Source"
        audio_source = FakeClip(2.0, midi=False)
        audio_source.name = "Audio Source"
        track.clip_slots[0].clip = midi_source
        track.clip_slots[1].clip = audio_source
        track_reference = "00000000-0000-4000-8000-000000000001"
        midi_reference = "00000000-0000-4000-8000-000000000010"
        audio_reference = "00000000-0000-4000-8000-000000000011"
        context._track_references = [(track, track_reference)]
        context._clip_references = [
            (midi_source, midi_reference),
            (audio_source, audio_reference),
        ]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        for scene_index, clip_reference, destination_time in (
            (0, midi_reference, 8.0),
            (1, audio_reference, 16.0),
        ):
            executor.submit(
                request(
                    "arrangement.duplicate_clip",
                    {
                        "index": 0,
                        "expectedReference": track_reference,
                        "expectedName": "Drums",
                        "sceneIndex": scene_index,
                        "expectedClipReference": clip_reference,
                        "destinationTime": destination_time,
                    },
                ),
                responses.append,
            )
            scheduled.pop()()

        executor.submit(
            request(
                "arrangement.duplicate_clip",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "expectedClipReference": midi_reference,
                    "destinationTime": 9.0,
                },
            ),
            responses.append,
        )
        scheduled.pop()()
        executor.submit(
            request(
                "arrangement.duplicate_clip",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "expectedClipReference": audio_reference,
                    "destinationTime": 24.0,
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["result"]["sourceClip"]["kind"], "midi")
        self.assertEqual(responses[0]["result"]["beforeClipCount"], 0)
        self.assertEqual(responses[0]["result"]["afterClipCount"], 1)
        self.assertEqual(responses[1]["result"]["sourceClip"]["kind"], "audio")
        self.assertEqual(responses[1]["result"]["beforeClipCount"], 1)
        self.assertEqual(responses[1]["result"]["afterClipCount"], 2)
        self.assertEqual(responses[2]["error"]["code"], "conflict")
        self.assertEqual(responses[3]["error"]["code"], "stale_reference")
        self.assertEqual(len(track.arrangement_clips), 2)

    def test_arrangement_duplication_ignores_undocumented_return_value(self):
        for return_mode in ("none", "scalar"):
            scheduled = []
            responses = []
            context = FakeContext()
            track = context.song.tracks[0]
            source = FakeClip(4.0)
            track.clip_slots[0].clip = source
            track.arrangement_duplicate_return = return_mode
            track_reference = "00000000-0000-4000-8000-000000000001"
            clip_reference = "00000000-0000-4000-8000-000000000010"
            context._track_references = [(track, track_reference)]
            context._clip_references = [(source, clip_reference)]
            registry = CommandRegistry()
            register_system_commands(registry)
            executor = MainThreadExecutor(
                lambda _delay, callback: scheduled.append(callback),
                registry,
                context,
            )

            executor.submit(
                request(
                    "arrangement.duplicate_clip",
                    {
                        "index": 0,
                        "expectedReference": track_reference,
                        "expectedName": "Drums",
                        "sceneIndex": 0,
                        "expectedClipReference": clip_reference,
                        "destinationTime": 8.0,
                    },
                ),
                responses.append,
            )
            scheduled.pop()()

            self.assertTrue(responses[0]["result"]["verified"])
            self.assertEqual(len(track.arrangement_clips), 1)

    def test_arrangement_duplication_rolls_back_after_lom_failure(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        source = FakeClip(4.0)
        track.clip_slots[0].clip = source
        track.fail_arrangement_duplicate_after_mutation = True
        track_reference = "00000000-0000-4000-8000-000000000001"
        clip_reference = "00000000-0000-4000-8000-000000000010"
        context._track_references = [(track, track_reference)]
        context._clip_references = [(source, clip_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "arrangement.duplicate_clip",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "expectedClipReference": clip_reference,
                    "destinationTime": 8.0,
                },
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(responses[0]["error"]["code"], "lom_error")
        self.assertEqual(track.arrangement_clips, [])
        self.assertTrue(responses[0]["error"]["retryable"])
        self.assertEqual(
            responses[0]["error"]["details"]["outcome"], "rolled_back"
        )

    def test_arrangement_region_fill_places_full_tiles_in_bounded_ticks(self):
        scheduled = []
        responses = []
        context = FakeContext()
        context.schedule_message = (
            lambda _delay, callback: scheduled.append(callback)
        )
        track = context.song.tracks[0]
        source = FakeClip(4.0)
        source.name = "Hihat"
        track.clip_slots[0].clip = source
        track_reference = "00000000-0000-4000-8000-000000000001"
        clip_reference = "00000000-0000-4000-8000-000000000010"
        context._track_references = [(track, track_reference)]
        context._clip_references = [(source, clip_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "arrangement.fill_region",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "expectedClipReference": clip_reference,
                    "regionStart": 0.0,
                    "regionEnd": 40.0,
                },
            ),
            responses.append,
        )
        scheduled.pop(0)()
        self.assertEqual(len(track.arrangement_clips), 0)
        scheduled.pop(0)()
        self.assertEqual(len(track.arrangement_clips), 4)
        scheduled.pop(0)()
        self.assertEqual(len(track.arrangement_clips), 8)
        while scheduled:
            scheduled.pop(0)()

        self.assertEqual(len(track.arrangement_clips), 10)
        self.assertEqual(len(responses), 1)
        self.assertEqual(responses[0]["result"]["fullTileCount"], 10)
        self.assertEqual(responses[0]["result"]["unusedRemainder"], 0.0)
        self.assertTrue(responses[0]["result"]["verified"])

    def test_arrangement_region_fill_reports_remainder(self):
        scheduled = []
        responses = []
        context = FakeContext()
        context.schedule_message = (
            lambda _delay, callback: scheduled.append(callback)
        )
        track = context.song.tracks[0]
        source = FakeClip(4.0)
        track.clip_slots[0].clip = source
        track_reference = "00000000-0000-4000-8000-000000000001"
        clip_reference = "00000000-0000-4000-8000-000000000010"
        context._track_references = [(track, track_reference)]
        context._clip_references = [(source, clip_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "arrangement.fill_region",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "expectedClipReference": clip_reference,
                    "regionStart": 8.0,
                    "regionEnd": 18.0,
                },
            ),
            responses.append,
        )
        while scheduled:
            scheduled.pop(0)()

        result = responses[0]["result"]
        self.assertEqual(len(track.arrangement_clips), 2)
        self.assertEqual(result["coveredEnd"], 16.0)
        self.assertEqual(result["unusedRemainder"], 2.0)

    def test_arrangement_region_fill_rolls_back_every_created_clip(self):
        scheduled = []
        responses = []
        context = FakeContext()
        context.schedule_message = (
            lambda _delay, callback: scheduled.append(callback)
        )
        track = context.song.tracks[0]
        source = FakeClip(4.0)
        track.clip_slots[0].clip = source
        track.fail_arrangement_duplicate_on_call = 3
        track_reference = "00000000-0000-4000-8000-000000000001"
        clip_reference = "00000000-0000-4000-8000-000000000010"
        context._track_references = [(track, track_reference)]
        context._clip_references = [(source, clip_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "arrangement.fill_region",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "expectedClipReference": clip_reference,
                    "regionStart": 0.0,
                    "regionEnd": 20.0,
                },
            ),
            responses.append,
        )
        while scheduled:
            scheduled.pop(0)()

        self.assertEqual(track.arrangement_clips, [])
        self.assertEqual(responses[0]["error"]["code"], "lom_error")
        self.assertEqual(
            responses[0]["error"]["details"]["outcome"], "rolled_back"
        )

    def test_arrangement_region_fill_reports_indeterminate_rollback(self):
        scheduled = []
        responses = []
        context = FakeContext()
        context.schedule_message = (
            lambda _delay, callback: scheduled.append(callback)
        )
        track = context.song.tracks[0]
        source = FakeClip(4.0)
        track.clip_slots[0].clip = source
        track.fail_arrangement_duplicate_on_call = 2
        track.fail_arrangement_delete = True
        track_reference = "00000000-0000-4000-8000-000000000001"
        clip_reference = "00000000-0000-4000-8000-000000000010"
        context._track_references = [(track, track_reference)]
        context._clip_references = [(source, clip_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request(
                "arrangement.fill_region",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": "Drums",
                    "sceneIndex": 0,
                    "expectedClipReference": clip_reference,
                    "regionStart": 0.0,
                    "regionEnd": 12.0,
                },
            ),
            responses.append,
        )
        while scheduled:
            scheduled.pop(0)()

        self.assertEqual(
            responses[0]["error"]["code"], "applied_indeterminate"
        )
        self.assertEqual(
            responses[0]["error"]["details"]["outcome"],
            "applied_indeterminate",
        )
        self.assertGreater(len(track.arrangement_clips), 0)

    def test_arrangement_clip_properties_verify_and_restore_on_failure(self):
        scheduled = []
        responses = []
        context = FakeContext()
        track = context.song.tracks[0]
        clip = FailingMutedClip(4.0, 8.0)
        clip.name = "Before"
        track.arrangement_clips = [clip]
        track_reference = "00000000-0000-4000-8000-000000000001"
        clip_reference = "00000000-0000-4000-8000-000000000020"
        context._track_references = [(track, track_reference)]
        context._clip_references = [(clip, clip_reference)]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )
        identity = {
            "index": 0,
            "expectedReference": track_reference,
            "expectedName": "Drums",
            "expectedClipReference": clip_reference,
            "expectedStartTime": 8.0,
        }

        executor.submit(
            request(
                "arrangement.set_clip_properties",
                dict(identity, name="After", muted=True, looping=False),
            ),
            responses.append,
        )
        scheduled.pop()()
        executor.submit(
            request(
                "arrangement.set_clip_properties",
                identity,
            ),
            responses.append,
        )
        scheduled.pop()()
        clip.fail_muted_set = True
        executor.submit(
            request(
                "arrangement.set_clip_properties",
                dict(identity, name="Should Roll Back", muted=False),
            ),
            responses.append,
        )
        scheduled.pop()()
        del clip.looping
        executor.submit(
            request(
                "arrangement.set_clip_properties",
                dict(identity, looping=True),
            ),
            responses.append,
        )
        scheduled.pop()()

        self.assertEqual(
            responses[0]["result"]["before"],
            {"name": "Before", "muted": False, "looping": True},
        )
        self.assertEqual(
            responses[0]["result"]["after"],
            {"name": "After", "muted": True, "looping": False},
        )
        self.assertEqual(responses[1]["error"]["code"], "invalid_params")
        self.assertEqual(responses[2]["error"]["code"], "lom_error")
        self.assertEqual(clip.name, "After")
        self.assertTrue(clip.muted)
        self.assertEqual(
            responses[3]["error"]["code"], "unsupported_capability"
        )

    def test_arrangement_inspection_serializes_only_requested_page(self):
        scheduled = []
        responses = []
        context = FakeContext()
        first = FakeClip(4.0, 0.0)
        second = FakeClip(4.0, 8.0)
        second.fail_get_notes_call = 1
        context.song.tracks[0].arrangement_clips = [first, second]
        registry = CommandRegistry()
        register_system_commands(registry)
        executor = MainThreadExecutor(
            lambda _delay, callback: scheduled.append(callback),
            registry,
            context,
        )

        executor.submit(
            request("arrangement.inspect", {"offset": 0, "limit": 1}),
            responses.append,
        )
        scheduled.pop()()

        self.assertTrue(responses[0]["ok"])
        self.assertEqual(responses[0]["result"]["total"], 2)
        self.assertEqual(len(responses[0]["result"]["clips"]), 1)
        self.assertEqual(first.get_notes_calls, 1)
        self.assertEqual(second.get_notes_calls, 0)


class BrowserCommandTests(unittest.TestCase):
    def setUp(self):
        self.context = FakeContext()
        self.registry = CommandRegistry()
        register_system_commands(self.registry)

    def execute(self, command, params=None):
        return self.registry.get(command).execute(self.context, params or {})

    def group_load(self, root="audio_effects", query="Echo"):
        track = self.context.song.tracks[0]
        track.is_foldable = True
        summary = self.execute("tracks.inspect", {"action": "list"})["tracks"][0]
        target = {"index": 0, "expectedName": track.name, "expectedReference": summary["reference"]}
        item = self.execute("browser.search", {"query": query, "roots": [root]})["items"][0]
        return target, dict(target, **{"expectedItem" + key.title(): item[key]
                                       for key in ("reference", "root", "path", "name", "uri")})

    def test_group_load_appends_to_empty_and_occupied_top_level_chain(self):
        song = self.context.song
        group, child = song.tracks
        song.view.selected_track = child
        group.devices = []
        child_devices = list(child.devices)
        target, params = self.group_load()
        self.execute("browser.load_item", params)
        nested = FakeDevice("Nested EQ")
        group.view = mock.Mock(selected_device=nested)
        prior = group.devices[-1]
        song.view.select_device = mock.Mock()
        loaded = self.execute("browser.load_item", params)
        self.assertEqual(song.view.select_device.call_args_list, [mock.call(prior), mock.call(nested)])
        devices = self.execute("devices.inspect", dict(target, offset=0, limit=8))["devices"]
        self.assertIs(group.devices[0], prior)
        self.assertEqual(len(devices), 2)
        self.assertEqual(loaded["addedDevices"], devices[1:])
        self.assertIs(song.view.selected_track, child)
        self.assertEqual(child.devices, child_devices)

    def test_reorder_and_delete_group_effects_without_changing_selected_child(self):
        song = self.context.song
        group, child = song.tracks
        child.is_grouped = True
        child.group_track = group
        song.view.selected_track = child
        child_devices = list(child.devices)
        listener, echo = FakeDevice("Machine Listening"), FakeDevice("Echo")
        group.devices = [listener, echo]
        target, _ = self.group_load()
        device = self.execute("devices.inspect", dict(target, offset=0, limit=2))["devices"][0]
        params = {
            "source": {"kind": "track-device", "track": target, "device": {
                "index": 0, "expectedReference": device["reference"], "expectedName": device["name"],
            }},
            "destination": {"kind": "track", "track": target, "deviceIndex": 1},
        }
        self.assertTrue(self.execute("devices.find_position", params)["exact"])
        moved = self.execute("devices.move", params)
        self.assertEqual(moved["after"]["device"]["reference"], device["reference"])
        self.assertEqual(group.devices, [echo, listener])
        with self.assertRaises(ProtocolFailure) as stale:
            self.execute("devices.delete", {"source": params["source"]})
        self.assertEqual(stale.exception.code, "stale_reference")
        devices = self.execute("devices.inspect", dict(target, offset=0, limit=2))["devices"]
        source = {"kind": "track-device", "track": target, "device": {
            "index": 0, "expectedReference": devices[0]["reference"], "expectedName": echo.name,
        }}
        removed = self.execute("devices.delete", {"source": source})
        self.assertEqual(removed["remainingDeviceReferences"], [device["reference"]])
        self.assertEqual(group.devices, [listener])
        self.assertEqual(child.devices, child_devices)
        self.assertIs(song.view.selected_track, child)

    def test_group_load_rejects_instrument_and_detects_non_append(self):
        group = self.context.song.tracks[0]
        _, params = self.group_load("instruments", "operator")
        before = list(group.devices)
        with self.assertRaisesRegex(ProtocolFailure, "Audio Effects"):
            self.execute("browser.load_item", params)
        self.assertEqual(group.devices, before)
        _, params = self.group_load()
        self.context.song.view.select_device = mock.Mock()
        self.context.application.browser.load_item = lambda item: group.devices.insert(0, FakeDevice(item.name))
        with self.assertRaisesRegex(ProtocolFailure, "append"):
            self.execute("browser.load_item", params)

    def test_return_and_master_load_edit_move_delete_without_touching_selected_track(self):
        song = self.context.song
        selected = song.view.selected_track
        original = list(selected.devices)
        song.return_tracks = [FakeTrack("A Echo", midi=False)]
        song.master_track = FakeTrack("Master", midi=False)
        item = self.execute("browser.search", {"query": "echo", "roots": ["audio_effects"]})["items"][0]
        for kind, track in (("return", song.return_tracks[0]), ("master", song.master_track)):
            with self.subTest(kind=kind):
                summary = self.execute("tracks.inspect", {"action": "list", "trackKind": kind})["tracks"][0]
                target = {"kind": kind, "expectedReference": summary["reference"], "expectedName": summary["name"]}
                if kind != "master":
                    target["index"] = summary["index"]
                load = {**target, **{"expectedItem" + key.title(): item[key] for key in ("reference", "root", "path", "name", "uri")}}
                loaded = self.execute("browser.load_item", load)
                self.assertEqual(loaded["track"]["trackKind"], kind)
                self.assertIs(song.view.selected_track, selected)
                chain = self.execute("devices.inspect", dict(target, offset=0, limit=8))["devices"]
                added = chain[1]
                self.assertEqual(added, loaded["addedDevices"][0])
                self.assertEqual(added["trackReference"], summary["reference"])
                self.assertEqual(added["trackIndex"], summary["index"])
                self.assertEqual(added["trackKind"], kind)
                self.execute("session.inspect")
                device_target = dict(target, deviceIndex=1, expectedDeviceName=added["name"], expectedDeviceReference=added["reference"])
                self.execute("devices.set_enabled", dict(device_target, enabled=False))
                parameter = self.execute("devices.inspect_parameters", dict(device_target, offset=1, limit=1))["parameters"][0]
                self.execute("devices.set_parameter", dict(device_target, parameterIndex=1,
                             expectedParameterReference=parameter["reference"], expectedParameterName=parameter["name"], normalizedValue=0.75))
                self.assertEqual(track.devices[1].parameters[0].value, 0)
                self.assertEqual(track.devices[1].parameters[1].value, 0.75)
                identity = {"index": 1, "expectedReference": added["reference"], "expectedName": added["name"]}
                source = {"kind": "track-device", "track": target, "device": identity}
                wrong = dict(source, track=dict(target, kind="regular", index=0))
                with self.assertRaises(ProtocolFailure) as stale:
                    self.execute("devices.delete", {"source": wrong})
                self.assertEqual(stale.exception.code, "stale_reference")
                moved = self.execute("devices.move", {"source": source, "destination": {"kind": "track", "track": target, "deviceIndex": 0}})
                self.assertEqual(moved["after"]["track"]["kind"], kind)
                with self.assertRaises(ProtocolFailure) as stale:
                    self.execute("devices.delete", {"source": source})
                self.assertEqual(stale.exception.code, "stale_reference")
                source["device"] = dict(identity, index=0)
                removed = self.execute("devices.delete", {"source": source})
                self.assertEqual(removed["deleted"]["device"]["reference"], added["reference"])
                self.assertEqual(removed["remainingDeviceReferences"], [chain[0]["reference"]])
                self.assertFalse(removed["removedRackContents"])
                self.assertEqual(selected.devices, original)

    def test_deletion_rechecks_reordered_chain_and_preserves_same_named_neighbors(self):
        song = self.context.song
        track = song.tracks[0]
        rack = track.devices[0]
        chain = rack.chains[0]
        chain.devices = [FakeDevice("Echo"), FakeDevice("Echo"), FakeDevice("Machine Listening"), FakeDevice("Instrument Rack")]
        summary = self.execute("tracks.inspect", {"action": "list"})["tracks"][0]
        target = {"index": 0, "expectedReference": summary["reference"], "expectedName": summary["name"]}
        def identity(summary):
            return {"index": summary["index"], "expectedReference": summary["reference"], "expectedName": summary["name"]}
        rack_id = identity(self.execute("devices.inspect", dict(target, offset=0, limit=1))["devices"][0])
        rack_target = dict(target, deviceIndex=0, expectedDeviceReference=rack_id["expectedReference"], expectedDeviceName=rack.name)
        chain_id = identity(self.execute("devices.inspect_rack_chains", dict(rack_target, offset=0, limit=1))["chains"][0])
        chain_target = dict(rack_target, chainIndex=0, expectedChainReference=chain_id["expectedReference"], expectedChainName=chain.name)
        inventory = self.execute("devices.inspect_rack_chain_devices", dict(chain_target, offset=0, limit=4))["devices"]
        source = {"kind": "rack-chain-device", "track": target, "rack": rack_id, "chain": chain_id, "device": identity(inventory[1])}
        chain.devices[0], chain.devices[1] = chain.devices[1], chain.devices[0]
        unchanged = list(chain.devices)
        with self.assertRaises(ProtocolFailure) as stale:
            self.execute("devices.delete", {"source": source})
        self.assertEqual(stale.exception.code, "stale_reference")
        self.assertEqual(chain.devices, unchanged)
        source["device"]["index"] = 0
        deleted = self.execute("devices.delete", {"source": source})
        self.assertEqual(deleted["remainingDeviceReferences"], [inventory[i]["reference"] for i in (0, 2, 3)])
        self.assertEqual(chain.devices, unchanged[1:])
        source["device"] = dict(identity(inventory[2]), index=1)
        listener = self.execute("devices.delete", {"source": source})
        self.assertEqual(listener["remainingDeviceReferences"], [inventory[i]["reference"] for i in (0, 3)])
        source["device"] = dict(identity(inventory[3]), index=1)
        self.assertTrue(self.execute("devices.delete", {"source": source})["removedRackContents"])

    def test_listener_requires_audio_output_and_preserves_selected_track(self):
        track, selected = self.context.song.tracks[:2]
        self.context.song.view.selected_track = selected
        reference = str(uuid.uuid4())
        self.context._track_references = [(track, reference)]
        name = "Machine-Listening-Development"
        preset = FakeBrowserItem(name + ".amxd", "file:///listener.amxd", loadable=True)
        node = preset
        for folder in (name, "Max Audio Effect", "Audio Effects", "Presets"):
            node = FakeBrowserItem(folder, "query:" + folder, children=[node])
        self.context.application.browser.user_library.children = [node]
        item = self.execute("browser.search", {
            "query": name + ".amxd", "roots": ["user_library"], "maxNodes": 16,
            "maxResults": 1, "maxDepth": 6, "maxDurationMs": 100,
        })["items"][0]
        params = {
            "index": 0, "expectedName": track.name, "expectedReference": reference,
            "expectedItemReference": item["reference"], "expectedItemRoot": item["root"],
            "expectedItemPath": item["path"], "expectedItemName": item["name"],
            "expectedItemUri": item["uri"],
        }
        before = list(track.devices)
        track.has_audio_output = False
        with self.assertRaisesRegex(ProtocolFailure, "track with an instrument"):
            self.execute("browser.load_item", params)
        self.assertEqual(list(track.devices), before)
        track.has_audio_output = True
        nested_selection = FakeDevice("Selected rack child")
        selected.fold_state = True
        track.is_grouped = True
        track.group_track = selected
        track.view = mock.Mock(selected_device=nested_selection)
        self.context.song.view.select_device = mock.Mock(side_effect=lambda device: self.assertFalse(selected.fold_state))
        result = self.execute("browser.load_item", params)
        self.assertTrue(selected.fold_state)
        self.assertEqual(self.context.song.view.select_device.call_args_list, [
            mock.call(before[-1]), mock.call(nested_selection),
        ])
        self.assertEqual(result["addedDevices"][0]["index"], len(before))
        self.assertEqual(result["track"]["reference"], reference)
        self.assertIs(self.context.song.view.selected_track, selected)

        track.is_foldable = True
        track.devices = []
        result = self.execute("browser.load_item", params)
        self.assertEqual(result["addedDevices"][0]["index"], 0)
        self.assertEqual(result["track"]["reference"], reference)
        self.assertIs(self.context.song.view.selected_track, selected)

    def test_inspection_and_search_are_bounded_and_deterministic(self):
        roots = self.execute("browser.inspect_roots")
        instruments = next(
            root for root in roots["roots"] if root["root"] == "instruments"
        )
        page = self.execute(
            "browser.inspect_children",
            {
                "expectedItemReference": instruments["reference"],
                "expectedItemRoot": instruments["root"],
                "expectedItemPath": instruments["path"],
                "expectedItemName": instruments["name"],
                "expectedItemUri": instruments["uri"],
                "offset": 0,
                "limit": 1,
            },
        )
        self.assertEqual(page["total"], 1)
        self.assertEqual(page["items"][0]["name"], "Synths")

        first = self.execute(
            "browser.search",
            {
                "query": "operator",
                "roots": ["instruments"],
                "maxNodes": 8,
                "maxResults": 2,
                "maxDepth": 3,
                "maxDurationMs": 100,
            },
        )
        second = self.execute(
            "browser.search",
            {
                "query": "operator",
                "roots": ["instruments"],
                "maxNodes": 8,
                "maxResults": 2,
                "maxDepth": 3,
                "maxDurationMs": 100,
            },
        )
        self.assertEqual(first["visitedNodes"], 4)
        self.assertEqual(first["items"][0]["name"], "Operator")
        self.assertEqual(
            first["items"][0]["reference"],
            second["items"][0]["reference"],
        )

        limited = self.execute(
            "browser.search",
            {
                "query": "not-present",
                "roots": ["instruments"],
                "maxNodes": 1,
                "maxResults": 2,
                "maxDepth": 3,
                "maxDurationMs": 100,
            },
        )
        self.assertTrue(limited["truncated"])
        self.assertEqual(limited["stopReason"], "node_limit")
        shallow = self.execute(
            "browser.search",
            {
                "query": "operator",
                "roots": ["instruments"],
                "maxNodes": 8,
                "maxResults": 2,
                "maxDepth": 0,
                "maxDurationMs": 100,
            },
        )
        self.assertTrue(shallow["truncated"])
        self.assertEqual(shallow["stopReason"], "depth_limit")

    def test_loads_only_exact_built_in_items_to_exact_regular_track(self):
        track = self.context.song.tracks[0]
        track_reference = "00000000-0000-4000-8000-000000000001"
        self.context._track_references = [(track, track_reference)]
        item = self.execute(
            "browser.search",
            {
                "query": "operator",
                "roots": ["instruments"],
                "maxNodes": 8,
                "maxResults": 1,
                "maxDepth": 3,
                "maxDurationMs": 100,
            },
        )["items"][0]
        result = self.execute(
            "browser.load_item",
            {
                "index": 0,
                "expectedReference": track_reference,
                "expectedName": track.name,
                "expectedItemReference": item["reference"],
                "expectedItemRoot": item["root"],
                "expectedItemPath": item["path"],
                "expectedItemName": item["name"],
                "expectedItemUri": item["uri"],
            },
        )
        self.assertTrue(result["verified"])
        self.assertEqual(result["before"]["deviceCount"], 1)
        self.assertEqual(result["after"]["deviceCount"], 2)
        self.assertEqual(result["addedDevices"][0]["name"], "Operator")

    def test_accepts_equivalent_uri_encoding_for_exact_browser_item(self):
        track = self.context.song.tracks[0]
        track_reference = "00000000-0000-4000-8000-000000000001"
        self.context._track_references = [(track, track_reference)]
        auto_filter = FakeBrowserItem(
            "Auto Filter",
            "query:AudioFx#EQ%20&%20Filters:Auto%20Filter",
            children=[
                FakeBrowserItem(
                    "Clean Sweep.adv",
                    "ableton://audio-effects/auto-filter/clean-sweep",
                    loadable=True,
                )
            ],
            loadable=True,
            device=True,
            source="Core Library",
        )
        self.context.application.browser.audio_effects.children.append(
            auto_filter
        )
        item = self.execute(
            "browser.search",
            {
                "query": "auto filter",
                "roots": ["audio_effects"],
                "maxNodes": 8,
                "maxResults": 1,
                "maxDepth": 3,
                "maxDurationMs": 100,
            },
        )["items"][0]

        self.assertTrue(item["isNavigable"])
        self.assertTrue(item["isLoadableDevice"])
        result = self.execute(
            "browser.load_item",
            {
                "index": 0,
                "expectedReference": track_reference,
                "expectedName": track.name,
                "expectedItemReference": item["reference"],
                "expectedItemRoot": item["root"],
                "expectedItemPath": item["path"],
                "expectedItemName": item["name"],
                "expectedItemUri": (
                    "query:AudioFx#EQ %26 Filters:Auto Filter"
                ),
            },
        )

        self.assertTrue(result["verified"])
        self.assertEqual(result["addedDevices"][0]["name"], "Auto Filter")

    def test_rejects_html_rewritten_uri_before_loading_exact_browser_item(self):
        track = self.context.song.tracks[0]
        reference = "00000000-0000-4000-8000-000000000001"
        self.context._track_references = [(track, reference)]
        uri = "query:Sounds#Piano%20&%20Keys:FileId_24345"
        self.context.application.browser.sounds.children.append(
            FakeBrowserItem(
                "Childhood Home Piano.adg",
                uri,
                loadable=True,
                source="Core Library",
            )
        )
        item = self.execute(
            "browser.search",
            {"query": "childhood home piano", "roots": ["sounds"]},
        )["items"][0]
        params = {
            "index": 0,
            "expectedReference": reference,
            "expectedName": track.name,
            "expectedItemReference": item["reference"],
            "expectedItemRoot": item["root"],
            "expectedItemPath": item["path"],
            "expectedItemName": item["name"],
            "expectedItemUri": uri,
        }
        devices_before = list(track.devices)
        with mock.patch.object(
            self.context.application.browser, "load_item"
        ) as load:
            for rewritten in ("&amp;", "&#38;", "&amp;amp;"):
                with self.subTest(rewritten=rewritten):
                    with self.assertRaises(ProtocolFailure) as raised:
                        self.execute(
                            "browser.load_item",
                            dict(params, expectedItemUri=uri.replace("&", rewritten)),
                        )
                    self.assertEqual(raised.exception.code, "stale_reference")
                    self.assertEqual(raised.exception.details["actualUri"], uri)
            load.assert_not_called()
        self.assertEqual(list(track.devices), devices_before)
        result = self.execute("browser.load_item", params)
        self.assertTrue(result["verified"])
        self.assertEqual(result["item"]["uri"], uri)

    def test_rejects_materially_different_browser_uri(self):
        track = self.context.song.tracks[0]
        track_reference = "00000000-0000-4000-8000-000000000001"
        self.context._track_references = [(track, track_reference)]
        item = self.execute(
            "browser.search",
            {
                "query": "operator",
                "roots": ["instruments"],
                "maxNodes": 8,
                "maxResults": 1,
                "maxDepth": 3,
                "maxDurationMs": 100,
            },
        )["items"][0]
        params = {
            "index": 0,
            "expectedReference": track_reference,
            "expectedName": track.name,
            "expectedItemReference": item["reference"],
            "expectedItemRoot": item["root"],
            "expectedItemPath": item["path"],
            "expectedItemName": item["name"],
            "expectedItemUri": "ableton://instruments/analog",
        }

        with self.assertRaises(Exception) as raised:
            self.execute("browser.load_item", params)

        self.assertEqual(raised.exception.code, "stale_reference")
        self.assertEqual(
            raised.exception.details["expectedUri"],
            "ableton://instruments/analog",
        )
        self.assertEqual(
            raised.exception.details["actualUri"],
            "ableton://instruments/operator",
        )

    def test_rejects_external_plugins_and_stale_browser_paths(self):
        roots = self.execute("browser.inspect_roots")["roots"]
        plugins = next(root for root in roots if root["root"] == "plugins")
        plugins_item = self.context.application.browser.plugins
        plugins_item.children.append(
            FakeBrowserItem(
                "External Synth",
                "ableton://plugins/external-synth",
                loadable=True,
            )
        )
        child = self.execute(
            "browser.inspect_children",
            {
                "expectedItemReference": plugins["reference"],
                "expectedItemRoot": plugins["root"],
                "expectedItemPath": plugins["path"],
                "expectedItemName": plugins["name"],
                "expectedItemUri": plugins["uri"],
                "offset": 0,
                "limit": 1,
            },
        )["items"][0]
        track = self.context.song.tracks[0]
        track_reference = "00000000-0000-4000-8000-000000000001"
        self.context._track_references = [(track, track_reference)]
        params = {
            "index": 0,
            "expectedReference": track_reference,
            "expectedName": track.name,
            "expectedItemReference": child["reference"],
            "expectedItemRoot": child["root"],
            "expectedItemPath": child["path"],
            "expectedItemName": child["name"],
            "expectedItemUri": child["uri"],
        }
        with self.assertRaisesRegex(Exception, "Only trusted built-in device"):
            self.execute("browser.load_item", params)
        plugins_item.children[0].name = "Changed"
        with self.assertRaisesRegex(Exception, "path name changed"):
            self.execute("browser.load_item", params)

    def test_browser_reference_cache_is_bounded_and_prunes_old_items(self):
        browser = self.context.application.browser
        browser.instruments.children = [
            FakeBrowserItem(
                "Item {0}".format(index),
                "ableton://instruments/item-{0}".format(index),
                loadable=True,
            )
            for index in range(520)
        ]
        bounded = self.execute(
            "browser.search",
            {
                "query": "not-present",
                "roots": ["instruments"],
                "maxNodes": 8,
                "maxResults": 4,
                "maxDepth": 2,
                "maxDurationMs": 100,
            },
        )
        self.assertEqual(bounded["visitedNodes"], 8)
        self.assertTrue(bounded["truncated"])
        self.assertEqual(bounded["stopReason"], "node_limit")
        roots = self.execute("browser.inspect_roots")["roots"]
        instruments = next(
            root for root in roots if root["root"] == "instruments"
        )
        first_reference = None
        for offset in range(0, 520, 64):
            page = self.execute(
                "browser.inspect_children",
                {
                    "expectedItemReference": instruments["reference"],
                    "expectedItemRoot": instruments["root"],
                    "expectedItemPath": instruments["path"],
                    "expectedItemName": instruments["name"],
                    "expectedItemUri": instruments["uri"],
                    "offset": offset,
                    "limit": 64,
                },
            )
            if offset == 0:
                first_reference = page["items"][0]["reference"]
        self.assertLessEqual(
            len(self.context._browser_reference_cache), 512
        )
        first_again = self.execute(
            "browser.inspect_children",
            {
                "expectedItemReference": instruments["reference"],
                "expectedItemRoot": instruments["root"],
                "expectedItemPath": instruments["path"],
                "expectedItemName": instruments["name"],
                "expectedItemUri": instruments["uri"],
                "offset": 0,
                "limit": 1,
            },
        )["items"][0]
        self.assertNotEqual(first_again["reference"], first_reference)

    def test_surfaces_indeterminate_load_after_partial_lom_failure(self):
        track = self.context.song.tracks[0]
        track_reference = "00000000-0000-4000-8000-000000000001"
        self.context._track_references = [(track, track_reference)]
        item = self.execute(
            "browser.search",
            {
                "query": "operator",
                "roots": ["instruments"],
                "maxNodes": 8,
                "maxResults": 1,
                "maxDepth": 3,
                "maxDurationMs": 100,
            },
        )["items"][0]
        self.context.application.browser.fail_after_load = True
        params = {
            "index": 0,
            "expectedReference": track_reference,
            "expectedName": track.name,
            "expectedItemReference": item["reference"],
            "expectedItemRoot": item["root"],
            "expectedItemPath": item["path"],
            "expectedItemName": item["name"],
            "expectedItemUri": item["uri"],
        }
        with self.assertRaises(Exception) as raised:
            self.execute("browser.load_item", params)
        self.assertEqual(raised.exception.code, "lom_error")
        self.assertEqual(
            raised.exception.details["outcome"], "indeterminate"
        )
        self.assertEqual(raised.exception.details["before"]["deviceCount"], 1)
        self.assertEqual(raised.exception.details["after"]["deviceCount"], 2)

    def test_rejects_active_hotswap_and_incompatible_track(self):
        item = self.execute(
            "browser.search",
            {
                "query": "operator",
                "roots": ["instruments"],
                "maxNodes": 8,
                "maxResults": 1,
                "maxDepth": 3,
                "maxDurationMs": 100,
            },
        )["items"][0]
        track = self.context.song.tracks[0]
        track_reference = "00000000-0000-4000-8000-000000000001"
        self.context._track_references = [(track, track_reference)]
        params = {
            "index": 0,
            "expectedReference": track_reference,
            "expectedName": track.name,
            "expectedItemReference": item["reference"],
            "expectedItemRoot": item["root"],
            "expectedItemPath": item["path"],
            "expectedItemName": item["name"],
            "expectedItemUri": item["uri"],
        }
        self.context.application.browser.hotswap_target = object()
        with self.assertRaisesRegex(Exception, "hotswap"):
            self.execute("browser.load_item", params)
        self.context.application.browser.hotswap_target = None
        track.has_midi_input = False
        with self.assertRaisesRegex(Exception, "requires a MIDI track"):
            self.execute("browser.load_item", params)

    def test_virtual_container_reports_navigable_without_is_folder(self):
        # Live 11 Browser items like Drums can report is_folder=False while
        # still exposing children; navigability must fall back to a safe,
        # bounded children probe.
        roots = self.execute("browser.inspect_roots")["roots"]
        drums = next(root for root in roots if root["root"] == "drums")
        self.assertFalse(drums["isFolder"])
        self.assertTrue(drums["isNavigable"])
        children = self.execute(
            "browser.inspect_children",
            {
                "expectedItemReference": drums["reference"],
                "expectedItemRoot": drums["root"],
                "expectedItemPath": drums["path"],
                "expectedItemName": drums["name"],
                "expectedItemUri": drums["uri"],
                "offset": 0,
                "limit": 8,
            },
        )
        names = [item["name"] for item in children["items"]]
        self.assertIn("808 Core Kit.adg", names)
        self.assertIn("808 Kick.wav", names)

    def test_search_traverses_virtual_containers_within_bounds(self):
        found = self.execute(
            "browser.search",
            {
                "query": "808",
                "roots": ["drums"],
                "maxNodes": 8,
                "maxResults": 5,
                "maxDepth": 3,
                "maxDurationMs": 100,
            },
        )
        names = [item["name"] for item in found["items"]]
        self.assertIn("808 Core Kit.adg", names)
        self.assertIn("808 Kick.wav", names)
        self.assertEqual(found["stopReason"], "complete")

        bounded = self.execute(
            "browser.search",
            {
                "query": "808",
                "roots": ["drums"],
                "maxNodes": 1,
                "maxResults": 5,
                "maxDepth": 3,
                "maxDurationMs": 100,
            },
        )
        self.assertTrue(bounded["truncated"])
        self.assertEqual(bounded["stopReason"], "node_limit")

    def test_search_prioritizes_query_matching_categories_and_loadable_results(
        self,
    ):
        sounds = self.context.application.browser.sounds
        sounds.children = [
            FakeBrowserItem(
                "Ambient",
                "ableton://sounds/ambient",
                [
                    FakeBrowserItem(
                        "Piano Texture.wav",
                        "ableton://sounds/ambient/piano-texture",
                        loadable=True,
                    )
                ],
                folder=True,
            ),
            FakeBrowserItem(
                "Piano & Keys",
                "ableton://sounds/piano",
                [
                    FakeBrowserItem(
                        "Grand Piano.adg",
                        "ableton://sounds/piano/grand",
                        loadable=True,
                        source="Core Library",
                    ),
                    FakeBrowserItem(
                        "Soft Piano.adg",
                        "ableton://sounds/piano/soft",
                        loadable=True,
                        source="Core Library",
                    ),
                ],
                folder=True,
            ),
        ]

        found = self.execute(
            "browser.search",
            {
                "query": "piano",
                "roots": ["sounds"],
                "maxNodes": 8,
                "maxResults": 5,
                "maxDepth": 3,
                "maxDurationMs": 100,
            },
        )

        names = [item["name"] for item in found["items"]]
        self.assertEqual(names[0], "Grand Piano.adg")
        self.assertIn("Soft Piano.adg", names)
        self.assertLess(
            names.index("Soft Piano.adg"),
            names.index("Piano Texture.wav"),
        )

    def test_search_finds_late_children_with_the_strongest_token_overlap(self):
        bass_children = [
            FakeBrowserItem(
                "Bass {0}.adv".format(index),
                "ableton://sounds/bass/{0}".format(index),
                loadable=True,
                source="Core Library",
            )
            for index in range(20)
        ]
        bass_children.append(
            FakeBrowserItem(
                "Upright Bass.adv",
                "ableton://sounds/bass/upright",
                loadable=True,
                source="Core Library",
            )
        )
        self.context.application.browser.sounds.children = [
            FakeBrowserItem(
                "Bass",
                "ableton://sounds/bass",
                bass_children,
                folder=True,
            )
        ]

        found = self.execute(
            "browser.search",
            {
                "query": "upright bass",
                "roots": ["sounds"],
                "maxNodes": 8,
                "maxResults": 5,
                "maxDepth": 3,
                "maxDurationMs": 100,
            },
        )

        self.assertEqual(found["items"][0]["name"], "Upright Bass.adv")

    def test_throwing_children_descriptors_are_handled_safely(self):
        # A throwing `children` property/`iter_children` method must be
        # treated as bounded "no further children" rather than crashing
        # inspection or search.
        class ThrowingChildrenItem(object):
            def __init__(self, name, uri):
                self.name = name
                self.uri = uri
                self.is_folder = False
                self.is_loadable = False
                self.is_device = False
                self.source = ""

            @property
            def children(self):
                raise RuntimeError("children descriptor exploded")

        class ThrowingIterChildrenItem(object):
            def __init__(self, name, uri):
                self.name = name
                self.uri = uri
                self.is_folder = False
                self.is_loadable = False
                self.is_device = False
                self.source = ""

            def iter_children(self):
                raise RuntimeError("iter_children exploded")

        instruments = self.context.application.browser.instruments
        synths_folder = instruments.children[0]
        synths_folder.children.append(
            ThrowingChildrenItem(
                "Broken Children", "ableton://instruments/broken-children"
            )
        )
        synths_folder.children.append(
            ThrowingIterChildrenItem(
                "Broken Iterator", "ableton://instruments/broken-iterator"
            )
        )

        roots = self.execute("browser.inspect_roots")["roots"]
        instruments_root = next(
            root for root in roots if root["root"] == "instruments"
        )
        synths_page = self.execute(
            "browser.inspect_children",
            {
                "expectedItemReference": instruments_root["reference"],
                "expectedItemRoot": instruments_root["root"],
                "expectedItemPath": instruments_root["path"],
                "expectedItemName": instruments_root["name"],
                "expectedItemUri": instruments_root["uri"],
                "offset": 0,
                "limit": 1,
            },
        )["items"][0]
        children = self.execute(
            "browser.inspect_children",
            {
                "expectedItemReference": synths_page["reference"],
                "expectedItemRoot": synths_page["root"],
                "expectedItemPath": synths_page["path"],
                "expectedItemName": synths_page["name"],
                "expectedItemUri": synths_page["uri"],
                "offset": 0,
                "limit": 8,
            },
        )
        by_name = dict(
            (item["name"], item) for item in children["items"]
        )
        self.assertFalse(by_name["Broken Children"]["isNavigable"])
        self.assertFalse(by_name["Broken Iterator"]["isNavigable"])

        found = self.execute(
            "browser.search",
            {
                "query": "broken",
                "roots": ["instruments"],
                "maxNodes": 32,
                "maxResults": 5,
                "maxDepth": 3,
                "maxDurationMs": 100,
            },
        )
        names = [item["name"] for item in found["items"]]
        self.assertIn("Broken Children", names)
        self.assertIn("Broken Iterator", names)
        self.assertEqual(found["stopReason"], "complete")

    def test_loads_device_presets_from_drums_packs_and_user_library_roots(
        self,
    ):
        track = self.context.song.tracks[0]
        track_reference = "00000000-0000-4000-8000-000000000001"
        self.context._track_references = [(track, track_reference)]
        cases = (
            ("drums", "808", "808 Core Kit.adg"),
            ("packs", "warm", "Warm Pad.adg"),
            ("user_library", "bass", "My Bass.adv"),
        )
        for root, query, item_name in cases:
            before_device_count = len(track.devices)
            found = self.execute(
                "browser.search",
                {
                    "query": query,
                    "roots": [root],
                    "maxNodes": 8,
                    "maxResults": 5,
                    "maxDepth": 3,
                    "maxDurationMs": 100,
                },
            )
            item = next(
                candidate
                for candidate in found["items"]
                if candidate["name"] == item_name
            )
            self.assertTrue(item["isLoadableDevice"])
            result = self.execute(
                "browser.load_item",
                {
                    "index": 0,
                    "expectedReference": track_reference,
                    "expectedName": track.name,
                    "expectedItemReference": item["reference"],
                    "expectedItemRoot": item["root"],
                    "expectedItemPath": item["path"],
                    "expectedItemName": item["name"],
                    "expectedItemUri": item["uri"],
                },
            )
            self.assertTrue(result["verified"])
            self.assertEqual(len(track.devices), before_device_count + 1)
            self.assertEqual(
                result["addedDevices"][0]["name"], item_name
            )
            self.assertEqual(result["mutationMode"], "added")

    def test_verifies_preset_loaded_by_reconfiguring_existing_device(self):
        track = self.context.song.tracks[0]
        track.devices = [FakeDevice("Drum Rack")]
        track_reference = "00000000-0000-4000-8000-000000000001"
        self.context._track_references = [(track, track_reference)]
        found = self.execute(
            "browser.search",
            {
                "query": "808",
                "roots": ["drums"],
                "maxNodes": 8,
                "maxResults": 5,
                "maxDepth": 3,
                "maxDurationMs": 100,
            },
        )
        item = next(
            candidate
            for candidate in found["items"]
            if candidate["name"] == "808 Core Kit.adg"
        )

        def reconfigure(_item):
            track.devices[0].name = "808 Core Kit"

        self.context.application.browser.load_item = reconfigure
        result = self.execute(
            "browser.load_item",
            {
                "index": 0,
                "expectedReference": track_reference,
                "expectedName": track.name,
                "expectedItemReference": item["reference"],
                "expectedItemRoot": item["root"],
                "expectedItemPath": item["path"],
                "expectedItemName": item["name"],
                "expectedItemUri": item["uri"],
            },
        )

        self.assertTrue(result["verified"])
        self.assertEqual(result["mutationMode"], "reconfigured")
        self.assertEqual(result["addedDevices"], [])
        self.assertEqual(
            result["reconfiguredDevices"][0]["name"], "808 Core Kit"
        )

    def test_rejects_unsupported_categories_before_mutation(self):
        track = self.context.song.tracks[0]
        track_reference = "00000000-0000-4000-8000-000000000001"
        self.context._track_references = [(track, track_reference)]
        cases = (
            ("drums", "808 Kick", "808 Kick.wav"),
            ("user_library", "Recorded", "Recorded Loop.wav"),
        )
        for root, query, item_name in cases:
            before_device_count = len(track.devices)
            found = self.execute(
                "browser.search",
                {
                    "query": query,
                    "roots": [root],
                    "maxNodes": 8,
                    "maxResults": 5,
                    "maxDepth": 3,
                    "maxDurationMs": 100,
                },
            )
            item = next(
                candidate
                for candidate in found["items"]
                if candidate["name"] == item_name
            )
            self.assertFalse(item["isLoadableDevice"])
            params = {
                "index": 0,
                "expectedReference": track_reference,
                "expectedName": track.name,
                "expectedItemReference": item["reference"],
                "expectedItemRoot": item["root"],
                "expectedItemPath": item["path"],
                "expectedItemName": item["name"],
                "expectedItemUri": item["uri"],
            }
            with self.assertRaisesRegex(
                Exception, "Only trusted built-in device"
            ):
                self.execute("browser.load_item", params)
            self.assertEqual(len(track.devices), before_device_count)

        # The Drums root itself is a navigable virtual container, not an
        # individually loadable device or preset.
        roots = self.execute("browser.inspect_roots")["roots"]
        drums = next(root for root in roots if root["root"] == "drums")
        self.assertFalse(drums["isLoadableDevice"])
        params = {
            "index": 0,
            "expectedReference": track_reference,
            "expectedName": track.name,
            "expectedItemReference": drums["reference"],
            "expectedItemRoot": drums["root"],
            "expectedItemPath": drums["path"],
            "expectedItemName": drums["name"],
            "expectedItemUri": drums["uri"],
        }
        with self.assertRaisesRegex(
            Exception, "Only trusted built-in device"
        ):
            self.execute("browser.load_item", params)


class CapabilityAndTokenTests(unittest.TestCase):
    def test_lom_object_comparison_supports_equivalent_proxy_wrappers(self):
        class LomProxy(object):
            def __init__(self, pointer):
                self.pointer = pointer

            def __eq__(self, other):
                return (
                    isinstance(other, LomProxy)
                    and self.pointer == other.pointer
                )

        self.assertTrue(_same_lom_object(LomProxy(42), LomProxy(42)))
        self.assertFalse(_same_lom_object(LomProxy(42), LomProxy(43)))
        self.assertTrue(
            _same_cue_point(
                FakeCuePoint(32.0, "Before"),
                FakeCuePoint(32.0, "After"),
            )
        )

    def test_capabilities_reflect_registry(self):
        registry = CommandRegistry()
        register_system_commands(registry)
        document = build_capability_document(
            FakeApplication(),
            FakeSong(),
            registry,
            note_editing_supported=True,
        )
        for name in ("listening.start_playback", "listening.stop_playback"):
            self.assertFalse(document["capabilities"][name])
            self.assertEqual(document["capabilityDetails"][name]["evidence"], "unavailable")
            self.assertTrue(document["capabilityDetails"][name]["limitations"])

        self.assertEqual(document["liveVersion"], "11.3-test")
        self.assertEqual(document["liveSetName"], "Example")
        self.assertTrue(document["saved"])
        self.assertEqual(
            document["liveSetId"],
            hashlib.sha256(b"/tmp/example.als").hexdigest()[:24],
        )
        self.assertNotIn("liveProjectId", document)
        self.assertEqual(
            document["diagnostics"][0]["code"], "live_project_not_found"
        )
        self.assertTrue(document["capabilities"]["session.inspect"])
        self.assertTrue(
            document["capabilities"]["arrangement.create_midi_clip"]
        )
        self.assertTrue(document["capabilities"]["clips.launch"])
        self.assertTrue(document["capabilities"]["clips.duplicate"])
        self.assertTrue(document["capabilities"]["clips.delete"])
        self.assertTrue(document["capabilities"]["clips.set_properties"])
        self.assertTrue(
            document["capabilities"]["transport.inspect_arrangement"]
        )
        self.assertTrue(
            document["capabilities"]["transport.set_arrangement_loop"]
        )
        self.assertTrue(
            document["capabilities"]["transport.create_cue_point"]
        )
        self.assertTrue(
            document["capabilities"]["transport.delete_cue_point"]
        )
        self.assertTrue(
            document["capabilities"]["devices.inspect_rack_chains"]
        )
        self.assertTrue(
            document["capabilities"]["devices.inspect_rack_chain_devices"]
        )
        self.assertTrue(
            document["capabilities"]["devices.inspect_drum_rack_pads"]
        )
        self.assertTrue(
            document["capabilities"]["devices.inspect_drum_pad_chains"]
        )
        self.assertTrue(
            document["capabilities"][
                "devices.inspect_drum_pad_chain_devices"
            ]
        )
        self.assertTrue(document["capabilities"]["devices.find_position"])
        self.assertTrue(document["capabilities"]["devices.move"])
        self.assertTrue(
            document["capabilities"]["devices.inspect_chain_mixer"]
        )
        self.assertTrue(
            document["capabilities"]["devices.set_chain_properties"]
        )
        self.assertTrue(
            document["capabilities"]["devices.set_chain_mixer"]
        )
        self.assertNotIn(
            "devices.create_chain", document["capabilities"]
        )
        self.assertNotIn(
            "devices.insert_native", document["capabilities"]
        )
        self.assertNotIn(
            "devices.delete_chain", document["capabilities"]
        )
        self.assertNotIn(
            "devices.reorder_chain", document["capabilities"]
        )
        self.assertTrue(document["capabilities"]["browser.inspect_roots"])
        self.assertTrue(document["capabilities"]["browser.inspect_children"])
        self.assertTrue(document["capabilities"]["browser.search"])
        self.assertTrue(document["capabilities"]["browser.load_item"])
        self.assertEqual(len(document["liveSetId"]), 24)

        legacy_transport_song = FakeSong()
        del legacy_transport_song.cue_points
        del legacy_transport_song._loop_length
        legacy_transport_document = build_capability_document(
            FakeApplication(),
            legacy_transport_song,
            registry,
            note_editing_supported=True,
        )
        self.assertFalse(
            legacy_transport_document["capabilities"][
                "transport.inspect_arrangement"
            ]
        )
        self.assertFalse(
            legacy_transport_document["capabilities"][
                "transport.set_arrangement_loop"
            ]
        )
        self.assertFalse(
            legacy_transport_document["capabilities"][
                "transport.create_cue_point"
            ]
        )
        self.assertFalse(
            legacy_transport_document["capabilities"][
                "transport.delete_cue_point"
            ]
        )

        legacy_song = FakeSong()
        legacy_song.tracks = [object()]
        legacy_document = build_capability_document(
            FakeApplication(),
            legacy_song,
            registry,
            note_editing_supported=False,
        )
        self.assertFalse(
            legacy_document["capabilities"]["arrangement.create_midi_clip"]
        )
        self.assertFalse(
            legacy_document["capabilities"]["arrangement.inspect"]
        )
        self.assertFalse(
            legacy_document["capabilities"]["arrangement.delete_clip"]
        )
        self.assertFalse(
            legacy_document["capabilities"]["arrangement.replace_notes"]
        )
        self.assertFalse(
            legacy_document["capabilities"]["arrangement.duplicate_clip"]
        )
        self.assertFalse(
            legacy_document["capabilities"][
                "arrangement.set_clip_properties"
            ]
        )
        self.assertFalse(legacy_document["capabilities"]["clips.launch"])
        self.assertFalse(legacy_document["capabilities"]["clips.duplicate"])
        self.assertFalse(legacy_document["capabilities"]["clips.delete"])
        self.assertFalse(
            legacy_document["capabilities"]["clips.set_properties"]
        )
        missing_move_document = build_capability_document(
            FakeApplication(),
            type("Song", (), {"tracks": [], "name": "Test"})(),
            registry,
            note_editing_supported=True,
        )
        self.assertFalse(
            missing_move_document["capabilities"]["devices.find_position"]
        )
        self.assertFalse(
            missing_move_document["capabilities"]["devices.move"]
        )

        limited_chain_song = FakeSong()
        limited_chain_song.tracks[0].devices[0] = FakeDevice("Drum Rack")
        for limited_track in limited_chain_song.tracks:
            for limited_rack in limited_track.devices:
                for limited_chain in limited_rack.chains:
                    del limited_chain.color_index
                    limited_chain.mixer_device = None
        limited_chain_document = build_capability_document(
            FakeApplication(),
            limited_chain_song,
            registry,
            note_editing_supported=True,
        )
        self.assertFalse(
            limited_chain_document["capabilities"][
                "devices.inspect_chain_mixer"
            ]
        )
        self.assertFalse(
            limited_chain_document["capabilities"][
                "devices.set_chain_properties"
            ]
        )
        self.assertFalse(
            limited_chain_document["capabilities"][
                "devices.set_chain_mixer"
            ]
        )

        class InspectOnlyTrack(object):
            arrangement_clips = []

        inspect_document = build_capability_document(
            FakeApplication(),
            type("Song", (), {"tracks": [InspectOnlyTrack()], "name": "Test"})(),
            registry,
            note_editing_supported=False,
        )
        self.assertTrue(
            inspect_document["capabilities"]["arrangement.inspect"]
        )
        self.assertFalse(
            inspect_document["capabilities"]["arrangement.create_midi_clip"]
        )
        self.assertFalse(
            inspect_document["capabilities"]["arrangement.delete_clip"]
        )
        self.assertFalse(
            inspect_document["capabilities"]["arrangement.replace_notes"]
        )
        self.assertFalse(
            inspect_document["capabilities"]["arrangement.duplicate_clip"]
        )
        self.assertTrue(
            inspect_document["capabilities"][
                "arrangement.set_clip_properties"
            ]
        )

        empty_document = build_capability_document(
            FakeApplication(),
            type("Song", (), {"tracks": [], "name": "Empty"})(),
            registry,
            note_editing_supported=False,
        )
        self.assertTrue(
            empty_document["capabilities"]["arrangement.inspect"]
        )

        class BrowserlessApplication(object):
            def get_version_string(self):
                return "11-test"

        browserless_document = build_capability_document(
            BrowserlessApplication(),
            FakeSong(),
            registry,
            note_editing_supported=True,
        )
        self.assertFalse(
            browserless_document["capabilities"]["browser.inspect_roots"]
        )
        self.assertFalse(
            browserless_document["capabilities"]["browser.load_item"]
        )

        class LiveElevenGroupTrack(object):
            @property
            def arrangement_clips(self):
                raise RuntimeError(
                    "Master, Group and Return Tracks have no arrangement clips"
                )

        live_eleven_song = FakeSong()
        live_eleven_song.tracks = [
            LiveElevenGroupTrack(),
            FakeTrack("MIDI", midi=True),
        ]
        live_eleven_document = build_capability_document(
            FakeApplication(),
            live_eleven_song,
            registry,
            note_editing_supported=True,
        )
        self.assertTrue(
            live_eleven_document["capabilities"][
                "arrangement.create_midi_clip"
            ]
        )

    def test_live_identity_is_dynamic_for_saved_and_unsaved_sets(self):
        registry = CommandRegistry()
        register_system_commands(registry)
        command = registry.get("live_set.get_identity")
        song = FakeSong()
        context = type("Context", (), {"song": song})()

        saved = command.execute(context, {})
        self.assertEqual(saved["liveSetName"], "Example")
        self.assertTrue(saved["saved"])
        self.assertEqual(
            saved["liveSetId"],
            hashlib.sha256(b"/tmp/example.als").hexdigest()[:24],
        )
        self.assertEqual(saved["diagnostics"][0]["code"], "live_project_not_found")
        self.assertNotIn("liveProjectId", saved)
        self.assertLessEqual(
            len(saved["diagnostics"][0]["message"]), 256
        )

        song.file_path = ""
        song.name = "Untitled Session"
        unsaved = command.execute(context, {})
        self.assertEqual(unsaved["liveSetName"], "Untitled Session")
        self.assertFalse(unsaved["saved"])
        self.assertEqual(unsaved["diagnostics"], [])
        renamed_identity = command.execute(context, {})
        self.assertEqual(renamed_identity["liveSetId"], unsaved["liveSetId"])
        other_unsaved = build_live_identity(
            type("Song", (), {"file_path": "", "name": "Untitled Session"})()
        )
        self.assertNotEqual(other_unsaved["liveSetId"], unsaved["liveSetId"])
        self.assertNotEqual(unsaved["liveSetId"], saved["liveSetId"])

        song.file_path = "/projects/Saved As.als"
        saved_as = command.execute(context, {})
        self.assertTrue(saved_as["saved"])
        self.assertEqual(
            saved_as["liveSetId"],
            hashlib.sha256(b"/projects/Saved As.als").hexdigest()[:24],
        )

    def test_live_identity_detects_nearest_live_project_ancestor(self):
        song = FakeSong()
        song.file_path = "/Music/Album/Sets/Nested/Example.als"

        def marker_exists(path):
            return path in (
                "/Music/Album/Ableton Project Info",
                "/Music/Ableton Project Info",
            )

        with mock.patch(
            "AbletonAgent.identity.os.path.isdir", side_effect=marker_exists
        ):
            identity = build_live_identity(song)

        self.assertEqual(identity["liveProjectName"], "Album")
        self.assertEqual(
            identity["liveProjectId"],
            hashlib.sha256(b"/Music/Album").hexdigest()[:24],
        )
        self.assertEqual(identity["diagnostics"], [])

    def test_token_is_created_once(self):
        with tempfile.TemporaryDirectory() as directory:
            first = load_or_create_token(directory)
            second = load_or_create_token(directory)

            self.assertEqual(first, second)
            self.assertEqual(len(first), 64)
            self.assertTrue(
                os.path.exists(os.path.join(directory, ".ableton-agent-token"))
            )


class ImmediateExecutor(object):
    def submit(self, incoming, callback):
        callback(success(incoming, {"pong": True}))


class ServerTests(unittest.TestCase):
    token = "server-test-token-that-is-at-least-thirty-two-chars"

    def setUp(self):
        self.server = RemoteScriptServer(
            ImmediateExecutor(),
            self.token,
            {
                "selectedProtocolVersion": PROTOCOL_VERSION,
                "liveVersion": "12.1-test",
                "remoteScriptVersion": "0.3.0",
                "liveSetId": "test-live-set",
                "liveSetName": "Test Set",
                "saved": False,
                "diagnostics": [],
                "capabilities": {"system.ping": True},
                "limits": {
                    "maxFrameBytes": 4 * 1024 * 1024,
                    "maxBatchItems": 128,
                },
            },
            port=0,
        )
        self.server.start()
        self.client = socket.create_connection(
            (LOOPBACK_HOST, self.server.port), timeout=1.0
        )
        self.client.settimeout(1.0)
        self.decoder = FrameDecoder()

    def tearDown(self):
        self.client.close()
        self.server.stop()

    def exchange(self, incoming):
        self.client.sendall(encode_frame(incoming))
        while True:
            messages = self.decoder.push(self.client.recv(65536))
            if messages:
                return messages[0]

    def test_requires_authenticated_hello_then_dispatches(self):
        hello = self.exchange(
            request(
                "system.hello",
                {
                    "authenticationToken": self.token,
                    "supportedProtocolVersions": [PROTOCOL_VERSION],
                    "appVersion": "test",
                    "eventSubscriptions": [],
                },
            )
        )
        ping = self.exchange(request("system.ping"))

        self.assertTrue(hello["ok"])
        self.assertEqual(hello["result"]["liveSetId"], "test-live-set")
        self.assertEqual(ping["result"], {"pong": True})

    def test_rejects_commands_before_authentication(self):
        response = self.exchange(request("system.ping"))

        self.assertFalse(response["ok"])
        self.assertEqual(response["error"]["code"], "authentication_failed")

    def test_rejects_incompatible_protocol_versions(self):
        self.assert_unsupported_version(1)

    def test_rejects_protocol_seven_before_session_covered_semantics(self):
        self.assert_unsupported_version(7)

    def test_rejects_protocol_eight_before_recursive_instrument_inspection(self):
        self.assert_unsupported_version(8)

    def assert_unsupported_version(self, version):
        response = self.exchange(
            request(
                "system.hello",
                {
                    "authenticationToken": self.token,
                    "supportedProtocolVersions": [version],
                    "appVersion": "test",
                    "eventSubscriptions": [],
                },
            )
        )

        self.assertFalse(response["ok"])
        self.assertEqual(
            response["error"]["code"], "protocol_version_unsupported"
        )

    def test_server_runs_on_background_thread(self):
        self.assertNotEqual(self.server._thread.ident, threading.current_thread().ident)

    def test_stop_releases_client_server_and_thread(self):
        self.server.stop()

        self.assertIsNone(self.server._thread)
        self.assertIsNone(self.server._client_socket)
        self.assertIsNone(self.server._server_socket)

    def test_publishes_only_subscribed_events_with_sequences(self):
        self.exchange(
            request(
                "system.hello",
                {
                    "authenticationToken": self.token,
                    "supportedProtocolVersions": [PROTOCOL_VERSION],
                    "appVersion": "test",
                    "eventSubscriptions": ["live_set.changed"],
                },
            )
        )

        self.assertFalse(
            self.server.publish_event("transport.tick", {"beat": 1}, 3)
        )
        self.assertTrue(
            self.server.publish_event(
                "live_set.changed", {"reason": "tempo"}, 4
            )
        )
        message = self.exchange(request("system.ping"))
        if message["kind"] == "response":
            messages = self.decoder.push(self.client.recv(65536))
            message = messages[0]

        self.assertEqual(message["kind"], "event")
        self.assertEqual(message["event"], "live_set.changed")
        self.assertEqual(message["sequence"], 0)
        self.assertEqual(message["projectRevision"], 4)

    def test_outbound_backpressure_resumes_exact_bytes_and_preserves_frame_order(self):
        server = RemoteScriptServer(ImmediateExecutor(), self.token, {})

        class BackpressuredClient(object):
            def __init__(self):
                self.wire = bytearray()
                self.calls = 0

            def sendall(self, payload):
                self.wire.extend(payload[:7])
                raise socket.timeout("controlled backpressure")

            def send(self, payload):
                self.calls += 1
                if self.calls == 2:
                    raise socket.timeout("controlled backpressure")
                count = min(len(payload), 65536 if self.calls > 2 else 7)
                self.wire.extend(payload[:count])
                return count

        first = success(request("system.ping"), {"payload": "x" * 200000})
        second = success(request("system.ping"), {"message": "second"})
        second["requestId"] += "-second"
        server._enqueue(first)
        server._enqueue(second)
        client = BackpressuredClient()
        self.assertTrue(server._flush_outbound(client))
        self.assertEqual(bytes(client.wire), encode_frame(first)[:7])
        self.assertEqual(server._outbound.unfinished_tasks, 2)
        self.assertTrue(server._flush_outbound(client))
        self.assertEqual(
            bytes(client.wire), encode_frame(first) + encode_frame(second)
        )
        self.assertEqual(FrameDecoder().push(bytes(client.wire)), [first, second])
        self.assertEqual(server._outbound.unfinished_tasks, 0)

    def test_outbound_partial_frame_never_crosses_client_generations(self):
        server = RemoteScriptServer(ImmediateExecutor(), self.token, {})

        class BlockedClient(object):
            def __init__(self):
                self.wire = bytearray()

            def sendall(self, _payload):
                raise socket.timeout("controlled backpressure")

            def send(self, payload):
                if self.wire:
                    raise socket.timeout("controlled backpressure")
                self.wire.extend(payload[:7])
                return 7

        class RecordingClient(object):
            def __init__(self):
                self.wire = bytearray()

            def send(self, payload):
                self.wire.extend(payload)
                return len(payload)

        server._enqueue({"message": "old"})
        self.assertTrue(server._flush_outbound(BlockedClient()))
        server._client_generation += 1
        current = {"message": "current"}
        server._enqueue(current)
        client = RecordingClient()
        self.assertTrue(server._flush_outbound(client))
        self.assertEqual(bytes(client.wire), encode_frame(current))
        self.assertEqual(server._outbound.unfinished_tasks, 0)

    def test_outbound_zero_write_fails_and_releases_pending_frame(self):
        messages = []
        server = RemoteScriptServer(
            ImmediateExecutor(), self.token, {}, logger=messages.append
        )

        class ClosedClient(object):
            def send(self, _payload):
                return 0

        server._enqueue({"message": "unsent"})
        self.assertFalse(server._flush_outbound(ClosedClient()))
        self.assertIsNone(server._pending_outbound)
        self.assertEqual(server._outbound.unfinished_tasks, 0)
        self.assertEqual(messages, ["Outbound socket closed during write"])

    def test_outbound_partial_frame_is_released_on_client_disconnect(self):
        server = RemoteScriptServer(
            ImmediateExecutor(), self.token, {},
            on_client_disconnect=lambda: server._stop_event.set(),
        )
        message = {"message": "cancelled"}

        class DisconnectingClient(object):
            wire = bytearray()
            closed = False

            def settimeout(self, _timeout):
                server._enqueue(message)

            def send(self, payload):
                if self.wire:
                    raise socket.timeout("controlled backpressure")
                self.wire.extend(payload[:7])
                return 7

            def recv(self, _size):
                return b""

            def close(self):
                self.closed = True

        client = DisconnectingClient()

        class ListeningSocket(object):
            def accept(self):
                return client, (LOOPBACK_HOST, 12345)

        server._server_socket = ListeningSocket()
        server._run()
        self.assertTrue(client.closed)
        self.assertEqual(bytes(client.wire), encode_frame(message)[:7])
        self.assertIsNone(server._pending_outbound)
        self.assertEqual(server._outbound.unfinished_tasks, 0)

    def test_outbound_invalid_frame_fails_explicitly_without_pending_work(self):
        messages = []
        server = RemoteScriptServer(
            ImmediateExecutor(), self.token, {}, logger=messages.append
        )
        server._enqueue({"message": object()})
        self.assertFalse(server._flush_outbound(None))
        self.assertIsNone(server._pending_outbound)
        self.assertEqual(server._outbound.unfinished_tasks, 0)
        self.assertEqual(messages, ["Outbound protocol frame encoding failed"])

    def test_outbound_oversized_frame_fails_before_socket_write(self):
        messages = []
        server = RemoteScriptServer(
            ImmediateExecutor(), self.token, {}, logger=messages.append
        )

        class UnusedClient(object):
            def send(self, _payload):
                raise AssertionError("Oversized frame must not reach the socket")

        server._enqueue({"message": "x" * (4 * 1024 * 1024)})
        self.assertFalse(server._flush_outbound(UnusedClient()))
        self.assertIsNone(server._pending_outbound)
        self.assertEqual(server._outbound.unfinished_tasks, 0)
        self.assertEqual(messages, ["Outbound protocol frame exceeds byte limit"])

    def test_send_failure_does_not_escape_outbound_flush(self):
        class FailingClient(object):
            def send(self, _payload):
                raise OSError("client disconnected")

        self.server._enqueue({"message": "will fail"})

        self.assertFalse(self.server._flush_outbound(FailingClient()))

    def test_drops_outbound_messages_from_an_old_client_generation(self):
        class RecordingClient(object):
            def __init__(self):
                self.payloads = []

            def send(self, payload):
                self.payloads.append(payload)
                return len(payload)

        client = RecordingClient()
        self.server._enqueue({"message": "old"}, self.server._client_generation)
        self.server._client_generation += 1

        self.assertTrue(self.server._flush_outbound(client))
        self.assertEqual(client.payloads, [])


if __name__ == "__main__":
    unittest.main()
