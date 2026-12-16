import SwiftUI

/// One audio or subtitle track, whichever engine plays it.
nonisolated struct TrackOption: Identifiable, Hashable, Sendable {
    let id: String
    let name: String
    /// Two-letter language code when the file declares one or the name shows it.
    let language: String?
}

/// The viewer's last choice, applied to the next film or episode when it has a
/// matching track.
enum TrackPreferences {
    private static let audioKey = "player.preferredAudio"
    private static let subtitleKey = "player.preferredSubtitle"
    static let off = "off"

    static var audio: String? {
        get { UserDefaults.standard.string(forKey: audioKey) }
        set { UserDefaults.standard.set(newValue, forKey: audioKey) }
    }

    /// `off`, a track key, or nil when the viewer never chose.
    static var subtitle: String? {
        get { UserDefaults.standard.string(forKey: subtitleKey) }
        set { UserDefaults.standard.set(newValue, forKey: subtitleKey) }
    }

    static func key(_ option: TrackOption) -> String {
        option.language ?? option.name.lowercased()
    }

    static func match(_ key: String, in options: [TrackOption]) -> TrackOption? {
        options.first { $0.language == key } ?? options.first { $0.name.lowercased() == key }
    }

    /// Language read from a track name such as "Track 2 - [Italiano]".
    static func language(inName name: String) -> String? {
        let lower = name.lowercased()
        let words: [(String, String)] = [
            ("ital", "it"), ("engl", "en"), ("ingl", "en"), ("span", "es"), ("espa", "es"), ("castel", "es"),
            ("fran", "fr"), ("french", "fr"), ("germ", "de"), ("deut", "de"), ("tedes", "de"),
            ("portu", "pt"), ("roman", "ro"), ("rumen", "ro"), ("turk", "tr"), ("türk", "tr"),
            ("arab", "ar"), ("russ", "ru"), ("polis", "pl"), ("alban", "sq"), ("dutch", "nl"), ("neder", "nl"),
        ]
        if let hit = words.first(where: { lower.contains($0.0) }) { return hit.1 }
        // A bare code in brackets, as in "[it]" or "[eng]".
        if let open = lower.firstIndex(of: "["), let close = lower[open...].firstIndex(of: "]") {
            let code = lower[lower.index(after: open)..<close]
            let map = ["ita": "it", "eng": "en", "spa": "es", "fre": "fr", "fra": "fr", "ger": "de", "deu": "de", "por": "pt", "rum": "ro", "ron": "ro", "tur": "tr"]
            if code.count == 2 { return String(code) }
            if let mapped = map[String(code)] { return mapped }
        }
        return nil
    }
}

/// Audio language and subtitles for what is playing.
struct TracksSheet: View {
    let controller: PlayerController
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section(t("Audio")) {
                    if controller.audioOptions.isEmpty {
                        Text(t("Only one audio track")).foregroundStyle(.secondary)
                    }
                    ForEach(controller.audioOptions) { option in
                        row(option.name, selected: controller.selectedAudio == option.id) {
                            controller.selectAudio(option)
                        }
                    }
                }
                Section {
                    row(t("Off"), selected: controller.selectedSubtitle == nil) {
                        controller.selectSubtitle(nil)
                    }
                    ForEach(controller.subtitleOptions) { option in
                        row(option.name, selected: controller.selectedSubtitle == option.id) {
                            controller.selectSubtitle(option)
                        }
                    }
                } header: {
                    Text(t("Subtitles"))
                } footer: {
                    if controller.subtitleOptions.isEmpty {
                        Text(t("No subtitles in this video."))
                    }
                }
                if controller.canUseAdvancedPlayer {
                    Section {
                        Button {
                            controller.useAdvancedPlayer()
                            dismiss()
                        } label: {
                            Label(t("More languages and subtitles"), systemImage: "waveform.badge.magnifyingglass")
                        }
                    } footer: {
                        Text(t("Reopens the video in the advanced player, which reads every track in the file."))
                    }
                }
            }
            .navigationTitle(t("Audio and subtitles"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(t("Done")) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .preferredColorScheme(.dark)
    }

    private func row(_ title: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button {
            action()
            Haptics.select()
        } label: {
            HStack {
                Text(title).foregroundStyle(.primary)
                Spacer()
                if selected {
                    Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Nova.blue)
                }
            }
            .contentShape(.rect)
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
