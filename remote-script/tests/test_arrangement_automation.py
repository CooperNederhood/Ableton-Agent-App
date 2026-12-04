import gzip
import os
import sys
import tempfile
import types
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from AbletonAgent import arrangement_automation as automation
from AbletonAgent.core_domain_commands import _track_reference
from AbletonAgent.errors import ProtocolFailure


class Clip(object):
    def __init__(self, name, start, end, envelope=None):
        self.name, self.start_time, self.end_time = name, start, end
        self.length = end - start
        self.looping, self.start_marker, self.end_marker = True, 0., end - start
        self.loop_start, self.loop_end, self.muted, self.color_index = 0., end - start, False, 3
        self.file_path, self.warping, self.gain, self.pitch_coarse, self.pitch_fine = "/a.wav", True, 1., 0, 0
        self.envelope = envelope

    def copy_at(self, time):
        clip = Clip(self.name, time, time + self.length, self.envelope)
        clip.end_marker, clip.loop_end = self.end_marker, self.loop_end
        return clip

    @property
    def length(self):
        return self.loop_end - self.loop_start if self.looping else self.end_marker - self.start_marker

    @length.setter
    def length(self, value):
        pass

    def automation_envelope(self, parameter):
        return self.envelope

    def create_automation_envelope(self, parameter):
        self.envelope = StepEnvelope(parameter)
        return self.envelope


class Parameter(object):
    def __init__(self, name, minimum, maximum):
        self.name, self.min, self.max = name, minimum, maximum


class Slot(object):
    def __init__(self, clip=None):
        self.clip = clip

    @property
    def has_clip(self):
        return self.clip is not None

    def delete_clip(self):
        self.clip = None

    def create_clip(self, length):
        self.clip = Clip("", 0., length)

    def create_audio_clip(self, path):
        self.clip = Clip("", 0., 2.)
        self.clip.path = path


class Track(object):
    def __init__(self, name, clips=()):
        self.name, self.arrangement_clips, self.is_foldable = name, list(clips), False
        self.has_midi_input = False
        self.mixer_device = types.SimpleNamespace(
            panning=Parameter("Track Panning", -1., 1.),
            volume=Parameter("Track Volume", 0., 1.),
            sends=[Parameter("A-Reverb", 0., 1.)])
        self.devices = [types.SimpleNamespace(name="Auto Filter", parameters=[
            Parameter("Device On", 0., 1.), Parameter("Frequency", 20., 135.)])]
        self.clip_slots, self.lane, self.song = [], [], None

    def duplicate_clip_to_arrangement(self, clip, time):
        if self.song is not None:
            self.song.current_song_time = time
        copy = clip.copy_at(time)
        if clip.envelope is not None:
            self.lane.append((time, copy.end_time))
            self.mixer_device.panning.automation_state = 1
        self.arrangement_clips = [c for c in self.arrangement_clips
            if c.end_time <= copy.start_time or c.start_time >= copy.end_time] + [copy]
        return copy

    def delete_clip(self, clip):
        self.arrangement_clips.remove(clip)


class StepEnvelope(object):
    """Like Live: a new envelope holds the current value, and at a jump reports the value before it."""

    def __init__(self, parameter, initial=-1.):
        self.parameter, self.initial, self.steps = parameter, initial, []

    def insert_step(self, time, duration, value):
        self.steps.append((time, duration, value))

    def value_at_time(self, time):
        values = [value for start, duration, value in self.steps if start < time <= start + duration]
        return values[-1] if values else self.initial


class Envelope(object):
    def __init__(self, length, start, end):
        self.length, self.start, self.end = length, start, end

    def value_at_time(self, time):
        return self.start + (self.end - self.start) * time / self.length


class WriteRampTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp()
        self.originals = [Clip("A", 56., 72.), Clip("B", 72., 88.), Clip("C", 100., 116.)]
        self.track = Track("Drums-audio", self.originals)
        self.other = Track("Other")
        self.song = types.SimpleNamespace(
            tracks=[self.other, self.track], is_playing=False, record_mode=False, current_song_time=72.,
            view=types.SimpleNamespace(selected_track=self.other, highlighted_clip_slot=None),
            undo_steps=[])
        self.song.begin_undo_step = lambda: self.song.undo_steps.append("begin")
        self.song.end_undo_step = lambda: self.song.undo_steps.append("end")
        self.song.delete_track = lambda index: self.song.tracks.pop(index)
        self.shown = []
        view = types.SimpleNamespace(is_view_visible=lambda name: False, show_view=self.shown.append)
        self.application = types.SimpleNamespace(view=view, browser=object())
        self.track.song = self.song
        self.context = types.SimpleNamespace(song=self.song, application=self.application, project_revision=1)
        self.params = dict(action="write-ramp", parameter=dict(kind="mixer", name="pan"),
            startBeat=64, endBeat=96, startValue=-0.5, endValue=0.5,
            track=dict(kind="regular", index=1, expectedName="Drums-audio",
                expectedReference=_track_reference(self.context, self.track, bounded=True)))
        self.device = dict(kind="device", deviceIndex=0, expectedDeviceReference="device-ref",
            expectedDeviceName="Auto Filter", parameterIndex=1,
            expectedParameterReference="parameter-ref", expectedParameterName="Frequency")

    def _load(self, context, track, kind, document):
        root = ET.fromstring(document)
        events = root.findall(".//ClipEnvelope/Automation/Events/FloatEvent")
        length = float(events[-1].get("Time"))
        carrier_track = Track(automation.CARRIER_NAME)
        carrier = Clip(automation.CARRIER_NAME, 0., length,
            Envelope(length, float(events[0].get("Value")), float(events[-1].get("Value"))))
        carrier_track.clip_slots = [types.SimpleNamespace(has_clip=True, clip=carrier)]
        self.song.tracks.append(carrier_track)
        self.carrier_track = carrier_track
        return carrier_track

    def test_carrier_document_encodes_exact_linear_ramp_and_absolute_silence(self):
        automation.prepare_carriers(self.folder)
        root = ET.fromstring(automation._carrier_document("audio", self.folder, "pan", 32., -0.5, 0.5))
        track = root.find("LiveSet/Tracks")[0]
        clip = track.find("DeviceChain/MainSequencer/ClipSlotList")[0].find("ClipSlot/Value")[0]
        pan_target = track.find("DeviceChain/Mixer/Pan/AutomationTarget").get("Id")
        envelope = clip.find("Envelopes/Envelopes/ClipEnvelope")
        self.assertEqual(envelope.find("EnvelopeTarget/PointeeId").get("Value"), pan_target)
        self.assertEqual(
            [(float(e.get("Time")), float(e.get("Value"))) for e in envelope.iter("FloatEvent")],
            [(-63072000., -0.5), (0., -0.5), (32., 0.5)])
        self.assertEqual(clip.find("Loop/LoopEnd").get("Value"), "32")
        reference = clip.find("SampleRef/FileRef")
        self.assertEqual(reference.find("Path").get("Value"), os.path.join(self.folder, "silence.wav"))
        self.assertEqual(reference.find("RelativePathType").get("Value"), "0")
        for kind in ("audio", "midi"):
            with gzip.open(os.path.join(self.folder, kind + ".alc")) as handle:
                root = ET.fromstring(handle.read())
            self.assertNotIn(b"{{", ET.tostring(root))
            mixer = root.find("LiveSet/Tracks")[0].find("DeviceChain/Mixer")
            for parameter, name in (("pan", "Pan"), ("volume", "Volume")):
                self.assertEqual(
                    automation.TEMPLATE_TARGETS[kind][parameter],
                    mixer.find(name + "/AutomationTarget").get("Id"))

    def test_validation_rejects_reversed_range_bad_parameter_and_non_regular_track(self):
        self.assertIsNone(automation.validate_write_ramp(self.params))
        self.assertIsNotNone(automation.validate_write_ramp(dict(self.params, endBeat=64)))
        self.assertIsNotNone(automation.validate_write_ramp(dict(self.params, parameter="pan")))
        self.assertIsNotNone(automation.validate_write_ramp(
            dict(self.params, parameter=dict(kind="send", sendIndex=0))))
        self.assertIsNone(automation.validate_write_ramp(dict(self.params, parameter=self.device)))
        self.assertIsNotNone(automation.validate_write_ramp(
            dict(self.params, track=dict(self.params["track"], kind="return"))))

    def test_ramp_steps_hit_both_endpoints_within_step_budget(self):
        steps = automation.ramp_steps(0., 32., 40., 120.)
        self.assertEqual(len(steps), 512)
        self.assertEqual((steps[0][0], steps[0][2]), (0., 40.))
        self.assertEqual(steps[-1][0] + steps[-1][1], 32.)
        self.assertEqual(steps[-1][2], 120.)
        self.assertEqual(len(automation.ramp_steps(0., 16384., 0., 1.)), automation.MAX_STEPS)
        self.assertEqual(len(automation.ramp_steps(0., .05, 0., 1.)), 2)

    def test_stamps_ramp_restores_clips_and_removes_carrier(self):
        expected = sorted(automation._clip_state(c) for c in self.originals)
        with patch.object(automation, "carrier_folder", return_value=self.folder), \
                patch.object(automation, "_load_carrier", side_effect=self._load):
            result = automation.execute_write_ramp(self.context, self.params)
        self.assertEqual(self.track.lane, [(64., 96.)])
        self.assertEqual(sorted(automation._clip_state(c) for c in self.track.arrangement_clips), expected)
        self.assertEqual(self.song.tracks, [self.other, self.track])
        self.assertEqual(self.song.undo_steps, ["begin", "end"])
        self.assertEqual(self.song.current_song_time, 72.)
        self.assertEqual(self.shown[-1], "Arranger")
        self.assertIs(self.song.view.selected_track, self.other)
        self.assertEqual([c["name"] for c in result["restoredClips"]], ["A", "B"])
        self.assertIn(self.originals[2], self.track.arrangement_clips)
        self.assertEqual(result["shape"], "line")

    def _duplicate(self, index):
        source = self.song.tracks[index]
        copy = Track(source.name, [clip.copy_at(clip.start_time) for clip in source.arrangement_clips])
        copy.has_midi_input = source.has_midi_input
        copy.clip_slots = [Slot(Clip("Session", 0., 4.))]
        self.song.tracks.insert(index + 1, copy)
        self.carrier_track = copy

    def _write_device_ramp(self, midi):
        self.track.has_midi_input = midi
        self.song.duplicate_track = self._duplicate
        with patch.object(automation, "carrier_folder", return_value=self.folder), \
                patch.object(automation, "_device_reference", return_value="device-ref"), \
                patch.object(automation, "_parameter_reference", return_value="parameter-ref"):
            return automation.execute_write_ramp(self.context, dict(
                self.params, parameter=self.device, startValue=40., endValue=120.))

    def test_device_ramp_steps_on_duplicated_track_and_removes_it(self):
        expected = sorted(automation._clip_state(c) for c in self.originals)
        result = self._write_device_ramp(midi=False)
        carrier = self.carrier_track.clip_slots[0].clip
        steps = carrier.envelope.steps
        self.assertIs(carrier.envelope.parameter, self.carrier_track.devices[0].parameters[1])
        self.assertEqual(carrier.path, os.path.join(self.folder, "silence.wav"))
        self.assertEqual((carrier.looping, carrier.loop_end, carrier.end_marker), (True, 32., 32.))
        self.assertEqual(len(steps), 512)
        self.assertEqual((steps[0][2], steps[-1][2]), (40., 120.))
        self.assertEqual(self.track.lane, [(64., 96.)])
        self.assertEqual(sorted(automation._clip_state(c) for c in self.track.arrangement_clips), expected)
        self.assertEqual(self.song.tracks, [self.other, self.track])
        self.assertEqual(self.song.current_song_time, 72.)
        self.assertEqual(result["shape"], "steps")

    def test_device_ramp_on_midi_track_uses_new_midi_clip(self):
        self._write_device_ramp(midi=True)
        carrier = self.carrier_track.clip_slots[0].clip
        self.assertFalse(hasattr(carrier, "path"))
        self.assertEqual(carrier.length, 32.)

    def test_stale_device_identity_refuses_before_editing(self):
        with patch.object(automation, "_device_reference", return_value="other"):
            with self.assertRaises(ProtocolFailure) as failure:
                automation.execute_write_ramp(self.context, dict(self.params, parameter=self.device))
        self.assertEqual(failure.exception.code, "stale_reference")
        self.assertEqual(self.song.tracks, [self.other, self.track])

    def test_every_listed_parameter_resolves_to_itself(self):
        listed = automation.automation_parameters(self.context, self.track)
        self.assertEqual([selector["kind"] for selector, _ in listed],
                         ["mixer", "mixer", "send", "device", "device"])
        for selector, parameter in listed:
            self.assertIs(automation.resolve_parameter(self.context, self.track, selector), parameter)

    def test_refuses_while_playing_without_touching_set(self):
        self.song.is_playing = True
        with self.assertRaises(ProtocolFailure) as failure:
            automation.execute_write_ramp(self.context, self.params)
        self.assertEqual(failure.exception.code, "conflict")
        self.assertEqual(self.track.arrangement_clips, self.originals)

    def test_wrong_carrier_is_removed_and_clips_untouched(self):
        def bad_load(context, track, kind, document):
            carrier_track = self._load(context, track, kind, document)
            carrier_track.clip_slots[0].clip.envelope = Envelope(32., 0., 0.)
            return carrier_track
        with patch.object(automation, "carrier_folder", return_value=self.folder), \
                patch.object(automation, "_load_carrier", side_effect=bad_load):
            with self.assertRaises(ProtocolFailure):
                automation.execute_write_ramp(self.context, self.params)
        self.assertEqual(self.track.arrangement_clips, self.originals)
        self.assertEqual(self.track.lane, [])
        self.assertEqual(self.song.tracks, [self.other, self.track])


if __name__ == "__main__":
    unittest.main()
