"""One main-thread, notification-driven transport clock per bridge connection."""

import math
import time
import uuid

from .identity import build_live_identity

CLOCK_EVENT = "transport.playback_clock"
FIELDS = (
    "is_playing", "current_song_time", "signature_numerator",
    "signature_denominator", "loop", "loop_start", "loop_length",
)


def supports_clock(song):
    return all(
        callable(getattr(song, action + "_" + field + "_listener", None))
        for field in FIELDS for action in ("add", "remove")
    )


class PlaybackClock(object):
    def __init__(self, song, publish, logger):
        self.song = song
        self.publish = publish
        self.logger = logger
        self.listeners = []
        self.sequence = 0
        self.previous = None

    def start(self):
        self.stop()
        try:
            for field in FIELDS:
                callback = self.changed
                getattr(self.song, "add_" + field + "_listener")(callback)
                self.listeners.append((field, callback))
            self.changed()
        except Exception as error:
            self.stop()
            self.logger("Playback clock unavailable: %r" % (error,))

    def stop(self):
        self.previous = None
        while self.listeners:
            field, callback = self.listeners.pop()
            try:
                getattr(self.song, "remove_" + field + "_listener")(callback)
            except Exception as error:
                self.logger("Playback clock removal failed: %r" % (error,))

    def changed(self):
        if not self.listeners:
            return
        try:
            self._observe()
        except Exception as error:
            self.previous = None
            self.logger("Playback clock observation failed: %r" % (error,))

    def _observe(self):
        song = self.song
        position = float(song.current_song_time)
        meter = (int(song.signature_numerator), int(song.signature_denominator))
        loop = (bool(song.loop), float(song.loop_start), float(song.loop_length))
        playing = bool(song.is_playing)
        path = getattr(song, "file_path", "")
        start = getattr(song, "start_time", None)
        if not math.isfinite(position) or min(meter) <= 0:
            self.previous = None
            return
        first = self.previous is None
        if first or self.path != path:
            self.live_set_id = build_live_identity(song)["liveSetId"]
        reset = (first or self.path != path or playing != self.playing
                 or loop != self.loop or start != self.start_time)
        if not reset and playing:
            delta = position - self.previous
            # Song has no Clip.loop_jump. Accept only a stable enabled loop,
            # crossing its two edges in one ordinary native position step.
            if delta < 0:
                enabled, left, length = loop
                right = left + length
                delta = right - self.previous + position - left
                reset = not (
                    enabled and left <= position < self.previous <= right
                    and self.step > 0
                    and (delta == 0 or 0.5 * self.step <= delta <= 1.5 * self.step)
                    and delta < length / 2
                )
            if delta > 0.5:
                reset = True
            if not reset and delta > 0:
                n, d = self.meter
                self.elapsed += delta * d / (4.0 * n)
                self.step = delta
        if reset:
            self.run = uuid.uuid4().hex
            self.elapsed = self.step = 0.0
        # Wall time only caps publication rate. Never extrapolate progress.
        now = time.monotonic()
        emit = (reset or meter != self.meter or position < self.previous
                or now - self.last_sent >= 0.1)
        self.previous, self.playing, self.path = position, playing, path
        self.loop, self.meter, self.start_time = loop, meter, start
        if emit:
            self.last_sent = now
            self.sequence += 1
            self.publish(CLOCK_EVENT, {
                "liveSetId": self.live_set_id, "runId": self.run,
                "sequence": self.sequence, "playing": playing,
                "elapsedBars": self.elapsed, "songTime": position,
                "numerator": meter[0], "denominator": meter[1],
                "discontinuity": reset,
            })
