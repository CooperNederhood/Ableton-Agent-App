import copy
import gzip
import importlib.util
from pathlib import Path
import subprocess
import sys
import unittest
import xml.etree.ElementTree as ET


SCRIPT = Path(__file__).with_name("assert-arrangement-ramp.py")
FIXTURE = SCRIPT.parents[2] / "integration/fixtures/arrangement-long-form-listening/project.als"
spec = importlib.util.spec_from_file_location("arrangement_ramp", SCRIPT)
verifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verifier)


def inject(root, points, track_kind="AudioTrack", parameter="Pan"):
    track = root.find(f"LiveSet/Tracks/{track_kind}")
    target = track.find(f"DeviceChain/Mixer/{parameter}/AutomationTarget").attrib["Id"]
    # Use the Set's serialized Arrangement float envelope, including its view state.
    templates = root.findall("LiveSet/MasterTrack/AutomationEnvelopes/Envelopes/AutomationEnvelope")
    envelope = copy.deepcopy(next(e for e in templates if e.find("Automation/Events/FloatEvent") is not None))
    envelopes = track.find("AutomationEnvelopes/Envelopes")
    envelope.set("Id", str(len(envelopes)))
    envelope.find("EnvelopeTarget/PointeeId").set("Value", target)
    events = envelope.find("Automation/Events")
    events.clear()
    for i, (beat, value) in enumerate(points):
        ET.SubElement(events, "FloatEvent", Id=str(i), Time=str(beat), Value=str(value))
    envelopes.append(envelope)
    return events


RAMP = [(64, -0.5), (80, 0), (96, 0.5)]
GUARDED = [(64, 0)] + RAMP + [(96, 0)]


class PanRampTests(unittest.TestCase):
    def setUp(self):
        with gzip.open(FIXTURE) as source:
            self.before = ET.parse(source).getroot()
        self.after = copy.deepcopy(self.before)

    def test_unchanged_real_fixture_cli_fails(self):
        run = subprocess.run([sys.executable, SCRIPT, FIXTURE, FIXTURE],
                             capture_output=True, text=True)
        self.assertEqual(run.returncode, 1)
        self.assertIn("Missing Drums-audio Arrangement pan envelope", run.stderr)

    def test_new_lane(self):
        inject(self.after, [(-63072000, 0)] + GUARDED)
        verifier.verify(self.before, self.after)

    def test_two_points_and_one_sided_guards_change_outside_pan(self):
        for points in [[RAMP[0], RAMP[-1]], GUARDED[1:], GUARDED[:-1]]:
            with self.subTest(points=points):
                result = copy.deepcopy(self.before)
                inject(result, points)
                with self.assertRaisesRegex(ValueError, "Outside pan"):
                    verifier.verify(self.before, result)

    def test_existing_lane_spanning_both_boundaries(self):
        originals = [(32, -0.75), (128, 0.75)]
        inject(self.before, originals)
        events = inject(self.after, originals)
        # Preserve event IDs for the two original points.
        for i, (beat, value) in enumerate([(64, -0.25)] + RAMP + [(96, 0.25)], 1):
            events.insert(i, ET.Element("FloatEvent", Id=str(i+1), Time=str(beat), Value=str(value)))
        verifier.verify(self.before, self.after)

    def test_unsupported_curve_on_baseline(self):
        inject(self.before, [(32, 0), (128, 0)])[0].set("CurveControl1Y", "0.9")
        inject(self.after, GUARDED)
        with self.assertRaisesRegex(ValueError, "Unsupported curve"):
            verifier.verify(self.before, self.after)

    def test_wrong_parameter_or_track(self):
        for kind, parameter in [("AudioTrack", "Volume"), ("MidiTrack", "Pan")]:
            with self.subTest(kind=kind, parameter=parameter):
                result = copy.deepcopy(self.before)
                inject(result, RAMP, kind, parameter)
                with self.assertRaisesRegex(ValueError, "Missing Drums-audio"):
                    verifier.verify(self.before, result)

    def test_wrong_segment_or_nonlinearity(self):
        for points, reason in [
                ([(65, -0.46875), RAMP[-1]], "endpoints"),
                ([(64, 0.5), (96, -0.5)], "Nonlinear"),
                ([RAMP[0], (80, 0.3), RAMP[-1]], "Nonlinear"),
                (GUARDED + [(100, 0.5)], "surrounding")]:
            with self.subTest(points=points):
                result = copy.deepcopy(self.before)
                inject(result, points)
                with self.assertRaisesRegex(ValueError, reason):
                    verifier.verify(self.before, result)

    def test_curve_between_correct_endpoints(self):
        events = inject(self.after, [RAMP[0], RAMP[-1]])
        events[0].set("CurveControl1Y", "0.9")
        with self.assertRaisesRegex(ValueError, "curve"):
            verifier.verify(self.before, self.after)

    def existing_lane(self):
        inject(self.before, [(32, 0.2), (64, 0), (96, 0), (128, -0.1)])
        self.after = copy.deepcopy(self.before)
        edited = self.after.find("LiveSet/Tracks/AudioTrack/AutomationEnvelopes/Envelopes/"
                                 "AutomationEnvelope/Automation/Events")
        edited.insert(2, ET.Element("FloatEvent", Id="4", Time="64", Value="-0.5"))
        edited.insert(3, ET.Element("FloatEvent", Id="5", Time="96", Value="0.5"))
        return edited

    def test_replacing_only_existing_segment(self):
        self.existing_lane()
        verifier.verify(self.before, self.after)

    def test_surrounding_points_preserved_on_both_sides(self):
        edited = self.existing_lane()
        for i in [0, -1]:
            with self.subTest(index=i):
                original = edited[i].get("Value")
                edited[i].set("Value", "-0.9")
                with self.assertRaisesRegex(ValueError, "FloatEvent"):
                    verifier.verify(copy.deepcopy(self.before), copy.deepcopy(self.after))
                edited[i].set("Value", original)

    def test_other_lane_and_clip_contents(self):
        for path in ["LiveSet/MasterTrack/AutomationEnvelopes//FloatEvent",
                     "LiveSet/Tracks/AudioTrack/DeviceChain/MainSequencer/Sample/"
                     "ArrangerAutomation/Events/AudioClip/CurrentEnd"]:
            with self.subTest(path=path):
                result = copy.deepcopy(self.before)
                inject(result, GUARDED)
                result.find(path).set("Value", "123")
                with self.assertRaisesRegex(ValueError, "Unexpected XML change"):
                    verifier.verify(self.before, result)

    def test_live_save_bookkeeping_is_ignored_but_clip_placement_is_not(self):
        clip_path = "LiveSet/Tracks/AudioTrack/DeviceChain/MainSequencer/Sample/ArrangerAutomation/Events/AudioClip"
        result = copy.deepcopy(self.before)
        inject(result, GUARDED)
        clip = result.find(clip_path)
        clip.set("Id", "9999")
        reference = clip.find("SampleRef/FileRef")
        name = (reference.find("RelativePath").get("Value") or reference.find("Path").get("Value")).rsplit("/", 1)[-1]
        reference.find("RelativePath").set("Value", "")
        reference.find("Path").set("Value", "/moved/project/Samples/" + name)
        clip.find("SampleRef/LastModDate").set("Value", "1")
        for selected in result.iter("IsContentSelectedInDocument"):
            selected.set("Value", "false" if selected.get("Value") == "true" else "true")
        verifier.verify(self.before, result)
        reference.find("Path").set("Value", "/moved/project/Samples/other.aif")
        with self.assertRaisesRegex(ValueError, "Unexpected XML change"):
            verifier.verify(self.before, result)
        reference.find("Path").set("Value", "/moved/project/Samples/" + name)
        clip.set("Time", "1")
        with self.assertRaisesRegex(ValueError, "Unexpected XML change"):
            verifier.verify(self.before, result)

    def test_runner_back_to_arrangement_is_the_only_allowed_playing_slot_change(self):
        result = copy.deepcopy(self.before)
        inject(result, GUARDED)
        slots = [slot for slot in result.iter("SavedPlayingSlot") if slot.get("Value") == "-2"]
        self.assertTrue(slots)
        for slot in slots:
            slot.set("Value", "-1")
        with self.assertRaisesRegex(ValueError, "Unexpected XML change"):
            verifier.verify(self.before, result)
        verifier.verify(self.before, result, "pan", after_back_to_arrangement=True)
        slots[0].set("Value", "0")
        with self.assertRaisesRegex(ValueError, "Unexpected XML change"):
            verifier.verify(self.before, result, "pan", after_back_to_arrangement=True)

OFF = verifier.SEND_OFF
SEND = "Sends/TrackSendHolder/Send"


def staircase(steps=512):
    # Shape Live saves for a pasted rising staircase: the leading step merges
    # into the value already in effect, then a guard returns to the manual value.
    width = (96 - 64) / steps
    values = [OFF + (1 - OFF) * i / (steps - 1) for i in range(steps)]
    points = [(-63072000, OFF), (64 + width, OFF)]
    for i in range(1, steps):
        beat = 64 + (i + 1) * width if i < steps - 1 else 96
        points += [(64 + i * width, values[i]), (beat, values[i])]
    return points[:-1] + [(96, 1), (96, OFF)]


class SendRampTests(unittest.TestCase):
    def setUp(self):
        with gzip.open(FIXTURE) as source:
            self.before = ET.parse(source).getroot()
        self.after = copy.deepcopy(self.before)

    def test_live_shaped_staircase(self):
        inject(self.after, staircase(), parameter=SEND)
        verifier.verify(self.before, self.after, "send0")

    def test_pan_check_rejects_send_ramp(self):
        inject(self.after, staircase(), parameter=SEND)
        with self.assertRaisesRegex(ValueError, "Missing Drums-audio Arrangement pan"):
            verifier.verify(self.before, self.after, "pan")

    def test_wrong_staircase(self):
        good = staircase()
        for points, reason in [
                (staircase(64), "Too few"),
                (good[:300] + [(good[300][0], 0.9)] + good[301:], "Non-monotonic"),
                ([(b, OFF + (v - OFF) / 2) for b, v in good], "end at 1.0"),
                ([good[0]] + [(b, v) for b, v in good if b > 66], "start at"),
                (good[:-1] + [(96, 0.5)], "Outside send A")]:
            with self.subTest(reason=reason):
                result = copy.deepcopy(self.before)
                inject(result, points, parameter=SEND)
                with self.assertRaisesRegex(ValueError, reason):
                    verifier.verify(self.before, result, "send0")


if __name__ == "__main__":
    unittest.main()
