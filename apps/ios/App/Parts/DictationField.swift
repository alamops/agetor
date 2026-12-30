import AgetorFeatures
import SwiftUI
import UIKit

extension View {
    /// Puts a microphone beside a text field, and below it what the microphone does.
    func dictates(into text: Binding<String>) -> some View { modifier(Dictates(text: text)) }
}

private struct Dictates: ViewModifier {
    @Binding var text: String
    @State private var field = UUID().uuidString
    @Environment(Dictation.self) private var dictation: Dictation?

    func body(content: Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .bottom, spacing: 8) {
                content
                if let dictation, dictation.isAvailable { DictationButton(dictation: dictation, field: field, text: $text) }
            }
            if let dictation, dictation.field == field { DictationState(dictation: dictation) }
        }
        .onChange(of: text) { dictation?.changed(text, in: field) }
        // The microphone is never on without its button on screen.
        .onDisappear { if let dictation, dictation.field == field { Task { await dictation.finish() } } }
    }
}

private struct DictationButton: View {
    let dictation: Dictation
    let field: String
    @Binding var text: String

    private var phase: Dictation.Phase? { dictation.field == field ? dictation.phase : nil }

    var body: some View {
        Button {
            if phase == nil {
                dictation.start(in: field, read: { text }, write: { text = $0 })
            } else {
                Task { await dictation.finish() }
            }
        } label: {
            Group {
                switch phase {
                case nil: Image(systemName: "mic")
                case .listening: Image(systemName: "stop.circle.fill").foregroundStyle(.red)
                default: ProgressView()
                }
            }
            .font(.title3)
            .frame(minWidth: 28, minHeight: 24)
            .contentShape(.rect.inset(by: -10))
        }
        // In a row of a form any other style takes the taps of the whole row.
        .buttonStyle(.borderless)
        .disabled(phase == .finishing || (phase == nil && dictation.phase != nil))
        .accessibilityLabel(phase == nil ? "Dictate" : "Stop dictating")
        // VoiceOver doesn't talk into the recording.
        .accessibilityAddTraits(.startsMediaSession)
        .accessibilityIdentifier("dictate")
    }
}

private struct DictationState: View {
    let dictation: Dictation
    @Environment(\.openURL) private var openURL

    var body: some View {
        Group {
            switch dictation.phase {
            case .downloading: Text("Getting your language ready. This happens once.")
            case .listening(let since):
                Label {
                    HStack(spacing: 4) {
                        Text("Listening")
                        Text(since, style: .timer).monospacedDigit()
                    }
                } icon: {
                    Image(systemName: "waveform").symbolEffect(.variableColor.iterative)
                }
                .labelStyle(.close)
            case .finishing: Text("Writing the last words…")
            case .starting: EmptyView()
            case nil:
                if let trouble = dictation.trouble {
                    Text(trouble.text)
                    if trouble == .notAllowed {
                        Button("Open Settings") { if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) } }.buttonStyle(.borderless)
                    }
                }
            }
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
    }
}
