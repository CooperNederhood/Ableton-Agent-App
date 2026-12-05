import copy
import json
import types
import unittest
from unittest.mock import patch
from pathlib import Path

from AbletonAgent.errors import ProtocolFailure
from AbletonAgent.listening_playback import (
    register_playback_commands, start_listening_playback as deferred_start, stop_listening_playback,
    validate_start, validate_stop,
    guarded_arrangement_start_supported,
)
from AbletonAgent.registry import CommandRegistry
from simulator import handle
import test_listening_commands as fixtures
from test_session_listening_pass import Observable
from AbletonAgent.identity import build_live_identity
from AbletonAgent.capabilities import build_capability_document
from AbletonAgent import listening_playback as playback
from AbletonAgent.executor import DeferredResult
from AbletonAgent.core_domain_commands import _scene_reference
from AbletonAgent.listening_commands import inspect_listening_context


def start_listening_playback(context, params, **kwargs):
    result = deferred_start(context, params, **kwargs)
    if not isinstance(result, DeferredResult):
        return result
    success, errors = [], []
    result.start(success.append, errors.append)
    while context.pending_callbacks:
        context.pending_callbacks.pop(0)()
    if errors:
        raise errors[0]
    if len(success) != 1:
        raise AssertionError("Deferred source start did not settle exactly once")
    return success[0]

REFERENCE = "10000000-0000-4000-8000-000000000001"
TARGET = {
    "track": {
        "kind": "regular", "index": 0, "expectedReference": REFERENCE,
        "expectedName": "Audio",
    },
    "deviceIndex": 0, "expectedDeviceReference": REFERENCE,
    "expectedDeviceName": "Listener", "expectedClassName": "MxDeviceAudioEffect",
}
START = {
    "schemaVersion": 1, "mode": "arrangement",
    "ownerId": "app-session", "passId": REFERENCE,
    "expectedLiveSetId": "set", "expectedProjectRevision": 0,
    "listeners": [TARGET], "range": {"startBeat": 0, "endBeat": 8},
}
STOP = {
    "schemaVersion": 1,
    "ownership": {
        "ownerId": "app-session", "passId": REFERENCE,
        "generation": REFERENCE, "liveSetId": "set",
    },
}


class ForbiddenLom(object):
    def __getattribute__(self, _name):
        raise AssertionError("Unsupported playback must not consult/mutate LOM")

    def __setattr__(self, _name, _value):
        raise AssertionError("Unsupported playback must not mutate LOM")


class ListeningPlaybackTest(unittest.TestCase):
    def setUp(self):
        fixture = fixtures.ListeningCommandsTest()
        fixture.setUp()
        self.context = fixture.context
        self.song = fixture.song
        self.song.loop = False
        self.song.back_to_arranger = False
        self.song.arrangement_overdub = False
        self.song.start_time = 0
        fixture.track.playing_slot_index = -1
        fixture.track.fired_slot_index = -1
        self.calls = []
        self.context.pending_callbacks = []
        self.context.schedule_message = lambda _ticks, callback: self.context.pending_callbacks.append(callback)
        def start_playing():
            self.calls.append(("start", self.song.current_song_time))
            self.song.is_playing = True
        self.song.start_playing = start_playing
        self.song.continue_playing = lambda: self.song.start_playing()
        self.params = dict(START, expectedProjectRevision=7, listeners=[fixture.target],
                           expectedLiveSetId=build_live_identity(self.song)["liveSetId"])

    def scene_params(self):
        song, context = self.song, self.context
        tracks = [Observable(**copy.deepcopy(vars(song.tracks[0]))) for _ in range(3)]
        for index, name in enumerate(("DRUM-A", "DRUM-B", "BUS")):
            track = tracks[index]
            track.name, track.devices[0].name = name, name + " listener"
            track.clip_slots = [types.SimpleNamespace(has_clip=index < 2, is_triggered=False)]
            if index < 2:
                track.clip_slots[0].clip = Observable(**vars(fixtures.audio_clip(name + " pattern", end=4)),
                                                      is_triggered=False, playing_status=0, playing_position=0)
                track.clip_slots[0].clip.loop_end = 4
        song.tracks = tracks
        def fire():
            self.calls.append("scene.fire")
            song.is_playing, song.current_song_time = True, 0
            for track in tracks[:2]:
                track.change("fired_slot_index", 0)
                track.clip_slots[0].clip.change("is_triggered", True)
                track.playing_slot_index = 0
                track.clip_slots[0].clip.change("is_triggered", False)
                track.change("fired_slot_index", -1)
        scene = types.SimpleNamespace(name="", fire=fire, tempo_enabled=False, time_signature_enabled=False)
        song.scenes, song.stop_playing = [scene], lambda: setattr(song, "is_playing", False)
        target = {"index": 0, "expectedName": "", "expectedReference": _scene_reference(context, scene)}
        inspection = inspect_listening_context(context, {
            "schemaVersion": 1, "scene": target, "range": {"startBeat": 0, "endBeat": 16},
            "listeners": [{"canonicalPath": "live_set tracks %d devices 0" % index} for index in range(3)],
        })
        return dict(self.params, mode="scene", scene=inspection["scene"], range={"startBeat": 0, "endBeat": 16},
                    expectedLiveSetId=build_live_identity(song)["liveSetId"],
                    listeners=[item["binding"] for item in inspection["listeners"]])

    def test_one_scene_fire_covers_two_four_beat_loops_and_a_bus_for_sixteen_beats(self):
        params = self.scene_params()
        successes, failures = [], []
        deferred_start(self.context, params).start(successes.append, failures.append)
        self.context.pending_callbacks.pop(0)()
        self.assertEqual(failures, [])
        self.assertEqual(len(successes[0]["scene"]["clips"]), 2)
        for beat in (3, 5, 9, 13, 16):
            self.song.current_song_time = beat
            for track in self.song.tracks[:2]:
                track.clip_slots[0].clip.start_time = 4 * (beat // 4)
            self.context.pending_callbacks.pop(0)()
        self.assertEqual(self.calls, ["scene.fire"])
        self.assertEqual(stop_listening_playback(self.context, {
            "schemaVersion": 1, "ownership": successes[0]["ownership"],
        }), {"schemaVersion": 1, "stopped": True, "covered": True, "ownership": "owned"})

    def test_scene_waits_for_live_to_confirm_stop_after_native_capture(self):
        self.assert_delayed_scene_stop(19.458321995464853, True)

    def test_scene_refuses_tempo_and_meter_override_before_native_preparation_or_fire(self):
        params = self.scene_params()
        scene = self.song.scenes[0]
        for field in ("tempo_enabled", "time_signature_enabled"):
            setattr(scene, field, True)
            with self.assertRaisesRegex(ProtocolFailure, field):
                inspect_listening_context(self.context, {
                    "schemaVersion": 1, "scene": params["scene"]["target"],
                    "range": params["range"], "listeners": params["listeners"],
                })
            started, failed = [], []
            deferred_start(self.context, params).start(started.append, failed.append)
            self.assertEqual((self.calls, started, len(failed)), ([], [], 1))
            setattr(scene, field, False)

    def run_natural_end(self, clip_end, expected_coverage):
        params = self.scene_params()
        track = self.song.tracks[0]
        clip = track.clip_slots[0].clip
        clip.looping, clip.end_marker = False, clip_end
        started, failed = [], []
        deferred_start(self.context, params).start(started.append, failed.append)
        self.context.pending_callbacks.pop(0)()
        self.assertEqual(failed, [])
        self.song.current_song_time = clip_end
        clip.change("is_playing", False)
        track.playing_slot_index = -2
        self.context.pending_callbacks.pop(0)()
        self.song.current_song_time = 16
        result = stop_listening_playback(self.context, {"schemaVersion": 1, "ownership": started[0]["ownership"]})
        self.assertEqual((result["stopped"], result["covered"]), (True, expected_coverage))
        self.assertFalse(self.song.is_playing)
        self.assertFalse(any(clip.callbacks.values()))

    def test_scene_nonlooping_end_at_capture_boundary_keeps_owned_coverage(self):
        self.run_natural_end(16, True)

    def test_scene_short_one_shot_still_releases_owned_transport(self):
        self.run_natural_end(4, False)

    def run_wrap_relaunch(self, clip_trigger):
        params = self.scene_params()
        started, failed = [], []
        deferred_start(self.context, params).start(started.append, failed.append)
        self.context.pending_callbacks.pop(0)()
        track = self.song.tracks[0]
        clip = track.clip_slots[0].clip
        self.song.current_song_time = clip.start_time = 4
        if clip_trigger:
            clip.change("is_triggered", True)
            clip.change("is_triggered", False)
        else:
            track.change("fired_slot_index", 0)
            track.change("fired_slot_index", -1)
        self.song.current_song_time = 16
        result = stop_listening_playback(self.context, {"schemaVersion": 1, "ownership": started[0]["ownership"]})
        self.assertEqual((result["stopped"], result["covered"]), (False, False))
        self.assertTrue(self.song.is_playing)
        self.assertFalse(any(track.callbacks.values()))

    def test_scene_clip_trigger_between_polls_at_exact_wrap_is_a_takeover(self):
        self.run_wrap_relaunch(True)

    def test_scene_same_slot_refire_between_polls_at_exact_wrap_is_a_takeover(self):
        self.run_wrap_relaunch(False)

    def test_waiting_for_scene_stop_cannot_complete_short_capture(self):
        self.assert_delayed_scene_stop(15.9, False)

    def assert_delayed_scene_stop(self, last_beat, covered):
        params = self.scene_params()
        started, released, failures = [], [], []
        deferred_start(self.context, params).start(started.append, failures.append)
        self.context.pending_callbacks.pop(0)()
        self.song.current_song_time = last_beat
        stops = []
        self.song.stop_playing = lambda: stops.append("stop")
        release = stop_listening_playback(self.context, {
            "schemaVersion": 1, "ownership": started[0]["ownership"],
        })
        release.start(released.append, failures.append)
        for _ in range(len(self.context.pending_callbacks)):
            self.context.pending_callbacks.pop(0)()
        self.assertEqual(released, [])
        self.song.current_song_time = 20
        self.song.is_playing = False
        self.context.pending_callbacks.pop(0)()
        self.assertEqual(released, [{"schemaVersion": 1, "ownership": "owned",
                                     "stopped": True, "covered": covered}])
        self.assertEqual((stops, failures), (["stop"], []))

    def test_scene_refuses_changed_slot_missing_listener_and_record_destination(self):
        for change in ("record", "device", "clip"):
            with self.subTest(change=change):
                params = self.scene_params()
                if change == "record":
                    self.song.tracks[2].arm = True
                elif change == "device":
                    self.song.tracks[2].devices = []
                else:
                    self.song.tracks[0].clip_slots[0].has_clip = False
                successes, failures = [], []
                deferred_start(self.context, params).start(successes.append, failures.append)
                self.assertEqual((self.calls, successes), ([], []))
                self.assertEqual(len(failures), 1)

    def test_success_leaves_running_without_ownership_or_cleanup_mutations(self):
        result = start_listening_playback(self.context, self.params)
        self.assertEqual(result, {
            "schemaVersion": 1, "mode": "arrangement", "cleanupPolicy": "leave-running",
            "startedAtBeat": 0, "sourceOnset": "unverified",
        })
        self.assertEqual(self.calls, [("start", 0)])
        self.assertTrue(self.song.is_playing)
        self.assertFalse(self.song.loop)
        self.assertFalse(self.song.back_to_arranger)
        with self.assertRaises(ProtocolFailure):
            stop_listening_playback(self.context, STOP)
        self.assertTrue(self.song.is_playing)

    def test_live11_missing_track_override_requires_clear_global_and_idle_fired_slot(self):
        track = self.song.tracks[0]
        del track.back_to_arranger
        def start():
            self.calls.append(("start", self.song.current_song_time))
            self.song.is_playing = True
            track.playing_slot_index = -2
        self.song.start_playing = start
        result = start_listening_playback(self.context, self.params)
        self.assertEqual(result["sourceOnset"], "unverified")
        self.assertEqual(result["cleanupPolicy"], "leave-running")
        self.assertEqual(self.calls, [("start", 0)])
        self.assertTrue(self.song.is_playing)

    def test_live11_canonical_overdub_without_optional_alias_is_supported(self):
        del self.song.arrangement_overdub
        self.assertTrue(guarded_arrangement_start_supported(self.song))
        result = start_listening_playback(self.context, self.params)
        self.assertEqual(result["sourceOnset"], "unverified")
        self.assertEqual(self.calls, [("start", 0)])

    def test_live11_fallback_still_rejects_a_session_launch_after_start(self):
        track = self.song.tracks[0]
        del track.back_to_arranger
        def start():
            self.calls.append(("start", self.song.current_song_time))
            self.song.is_playing = True
            track.playing_slot_index = 0
        self.song.start_playing = start
        with self.assertRaises(ProtocolFailure) as raised:
            start_listening_playback(self.context, self.params)
        self.assertEqual(self.calls, [("start", 0)])
        self.assertTrue(self.song.is_playing)
        self.assertEqual(raised.exception.details["mutationState"], "indeterminate")
        self.assertEqual(raised.exception.details["cleanupPolicy"], "leave-running")

    def test_unreadable_optional_overdub_alias_is_not_treated_as_absent(self):
        class UnreadableAlias(types.SimpleNamespace):
            def __getattribute__(song, field):
                if field == "arrangement_overdub":
                    raise RuntimeError("unavailable LOM property")
                return super(UnreadableAlias, song).__getattribute__(field)
        self.context.song = UnreadableAlias(**vars(self.song))
        self.assertFalse(guarded_arrangement_start_supported(self.context.song))
        with self.assertRaises(ProtocolFailure):
            start_listening_playback(self.context, self.params)
        self.assertEqual(self.calls, [])

    def test_already_at_start_does_not_seek_or_retrigger_an_armed_native_phase(self):
        writes = []
        class PhaseSensitiveSong(types.SimpleNamespace):
            def __setattr__(song, field, value):
                if field == "current_song_time":
                    writes.append(value)
                    raise RuntimeError("a redundant seek would reset native phase")
                super(PhaseSensitiveSong, song).__setattr__(field, value)
        values = vars(self.song).copy()
        values["current_song_time"] = 0
        self.song = PhaseSensitiveSong(**values)
        self.context.song = self.song
        result = start_listening_playback(
            self.context, self.params,
            identity_builder=lambda _song: {"liveSetId": self.params["expectedLiveSetId"]})
        self.assertEqual(writes, [])
        self.assertEqual(self.calls, [("start", 0)])
        self.assertTrue(self.song.is_playing)
        self.assertEqual(result["sourceOnset"], "unverified")
        self.assertEqual(result["cleanupPolicy"], "leave-running")

    def test_no_seek_does_not_waive_revision_revalidation_or_claim_a_mutation(self):
        self.song.current_song_time = 0
        original = playback._guards
        calls = []
        def guards(context, params, identity_builder, check_revision=True):
            calls.append(check_revision)
            original(context, params, identity_builder, check_revision)
            if len(calls) == 1:
                context.project_revision += 1
        with patch.object(playback, "_guards", guards):
            with self.assertRaises(ProtocolFailure) as raised:
                start_listening_playback(self.context, self.params)
        self.assertEqual(calls, [True, True])
        self.assertEqual(raised.exception.code, "conflict")
        self.assertFalse(raised.exception.details["mutated"])
        self.assertEqual(raised.exception.details["cleanupPolicy"], "leave-running")
        self.assertEqual(self.calls, [])
        self.assertEqual(self.song.current_song_time, 0)
        self.assertFalse(self.song.is_playing)

    def test_start_failure_after_skipped_seek_is_still_indeterminate_and_never_restored(self):
        self.song.current_song_time = 0
        def broken_start():
            self.song.is_playing = True
            raise RuntimeError("start applied then failed")
        self.song.start_playing = broken_start
        with self.assertRaises(ProtocolFailure) as raised:
            start_listening_playback(self.context, self.params)
        self.assertEqual(raised.exception.details["stage"], "start")
        self.assertEqual(raised.exception.details["mutationState"], "indeterminate")
        self.assertTrue(self.song.is_playing)
        self.assertEqual(self.song.current_song_time, 0)

    def test_pre_mutation_position_or_guard_failure_never_starts_or_claims_a_mutation(self):
        original = playback._guards
        for failure in ("unknown_position", "guard_error"):
            with self.subTest(failure=failure):
                self.song.current_song_time = 0
                calls = []
                def guards(context, params, identity_builder, check_revision=True):
                    calls.append(check_revision)
                    if len(calls) == 1:
                        original(context, params, identity_builder, check_revision)
                        if failure == "unknown_position":
                            self.song.current_song_time = None
                    else:
                        raise RuntimeError("internal guard failure")
                with patch.object(playback, "_guards", guards):
                    with self.assertRaises(ProtocolFailure) as raised:
                        start_listening_playback(self.context, self.params)
                self.assertEqual(raised.exception.code,
                                 "conflict" if failure == "unknown_position" else "lom_error")
                self.assertFalse(raised.exception.details["mutated"])
                self.assertEqual(raised.exception.details["cleanupPolicy"], "leave-running")
                self.assertNotIn("internal guard failure", raised.exception.message)
                self.assertEqual(self.calls, [])
                self.assertFalse(self.song.is_playing)

    def test_stop_never_mints_ownership_or_touches_live_for_valid_requests(self):
        context = types.SimpleNamespace(song=ForbiddenLom())
        with self.assertRaises(ProtocolFailure) as raised:
            stop_listening_playback(context, copy.deepcopy(STOP))
        self.assertEqual(raised.exception.code, "unsupported_capability")
        self.assertFalse(raised.exception.details["mutated"])

    def test_session_launch_is_explicitly_unsupported_without_fire(self):
        params = copy.deepcopy(START)
        params["mode"] = "session"
        params["clip"] = {
            "view": "session", "track": TARGET["track"], "sceneIndex": 0,
            "expectedClipReference": REFERENCE, "expectedClipName": "Audio",
        }
        with self.assertRaises(ProtocolFailure) as raised:
            start_listening_playback(types.SimpleNamespace(song=ForbiddenLom()), params)
        self.assertEqual(raised.exception.details["reason"], "session_source_onset_unverified")
        self.assertFalse(raised.exception.details["mutated"])

    def test_unissued_tokens_and_external_transport_changes_never_stop_user_playback(self):
        for change in (
            {"is_playing": True}, {"current_song_time": 32},
            {"record_mode": True}, {"session_record": True},
            {"loop": True}, {"back_to_arranger": True},
            {"playing_slot_index": 0}, {"fired_slot_index": 1},
        ):
            state = types.SimpleNamespace(is_playing=True, current_song_time=0, loop=False)
            for field, value in change.items():
                setattr(state, field, value)
            before = dict(vars(state))
            request = {"kind": "request", "command": "listening.stop_playback", "requestId": REFERENCE, "params": STOP}
            result = handle(request, "token", state)
            self.assertFalse(result["ok"])
            self.assertEqual(result["error"]["code"], "unsupported_capability")
            self.assertEqual(before, vars(state))

    def test_session_automation_arm_on_does_not_block_playback(self):
        self.song.session_automation_record = True
        start_listening_playback(self.context, self.params)
        self.assertNotEqual(self.calls, [])

    def test_recording_unknown_set_or_listener_states_cannot_bypass_the_gate(self):
        for field in ("is_playing", "record_mode", "session_record", "arrangement_overdub",
                      "session_automation_record", "overdub", "loop", "back_to_arranger"):
            for value in (True, None):
                if field == "session_automation_record" and value is True:
                    continue
                before = getattr(self.song, field)
                setattr(self.song, field, value)
                with self.assertRaises(ProtocolFailure):
                    start_listening_playback(self.context, self.params)
                self.assertEqual(self.song.current_song_time, 4)
                self.assertEqual(self.calls, [])
                setattr(self.song, field, before)

    def test_changed_set_revision_target_and_session_override_are_denied_before_seek(self):
        for change in (
            {"expectedLiveSetId": "changed"}, {"expectedProjectRevision": 8},
            {"listeners": [dict(self.params["listeners"][0], expectedDeviceReference=REFERENCE)]},
        ):
            with self.assertRaises(ProtocolFailure):
                start_listening_playback(self.context, dict(self.params, **change))
            self.assertEqual(self.song.current_song_time, 4)
        for field, value in (("playing_slot_index", 0), ("playing_slot_index", -2),
                             ("fired_slot_index", 0), ("fired_slot_index", None),
                             ("back_to_arranger", True)):
            track = self.song.tracks[0]
            before = getattr(track, field)
            setattr(track, field, value)
            with self.assertRaises(ProtocolFailure):
                start_listening_playback(self.context, self.params)
            self.assertEqual(self.song.current_song_time, 4)
            setattr(track, field, before)

    def test_partial_start_failure_reports_indeterminate_and_never_rolls_back_or_stops(self):
        def broken_start():
            self.calls.append(("start", self.song.current_song_time))
            self.song.is_playing = True
            raise RuntimeError("host applied start then failed")
        self.song.start_playing = broken_start
        with self.assertRaises(ProtocolFailure) as raised:
            start_listening_playback(self.context, self.params)
        self.assertEqual(raised.exception.details["stage"], "start")
        self.assertEqual(raised.exception.details["mutationState"], "indeterminate")
        self.assertTrue(raised.exception.details["playing"])
        self.assertTrue(self.song.is_playing)
        self.assertEqual(self.song.current_song_time, 0)

    def test_seek_failure_or_reentrant_recording_change_cannot_start_or_trigger_rollback(self):
        original = vars(self.song).copy()
        class ReentrantSong(types.SimpleNamespace):
            def __setattr__(song, field, value):
                super(ReentrantSong, song).__setattr__(field, value)
                if field == "current_song_time":
                    song.record_mode = True
        self.context.song = ReentrantSong(**original)
        with self.assertRaises(ProtocolFailure) as raised:
            start_listening_playback(self.context, self.params,
                                    identity_builder=lambda _song: {"liveSetId": self.params["expectedLiveSetId"]})
        self.assertEqual(raised.exception.details["mutationState"], "indeterminate")
        self.assertEqual(self.calls, [])
        self.assertEqual(self.context.song.current_song_time, 0)

    def test_seek_throw_after_apply_is_indeterminate_with_no_start_or_rollback(self):
        original = vars(self.song).copy()
        class FailingSeek(types.SimpleNamespace):
            def __setattr__(song, field, value):
                super(FailingSeek, song).__setattr__(field, value)
                if field == "current_song_time":
                    raise RuntimeError("seek applied before failure")
        self.context.song = FailingSeek(**original)
        with self.assertRaises(ProtocolFailure) as raised:
            start_listening_playback(self.context, self.params,
                                    identity_builder=lambda _song: {"liveSetId": self.params["expectedLiveSetId"]})
        self.assertEqual(raised.exception.details["stage"], "seek")
        self.assertEqual(raised.exception.details["currentBeat"], 0)
        self.assertEqual(self.calls, [])

    def test_unavailable_primitives_and_inactive_listener_deny_without_mutation(self):
        self.assertTrue(guarded_arrangement_start_supported(self.song))
        self.song.start_playing = None
        self.assertFalse(guarded_arrangement_start_supported(self.song))
        with self.assertRaises(ProtocolFailure):
            start_listening_playback(self.context, self.params)
        self.assertEqual(self.song.current_song_time, 4)
        self.song.start_playing = lambda: None
        self.song.tracks[0].devices[0].is_active = False
        with self.assertRaises(ProtocolFailure):
            start_listening_playback(self.context, self.params)
        self.assertEqual(self.song.current_song_time, 4)

    def test_unconfirmed_start_cannot_be_a_success_acknowledgement(self):
        self.song.start_playing = lambda: None
        with self.assertRaises(ProtocolFailure) as raised:
            start_listening_playback(self.context, self.params)
        self.assertEqual(raised.exception.details["stage"], "verify")
        self.assertFalse(raised.exception.details["playing"])
        self.assertEqual(raised.exception.details["cleanupPolicy"], "leave-running")

    def test_capability_advertises_only_guarded_live11_start_never_stop(self):
        registry = CommandRegistry()
        register_playback_commands(registry)
        for version, expected in (("11.3.42", True), ("12.0", False)):
            application = types.SimpleNamespace(get_version_string=lambda: version)
            document = build_capability_document(application, self.song, registry)
            self.assertIs(document["capabilities"]["listening.position_playback"], expected)
            self.assertIs(document["capabilities"]["listening.start_playback"], expected)
            self.assertFalse(document["capabilities"]["listening.stop_playback"])
        del self.song.start_playing
        application = types.SimpleNamespace(get_version_string=lambda: "11.3.42")
        document = build_capability_document(application, self.song, registry)
        self.assertFalse(document["capabilities"]["listening.start_playback"])

    def test_validator_bounds_versions_identity_and_mode(self):
        for change in (
            {"schemaVersion": True}, {"schemaVersion": 2}, {"ownerId": " "},
            {"passId": "physical-Max-ID"}, {"expectedProjectRevision": -1},
            {"listeners": []}, {"listeners": [TARGET] * 9},
            {"range": {"startBeat": 8, "endBeat": 8}},
            {"range": {"startBeat": 0, "endBeat": float("inf")}},
            {"mode": "session"}, {"path": "live_set tracks 0"},
        ):
            params = dict(START, **change)
            self.assertIsNotNone(validate_start(params), change)
        for params in ({}, {"schemaVersion": 1, "ownership": "token"}, dict(STOP, schemaVersion=True)):
            self.assertIsNotNone(validate_stop(params))

    def test_catalog_and_cross_language_fixtures_do_not_activate_playback(self):
        registry = CommandRegistry()
        register_playback_commands(registry)
        for metadata in registry.metadata().values():
            self.assertTrue(metadata["mutates"])
        path = Path(__file__).resolve().parents[2] / "packages/protocol/contracts/command-fixtures.json"
        commands = json.loads(path.read_text())["commands"]
        self.assertIsNone(validate_start(commands["listening.start_playback"]["request"]["params"]))
        self.assertIsNone(validate_stop(commands["listening.stop_playback"]["request"]["params"]))


class DeferredMarkerStartTest(unittest.TestCase):
    def setUp(self):
        self.fixture = ListeningPlaybackTest()
        self.fixture.setUp()
        self.context = self.fixture.context
        self.song = self.fixture.song
        self.song.current_song_time = 0
        self.params = self.fixture.params
        self.success, self.failures, self.progress = [], [], []

    def begin(self):
        result = deferred_start(self.context, self.params)
        self.assertIsInstance(result, DeferredResult)
        result.start(self.success.append, self.failures.append, self.progress.append)

    def drain(self):
        while self.context.pending_callbacks:
            self.context.pending_callbacks.pop(0)()

    def test_marker_start_never_resumes_old_position_or_uses_same_stack_playing_read(self):
        def forbidden_continue():
            raise AssertionError("continue_playing resumes the prior stopped location")
        self.song.continue_playing = forbidden_continue
        def delayed_start():
            self.fixture.calls.append(("start", 0))
            self.context.pending_callbacks.append(lambda: setattr(self.song, "is_playing", True))
        self.song.start_playing = delayed_start
        self.begin()
        self.assertEqual(self.success, [])
        self.assertEqual(self.failures, [])
        self.assertFalse(self.song.is_playing)
        self.drain()
        self.assertEqual(len(self.success), 1)
        self.assertEqual(self.success[0]["sourceOnset"], "unverified")
        self.assertEqual(self.fixture.calls, [("start", 0)])
        self.assertEqual(self.failures, [])
        self.assertIn({"phase": "listening_start_verification"}, self.progress)

    def test_mismatched_unknown_or_nonfinite_marker_denies_before_any_mutation(self):
        for marker in (8, None, True, float("nan")):
            self.song.start_time = marker
            self.song.current_song_time = 4
            with self.subTest(marker=marker), self.assertRaises(ProtocolFailure) as raised:
                deferred_start(self.context, self.params)
            self.assertFalse(raised.exception.details["mutated"])
            self.assertEqual(self.song.current_song_time, 4)
            self.assertEqual(self.fixture.calls, [])
            self.assertEqual(self.context.pending_callbacks, [])

    def test_missing_scheduler_denies_before_start(self):
        self.context.schedule_message = None
        with self.assertRaises(ProtocolFailure) as raised:
            deferred_start(self.context, self.params)
        self.assertEqual(raised.exception.code, "unsupported_capability")
        self.assertFalse(raised.exception.details["mutated"])
        self.assertEqual(self.fixture.calls, [])

    def test_seek_is_independently_read_before_start_and_marker_is_revalidated(self):
        self.song.current_song_time = 4
        result = deferred_start(self.context, self.params)
        self.assertIsInstance(result, DeferredResult)
        result.start(self.success.append, self.failures.append, self.progress.append)
        self.assertEqual(self.fixture.calls, [])
        self.song.start_time = 8
        self.drain()
        self.assertEqual(self.success, [])
        self.assertEqual(len(self.failures), 1)
        self.assertEqual(self.failures[0].details["mutationState"], "indeterminate")
        self.assertEqual(self.fixture.calls, [])
        self.assertEqual(self.song.current_song_time, 0)

    def test_asynchronous_seek_readback_precedes_marker_start_and_later_ack(self):
        context = self.context
        class DelayedSeek(types.SimpleNamespace):
            def __setattr__(song, field, value):
                if field == "current_song_time":
                    context.pending_callbacks.append(
                        lambda: object.__setattr__(song, field, value))
                else:
                    super(DelayedSeek, song).__setattr__(field, value)
        self.song.current_song_time = 4
        self.song = DelayedSeek(**vars(self.song))
        self.fixture.song = self.song
        self.context.song = self.song
        result = deferred_start(
            self.context, self.params,
            identity_builder=lambda _song: {"liveSetId": self.params["expectedLiveSetId"]})
        result.start(self.success.append, self.failures.append, self.progress.append)
        self.assertEqual(self.song.current_song_time, 4)
        self.assertEqual(self.fixture.calls, [])
        self.context.pending_callbacks.pop(0)()
        self.assertEqual(self.song.current_song_time, 0)
        self.assertEqual(self.fixture.calls, [])
        self.context.pending_callbacks.pop(0)()
        self.assertEqual(self.fixture.calls, [("start", 0)])
        self.assertEqual(self.success, [])
        self.drain()
        self.assertEqual(len(self.success), 1)
        self.assertEqual(self.failures, [])
        self.assertEqual(self.progress, [
            {"phase": "listening_seek_verification"},
            {"phase": "listening_start_verification"},
        ])

    def test_scheduler_failure_after_start_is_indeterminate_without_cleanup_mutation(self):
        def broken_schedule(_ticks, _callback):
            raise RuntimeError("private scheduler failure")
        self.context.schedule_message = broken_schedule
        self.begin()
        self.assertEqual(self.success, [])
        self.assertEqual(len(self.failures), 1)
        failure = self.failures[0]
        self.assertEqual(failure.details["stage"], "verify")
        self.assertEqual(failure.details["mutationState"], "indeterminate")
        self.assertNotIn("private scheduler", failure.message)
        self.assertTrue(self.song.is_playing)
        self.assertEqual(self.song.current_song_time, 0)

    def test_post_start_recording_change_fails_without_stopping_or_rewinding(self):
        self.begin()
        self.song.session_record = True
        self.drain()
        self.assertEqual(self.success, [])
        self.assertEqual(len(self.failures), 1)
        self.assertEqual(self.failures[0].details["stage"], "verify")
        self.assertEqual(self.failures[0].details["cleanupPolicy"], "leave-running")
        self.assertTrue(self.song.is_playing)
        self.assertEqual(self.song.current_song_time, 0)


if __name__ == "__main__":
    unittest.main()
