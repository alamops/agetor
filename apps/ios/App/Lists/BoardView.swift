import AgetorFeatures
import AgetorModels
import SwiftUI

/// Every task, column by column.
struct BoardView: View {
    @Bindable var place: Place
    @State private var filter = ""
    @SceneStorage("board.closed") private var closed = ""

    var body: some View {
        let columns = Board(place.mac.tasks.values, filter: filter).columns.filter { !$0.tasks.isEmpty }
        List(selection: $place.task) {
            ForEach(columns) { column in
                Section(isExpanded: isOpen(column.title)) {
                    ForEach(column.tasks) { TaskRow(task: $0, mac: place.mac).tag($0.id) }
                } header: {
                    Text("\(column.title) \(column.tasks.count)")
                }
            }
            if filter.isEmpty, place.mac.isConnected {
                Button("Archived", systemImage: "archivebox") { place.panel = .archive }.tint(.primary)
            }
        }
        .listStyle(.sidebar)
        .overlay {
            if columns.isEmpty {
                if filter.isEmpty {
                    NothingToShow(mac: place.mac) {
                        ContentUnavailableView("No tasks yet", systemImage: "tray", description: Text(place.canMakeTasks ? "Make one with the plus above." : "Create one in Agetor on your computer."))
                    }
                } else {
                    ContentUnavailableView.search(text: filter)
                }
            }
        }
        .searchable(text: $filter, prompt: "Filter by title")
        .refreshable { await place.mac.refresh() }
    }

    /// While the user filters, everything that fits is on screen.
    private func isOpen(_ column: String) -> Binding<Bool> {
        Binding {
            !filter.isEmpty || !closed.split(separator: "|").contains(Substring(column))
        } set: { isOpen in
            var names = Set(closed.split(separator: "|").map(String.init))
            if isOpen { names.remove(column) } else { names.insert(column) }
            closed = names.sorted().joined(separator: "|")
        }
    }
}
