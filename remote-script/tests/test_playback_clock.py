import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from AbletonAgent.playback_clock import FIELDS, PlaybackClock, supports_clock


class Song:
    is_playing = False
    current_song_time = 8.0
    signature_numerator = signature_denominator = 4
    loop = True
    loop_start = 8.0
    loop_length = 16.0
    start_time = 8.0

    def __init__(self):
        self.callbacks = {field: [] for field in FIELDS}
        for field, callbacks in self.callbacks.items():
            setattr(self, "add_" + field + "_listener", callbacks.append)
            setattr(self, "remove_" + field + "_listener", callbacks.remove)

    def change(self, field, value):
        setattr(self, field, value)
        for callback in self.callbacks[field]:
            callback()


class PlaybackClockTest(unittest.TestCase):
    def setUp(self):
        self.song = Song()
        self.samples = []
        self.clock = PlaybackClock(
            self.song, lambda _, sample: self.samples.append(sample), self.fail
        )
        timer = patch("AbletonAgent.playback_clock.time.monotonic",
                      side_effect=range(1000))
        timer.start()
        self.addCleanup(timer.stop)
        self.clock.start()
        self.assertFalse(self.samples[-1]["playing"])
        self.song.change("is_playing", True)

    def test_four_wraps_and_teardown(self):
        self.assertTrue(supports_clock(self.song))
        run = self.samples[-1]["runId"]
        for step in range(1, 257):
            self.song.change("current_song_time", 8 + (step % 64) / 4)
            self.assertEqual(self.samples[-1]["elapsedBars"], step / 16)
            self.assertEqual(self.samples[-1]["runId"], run)
        self.assertEqual(self.samples[-1]["elapsedBars"], 16)
        self.clock.stop()
        self.assertFalse(any(self.song.callbacks.values()))

    def test_meter_and_tempo_changes_preserve_partial_bars(self):
        self.song.change("current_song_time", 8.5)
        self.song.tempo = 150
        self.song.change("signature_numerator", 3)
        self.song.change("signature_denominator", 8)
        self.song.change("current_song_time", 8.875)
        self.assertEqual(self.samples[-1]["elapsedBars"], 0.375)

    def test_ambiguous_edge_jump_is_not_a_wrap(self):
        self.song.change("current_song_time", 23.5)
        self.song.change("current_song_time", 23.75)
        self.song.change("current_song_time", 8.2)
        self.assertTrue(self.samples[-1]["discontinuity"])
        self.assertEqual(self.samples[-1]["elapsedBars"], 0)

    def test_seek_loop_edit_stop_restart_and_set_identity(self):
        for field, value in (
            ("current_song_time", 19), ("current_song_time", 8),
            ("loop_length", 8), ("is_playing", False), ("is_playing", True),
        ):
            run = self.samples[-1]["runId"]
            self.song.change(field, value)
            self.assertNotEqual(self.samples[-1]["runId"], run)
            self.assertEqual(self.samples[-1]["elapsedBars"], 0)
        identity = self.samples[-1]["liveSetId"]
        self.song.file_path = "new.als"
        self.song.change("current_song_time", 8.25)
        self.assertNotEqual(self.samples[-1]["liveSetId"], identity)
        self.assertEqual(self.samples[-1]["elapsedBars"], 0)
