import AgetorFeatures
import AgetorModels
import SwiftUI

/// Every task, or those of one project, column by column.
struct BoardView: View {
    @Bindable var place: Place
    @State private var filter = ""
    @SceneStorage("board.closed") private var closed = ""

    var body: some View {
        let project = place.shownProject
        let columns = Board(place.mac.tasks.values, of: project?.id, filter: filter).columns.filter { !$0.tasks.isEmpty }
        List(selection: $place.task) {
            if place.projects.count > 1 || project != nil {
                Picker("Project", selection: Binding { project?.id } set: { place.project = $0 }) {
                    Text("All projects").tag(Project.ID?.none)
                    ForEach(place.projects) { Text($0.name.oneLine).tag(Optional($0.id)) }
                }
                .pickerStyle(.menu)
            }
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
                if filter.isEmpty, project != nil {
                    ContentUnavailableView("No tasks in this project", systemImage: "tray")
                } else if filter.isEmpty {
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
