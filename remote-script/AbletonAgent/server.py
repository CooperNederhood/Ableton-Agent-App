"""Authenticated loopback socket server owned by the Remote Script."""

from __future__ import absolute_import, unicode_literals

import socket
import threading

try:
    import queue
except ImportError:  # pragma: no cover - Python 2 compatibility
    import Queue as queue

from .messages import (
    PROTOCOL_VERSION,
    event,
    failure,
    select_protocol_version,
    success,
    validate_request,
)
from .protocol import (
    DEFAULT_MAX_FRAME_BYTES, FrameDecodeError, FrameDecoder, encode_frame,
)

LOOPBACK_HOST = "127.0.0.1"


class RemoteScriptServer(object):
    def __init__(
        self,
        executor,
        authentication_token,
        capability_document,
        port=8765,
        max_outbound=128,
        logger=None,
        on_client_disconnect=None,
        on_subscribed=None,
    ):
        self._executor = executor
        self._authentication_token = authentication_token
        self._capability_document = capability_document
        self._port = port
        self._logger = logger or (lambda _message: None)
        self._on_client_disconnect = on_client_disconnect
        self._on_subscribed = on_subscribed
        self._outbound = queue.Queue(maxsize=max_outbound)
        self._pending_outbound = None
        self._stop_event = threading.Event()
        self._thread = None
        self._server_socket = None
        self._client_socket = None
        self._client_authenticated = False
        self._event_subscriptions = set()
        self._client_generation = 0
        self._event_sequence = 0
        self._event_lock = threading.Lock()

    @property
    def port(self):
        if self._server_socket is None:
            return self._port
        return self._server_socket.getsockname()[1]

    def start(self):
        if self._thread is not None:
            return
        self._server_socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._server_socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._server_socket.bind((LOOPBACK_HOST, self._port))
        self._server_socket.listen(1)
        self._server_socket.settimeout(0.2)
        self._thread = threading.Thread(target=self._run, name="AbletonAgentServer")
        self._thread.daemon = True
        self._thread.start()
        self._logger("Ableton Agent listening on {0}:{1}".format(LOOPBACK_HOST, self.port))

    def stop(self):
        self._stop_event.set()
        for active_socket in (self._client_socket, self._server_socket):
            if active_socket is not None:
                try:
                    active_socket.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                try:
                    active_socket.close()
                except OSError:
                    pass
        if self._thread is not None:
            self._thread.join(timeout=1.0)
        self._thread = None
        self._client_socket = None
        self._client_authenticated = False
        self._event_subscriptions = set()
        self._server_socket = None

    def _run(self):
        while not self._stop_event.is_set():
            try:
                client, _address = self._server_socket.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            self._client_socket = client
            self._client_generation += 1
            self._client_authenticated = False
            self._event_subscriptions = set()
            try:
                self._serve_client(client)
            finally:
                self._clear_pending_outbound()
                try:
                    client.close()
                except OSError:
                    pass
                self._client_socket = None
                self._client_authenticated = False
                self._event_subscriptions = set()
                if self._on_client_disconnect is not None:
                    try:
                        self._on_client_disconnect()
                    except Exception as exc:
                        self._logger(
                            "Client disconnect cleanup failed: {0}".format(exc)
                        )

    def _serve_client(self, client):
        generation = self._client_generation
        client.settimeout(0.05)
        decoder = FrameDecoder()
        authenticated = False
        while not self._stop_event.is_set():
            if not self._flush_outbound(client):
                break
            try:
                chunk = client.recv(65536)
            except socket.timeout:
                continue
            except OSError:
                break
            if not chunk:
                break
            try:
                messages = decoder.push(chunk)
            except FrameDecodeError:
                break
            for request in messages:
                error = validate_request(request)
                if error:
                    self._enqueue(failure(request if isinstance(request, dict) else {}, "invalid_request", error))
                    continue
                if not authenticated:
                    authenticated = self._handle_hello(request)
                    self._client_authenticated = authenticated
                    if authenticated and self._on_subscribed:
                        self._on_subscribed(self._event_subscriptions)
                    continue
                if request["command"] == "system.hello":
                    self._enqueue(failure(request, "invalid_request", "Handshake already completed"))
                    continue
                self._executor.submit(
                    request,
                    lambda message, active_generation=generation: self._enqueue(
                        message, active_generation
                    ),
                )
        self._flush_outbound(client)

    def _handle_hello(self, request):
        if request["command"] != "system.hello":
            self._enqueue(failure(request, "authentication_failed", "system.hello is required"))
            return False
        params = request["params"]
        if params.get("authenticationToken") != self._authentication_token:
            self._enqueue(failure(request, "authentication_failed", "Invalid authentication token"))
            return False
        selected_version = select_protocol_version(
            params.get("supportedProtocolVersions", [])
        )
        if selected_version is None:
            self._enqueue(
                failure(
                    request,
                    "protocol_version_unsupported",
                    "No supported protocol version",
                )
            )
            return False
        capability_document = dict(self._capability_document)
        capability_document["selectedProtocolVersion"] = selected_version
        self._enqueue(success(request, capability_document))
        self._event_subscriptions = set(
            params.get("eventSubscriptions", [])
        )
        return True

    def publish_event(self, name, payload, project_revision=None):
        if (
            not self._client_authenticated
            or (
                name not in self._event_subscriptions
                and "*" not in self._event_subscriptions
            )
        ):
            return False
        with self._event_lock:
            sequence = self._event_sequence
            self._event_sequence += 1
        self._enqueue(
            event(name, sequence, payload, project_revision),
            self._client_generation,
        )
        return True

    def _enqueue(self, message, generation=None):
        try:
            self._outbound.put_nowait(
                (
                    self._client_generation
                    if generation is None
                    else generation,
                    message,
                )
            )
        except queue.Full:
            self._logger("Dropping response because outbound queue is full")

    def _clear_pending_outbound(self):
        if self._pending_outbound is not None:
            self._pending_outbound = None
            self._outbound.task_done()

    def _flush_outbound(self, client):
        while not self._stop_event.is_set():
            if self._pending_outbound is None:
                try:
                    generation, message = self._outbound.get_nowait()
                except queue.Empty:
                    return True
                if generation != self._client_generation:
                    self._outbound.task_done()
                    continue
                try:
                    frame = encode_frame(message)
                except (TypeError, ValueError):
                    self._outbound.task_done()
                    self._logger("Outbound protocol frame encoding failed")
                    return False
                if len(frame) > DEFAULT_MAX_FRAME_BYTES + 4:
                    self._outbound.task_done()
                    self._logger("Outbound protocol frame exceeds byte limit")
                    return False
                self._pending_outbound = (generation, frame, 0)
            generation, frame, offset = self._pending_outbound
            if generation != self._client_generation:
                self._clear_pending_outbound()
                continue
            try:
                written = client.send(memoryview(frame)[offset:offset + 65536])
            except socket.timeout:
                return True
            except OSError:
                self._clear_pending_outbound()
                self._logger("Outbound socket write failed")
                return False
            if written <= 0:
                self._clear_pending_outbound()
                self._logger("Outbound socket closed during write")
                return False
            offset += written
            if offset == len(frame):
                self._clear_pending_outbound()
            else:
                self._pending_outbound = (generation, frame, offset)
        return True
