"""Verify a saved Live 11 Arrangement edit, without Live or the editing code.

Usage: python3 scripts/lib/assert-arrangement-pan-ramp.py baseline.als result.als
       [--after-back-to-arrangement]
Verifies piecewise-linear interpolation on both sides of [64, 96].
Accepts ordinary linear FloatEvents; does not infer shapes from curve handles.
Everything else must match the baseline, ignoring Live save bookkeeping
(internal Ids, file-location forms, timestamps, and view zoom/selection).
With --after-back-to-arrangement, the baseline first takes the effect of the
runner's Back to Arrangement: Session-stopped tracks (-2) return to the Arrangement (-1).
"""

import argparse
import copy
import gzip
import math
import sys
import xml.etree.ElementTree as ET
import zlib


START, END = 64, 96


def require(condition, message):
    if not condition:
        raise ValueError(message)


def one(node, path):
    matches = node.findall(path)
    require(len(matches) == 1, f"Expected exactly one {path} in {node.tag}")
    return matches[0]


def load(path):
    with gzip.open(path, "rb") as source:
        return ET.parse(source).getroot()


def pan_lane(root):
    tracks = [t for t in root.findall("./LiveSet/Tracks/AudioTrack")
              if one(t, "Name/EffectiveName").get("Value") == "Drums-audio"]
    require(len(tracks) == 1, "Expected exactly one Drums-audio AudioTrack")
    track = tracks[0]
    mixer = one(track, "DeviceChain/Mixer")
    require(one(mixer, "PanMode").get("Value") == "0", "Expected stereo pan mode")
    target = one(mixer, "Pan/AutomationTarget").attrib["Id"]
    envelopes = one(track, "AutomationEnvelopes/Envelopes")
    matches = [e for e in envelopes.findall("AutomationEnvelope")
               if one(e, "EnvelopeTarget/PointeeId").get("Value") == target]
    require(len(matches) <= 1, "Ambiguous Drums-audio pan automation")
    return envelopes, matches[0] if matches else None, mixer


def text(value):
    return value if value and not value.isspace() else ""


# Live rewrites these on every save; they are bookkeeping, not musical content.
SAVE_ONLY_TAGS = {"NextPointeeId", "TakeId", "LastModDate", "TimeSelection", "SequencerNavigator"}


def normalize_save(node):
    """Drop Live save bookkeeping: internal Ids, file-location forms, UI view state."""
    node.attrib.pop("Id", None)
    if node.tag == "FileRef":
        located = [one(node, name).get("Value") for name in ("Path", "RelativePath")]
        name = next((value.rstrip("/").rsplit("/", 1)[-1] for value in located if value), "")
        node.clear()
        node.set("Name", name)
        return
    for child in list(node):
        if child.tag in SAVE_ONLY_TAGS:
            node.remove(child)
        else:
            normalize_save(child)


def compare(a, b, path="Ableton"):
    require(a.tag == b.tag and a.attrib == b.attrib and text(a.text) == text(b.text)
            and text(a.tail) == text(b.tail), f"Unexpected XML change at {path}")
    require(len(a) == len(b), f"Children changed at {path}")
    for i, (left, right) in enumerate(zip(a, b)):
        compare(left, right, f"{path}/{left.tag}[{i}]")


def split_segment(envelope):
    events = one(envelope, "Automation/Events")
    points = []
    previous = -math.inf
    ids = set()
    for event in list(events):
        require(event.tag == "FloatEvent", "Expected pan FloatEvent")
        beat = float(event.attrib["Time"])
        value = float(event.attrib["Value"])
        require(set(event.attrib) == {"Time", "Value", "Id"} and not len(event)
                and not text(event.text), f"Unsupported curve at beat {beat}")
        require(math.isfinite(beat) and math.isfinite(value) and beat >= previous,
                "Invalid or unordered pan events")
        previous = beat
        event_id = event.attrib["Id"]
        require(event_id not in ids, "Duplicate pan event Id")
        ids.add(event_id)
        points.append((beat, value))
        if START <= beat <= END:
            events.remove(event)
    return points, events


def outside_limit(points, beat, manual):
    if not points:
        return manual
    equal = [value for time, value in points if time == beat]
    if equal:
        # XML order at a jump: the line arrives at the first value and leaves the last.
        return equal[0] if beat == START else equal[-1]
    left = next((p for p in reversed(points) if p[0] < beat), None)
    right = next((p for p in points if p[0] > beat), None)
    if left is None:
        return right[1]
    if right is None:
        return left[1]
    fraction = (beat - left[0]) / (right[0] - left[0])
    return left[1] + fraction * (right[1] - left[1])


def check_segment(points):
    inside = [(beat, value) for beat, value in points if START <= beat <= END]
    require(inside and inside[0][0] == START and inside[-1][0] == END,
            "Expected pan endpoints at beats 64 and 96")
    if inside[1][0] == START:
        inside.pop(0)  # left-side guard
    if inside[-2][0] == END:
        inside.pop()  # right-side guard
    previous = -math.inf
    for beat, value in inside:
        require(beat > previous, "Duplicate ramp beat")
        previous = beat
        expected = -0.5 + (beat - START) / (END - START)
        require(abs(value - expected) <= 1e-6, f"Nonlinear pan at beat {beat}")


def back_to_arrangement(root):
    for slot in root.iter("SavedPlayingSlot"):
        if slot.get("Value") == "-2":
            slot.set("Value", "-1")


def verify(baseline, result, after_back_to_arrangement=False):
    baseline, result = copy.deepcopy(baseline), copy.deepcopy(result)
    if after_back_to_arrangement:
        back_to_arrangement(baseline)
    _, before, mixer = pan_lane(baseline)
    lanes, after, _ = pan_lane(result)
    require(after is not None, "Missing Drums-audio Arrangement pan envelope")
    original = split_segment(before)[0] if before is not None else []
    points, remaining = split_segment(after)
    check_segment(points)
    manual = float(one(mixer, "Pan/Manual").attrib["Value"])
    # All outside knots are structurally compared below. For straight segments,
    # matching their boundary-side limits therefore proves equality everywhere outside.
    for beat in (START, END):
        require(abs(outside_limit(original, beat, manual) - outside_limit(points, beat, manual))
                <= 1e-6, f"Outside pan changes at beat {beat}")
    if before is None:
        # Live can seed a new lane with the negative-time manual value.
        if len(remaining):
            require(len(remaining) == 1 and float(remaining[0].get("Time")) == -63072000
                    and float(remaining[0].get("Value")) == manual
                    and set(remaining[0].attrib) == {"Id", "Time", "Value"}
                    and not len(remaining[0]) and not text(remaining[0].text),
                    "Unexpected surrounding pan automation")
            remaining.remove(remaining[0])
        shell = ET.fromstring("<AutomationEnvelope><EnvelopeTarget><PointeeId/></EnvelopeTarget>"
                              "<Automation><Events/></Automation></AutomationEnvelope>")
        shell.set("Id", after.attrib["Id"])
        shell.find("EnvelopeTarget/PointeeId").set("Value", one(mixer, "Pan/AutomationTarget").attrib["Id"])
        if after.find("Automation/AutomationTransformViewState") is not None:
            shell.find("Automation").append(ET.fromstring(
                '<AutomationTransformViewState><IsTransformPending Value="false"/>'
                '<TimeAndValueTransforms/></AutomationTransformViewState>'))
        compare(shell, after, "Drums-audio pan envelope")
        require(sum(e.get("Id") == after.attrib["Id"] for e in lanes) == 1,
                "Duplicate pan envelope Id")
        lanes.remove(after)
    normalize_save(baseline)
    normalize_save(result)
    compare(baseline, result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", metavar="baseline.als")
    parser.add_argument("result", metavar="result.als")
    parser.add_argument("--after-back-to-arrangement", action="store_true")
    args = parser.parse_args()
    try:
        verify(load(args.baseline), load(args.result), args.after_back_to_arrangement)
    except (ValueError, KeyError, ET.ParseError, OSError, EOFError, zlib.error) as error:
        print(f"FAIL: {error}", file=sys.stderr)
        return 1
    print("PASS: Drums-audio Arrangement pan ramps from -0.5 to +0.5 at beats 64–96")
    return 0


if __name__ == "__main__":
    sys.exit(main())
