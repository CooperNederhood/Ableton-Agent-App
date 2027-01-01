import AppKit
import AVFoundation
import Carbon
import FluidAudio
import os

struct VoiceEvent: Encodable {
    let phase: String
    let text: String
    let percent: Int?
}

@MainActor
func emit(_ phase: String, _ text: String = "", percent: Int? = nil) {
    // Keep feedback visible when Live is frontmost, without taking focus.
    switch phase {
    case "recording": status.button?.title = "Signature: Listening"
    case "downloading": status.button?.title = "Signature: Downloading Parakeet \(percent ?? 0)%"
    case "loading": status.button?.title = "Signature: Loading Parakeet"
    case "transcribing": status.button?.title = "Signature: Transcribing"
    default: break
    }
    status.isVisible = ["recording", "downloading", "loading", "transcribing"].contains(phase)
    let data = try! JSONEncoder().encode(VoiceEvent(phase: phase, text: text, percent: percent))
    FileHandle.standardOutput.write(data + Data([10]))
}

@MainActor
final class Voice {
    private var recording: (engine: AVAudioEngine, samples: OSAllocatedUnfairLock<[Float]>)?
    private var manager: AsrManager?
    private var downloadPercent: Int?
    private var busy = false
    private var held = false

    func press() {
        guard !held else { return }
        held = true
        guard !busy else {
            NSSound.beep()
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .notDetermined:
            busy = true
            emit("permission")
            Task {
                let granted = await AVCaptureDevice.requestAccess(for: .audio)
                busy = false
                if !granted { denied() }
                else if held { start() }
                else { emit("ready") }
            }
        case .authorized: start()
        default: denied()
        }
    }

    private func denied() {
        emit("error", "Allow microphone access in System Settings > Privacy & Security > Microphone.")
    }

    private func start() {
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            emit("error", "No microphone available. Check your Mac’s sound input.")
            return
        }
        let samples = OSAllocatedUnfairLock(initialState: [Float]())
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { @Sendable buffer, _ in
            guard let channel = buffer.floatChannelData?[0] else { return }
            samples.withLockUnchecked {
                $0.append(contentsOf: UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength)))
            }
        }
        do {
            try engine.start()
            recording = (engine, samples)
            emit("recording")
        } catch {
            input.removeTap(onBus: 0)
            emit("error", "Cannot start microphone: \(error.localizedDescription)")
        }
    }

    func release() {
        held = false
        guard let (engine, samples) = recording else { return }
        recording = nil
        let rate = engine.inputNode.outputFormat(forBus: 0).sampleRate
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        let audio = samples.withLock { $0 }
        guard !audio.isEmpty else {
            emit("error", "No audio captured. Hold Option+Shift+/ while speaking.")
            return
        }
        busy = true
        Task {
            defer { busy = false }
            do {
                let asr = try await recognizer()
                emit("transcribing")
                let mono = try AudioConverter().resample(audio, from: rate)
                var decoder = try TdtDecoderState(decoderLayers: AsrModelVersion.v3.decoderLayers)
                let result = try await asr.transcribe(mono, decoderState: &decoder)
                let text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
                if text.isEmpty { emit("error", "No speech detected. Try again.") }
                else { emit("transcript", text) }
            } catch {
                emit("error", "Voice transcription failed: \(error.localizedDescription)")
            }
        }
    }

    private func recognizer() async throws -> AsrManager {
        if let manager { return manager }
        let path = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        if !AsrModels.modelsExist(at: path, version: .v3) {
            downloadPercent = 0
            defer { downloadPercent = nil }
            emit("downloading", percent: 0)
            try await AsrModels.download(to: path, version: .v3) { progress in
                // FluidAudio reserves the second half for compilation. Ignore cached submodels.
                guard case .downloading(_, let files) = progress.phase, files > 0 else { return }
                let percent = min(100, Int(progress.fractionCompleted * 200))
                Task { @MainActor in
                    guard let previous = self.downloadPercent, percent > previous else { return }
                    self.downloadPercent = percent
                    if percent == 100 { emit("loading") }
                    else { emit("downloading", percent: percent) }
                }
            }
        }
        emit("loading")
        let models = try await AsrModels.load(from: path, version: .v3)
        let asr = AsrManager()
        try await asr.loadModels(models)
        manager = asr
        return asr
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let status = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
let voice = Voice()
// Carbon delivers both edges of this one shortcut without monitoring other keystrokes.
var events = [kEventHotKeyPressed, kEventHotKeyReleased].map {
    EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32($0))
}
let installed = InstallEventHandler(GetApplicationEventTarget(), { _, event, _ in
    MainActor.assumeIsolated {
        if GetEventKind(event) == kEventHotKeyPressed { voice.press() }
        else { voice.release() }
    }
    return noErr
}, events.count, &events, nil, nil)
var hotkey: EventHotKeyRef?
guard installed == noErr,
    RegisterEventHotKey(UInt32(kVK_ANSI_Slash), UInt32(optionKey | shiftKey),
        EventHotKeyID(signature: 0x5349474E, id: 1), GetApplicationEventTarget(), 0, &hotkey) == noErr
else {
    emit("error", "Cannot register Option+Shift+/. Check other apps’ shortcuts.")
    exit(1)
}
FileHandle.standardInput.readabilityHandler = { pipe in
    if pipe.availableData.isEmpty { exit(0) }
}
emit("ready")
app.run()
