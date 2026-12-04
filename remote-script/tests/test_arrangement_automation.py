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

    def automation_envelope(self, parameter):
        return self.envelope


class Track(object):
    def __init__(self, name, clips=()):
        self.name, self.arrangement_clips, self.is_foldable = name, list(clips), False
        self.has_midi_input = False
        self.mixer_device = types.SimpleNamespace(
            panning=types.SimpleNamespace(min=-1., max=1., automation_state=0),
            volume=types.SimpleNamespace(min=0., max=1., automation_state=0))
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
        self.params = dict(action="write-ramp", view="arrangement", parameter="pan",
            startBeat=64, endBeat=96, startValue=-0.5, endValue=0.5,
            track=dict(kind="regular", index=1, expectedName="Drums-audio",
                expectedReference=_track_reference(self.context, self.track, bounded=True)))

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

    def test_validation_rejects_reversed_range_and_non_regular_track(self):
        self.assertIsNone(automation.validate_write_ramp(self.params))
        self.assertIsNotNone(automation.validate_write_ramp(dict(self.params, endBeat=64)))
        self.assertIsNotNone(automation.validate_write_ramp(dict(self.params, parameter="send")))
        self.assertIsNotNone(automation.validate_write_ramp(
            dict(self.params, track=dict(self.params["track"], kind="return"))))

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
        self.assertEqual(result["automationState"], 1)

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
