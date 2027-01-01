"""Ableton ControlSurface lifecycle integration."""

from __future__ import absolute_import, unicode_literals

import os

from _Framework.ControlSurface import ControlSurface

from .arrangement_automation import prepare_carriers
from .capabilities import build_capability_document
from .event_subscriptions import (
    LomSubscriptionManager,
    register_event_commands,
)
from .executor import MainThreadExecutor
from .listeners import LomListenerManager
from .playback_clock import CLOCK_EVENT, PlaybackClock
from .registry import CommandRegistry
from .save_observer import LiveSetSaveObserver
from .server import RemoteScriptServer
from .session_listening_pass import clear_session_listening_pass
from .system_commands import register_system_commands
from .token_store import load_or_create_token


class RuntimeContext(object):
    def __init__(self, application, song, schedule_message):
        self.application = application
        self.song = song
        self.schedule_message = schedule_message
        self.project_revision = 0


class AbletonAgentControlSurface(ControlSurface):
    def __init__(self, c_instance):
        ControlSurface.__init__(self, c_instance)
        registry = CommandRegistry()
        context = RuntimeContext(
            self.application(), self.song(), self.schedule_message
        )
        self._runtime_context = context
        self._subscription_manager = LomSubscriptionManager(
            context,
            lambda name, payload, revision=None: self._server.publish_event(
                name, payload, revision
            ),
            logger=self.log_message,
        )
        register_system_commands(registry)
        register_event_commands(registry, self._subscription_manager)
        self._executor = MainThreadExecutor(
            self.schedule_message,
            registry,
            context,
            logger=self.log_message,
        )
        token = load_or_create_token(os.path.dirname(__file__))
        try:
            prepare_carriers()
        except Exception as error:
            self.log_message("Automation carrier preparation failed: %r" % (error,))
        capabilities = build_capability_document(
            context.application, context.song, registry
        )
        self._clock = PlaybackClock(
            context.song, lambda *args: self._server.publish_event(*args),
            self.log_message,
        )

        def subscribed(names):
            if capabilities["capabilities"][CLOCK_EVENT] and (
                CLOCK_EVENT in names or "*" in names
            ):
                self.schedule_message(1, self._clock.start)

        self._server = RemoteScriptServer(
            self._executor,
            token,
            capabilities,
            logger=self.log_message,
            on_subscribed=subscribed,
            on_client_disconnect=lambda: self.schedule_message(
                1, self._clear_client_resources
            ),
        )
        context.publish_event = self._server.publish_event
        self._server.start()
        self._listeners = LomListenerManager(
            context, self._server.publish_event, logger=self.log_message
        )
        self._listeners.start()
        self._save_observer = LiveSetSaveObserver(
            context, self._server.publish_event, logger=self.log_message
        )
        self._save_observer.start()

    def _clear_client_resources(self):
        self._clock.stop()
        try:
            clear_session_listening_pass(self._runtime_context)
        finally:
            self._subscription_manager.clear()

    def disconnect(self):
        manager = getattr(self._runtime_context, "_workflow_job_manager", None)
        try:
            if manager is not None:
                manager.mark_running_indeterminate()
        finally:
            try:
                clear_session_listening_pass(self._runtime_context)
            finally:
                self._save_observer.stop()
                self._clock.stop()
                self._subscription_manager.stop()
                self._listeners.stop()
                self._server.stop()
                self._executor.close()
                ControlSurface.disconnect(self)
