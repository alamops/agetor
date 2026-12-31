import AgetorFeatures
import AgetorModels
import SwiftUI

/// Every task, or those of one project, column by column.
struct BoardView: View {
    @Bindable var place: Place
    @State private var filter = ""
    @FocusState private var isFiltering: Bool
    @SceneStorage("board.closed") private var closed = ""

    var body: some View {
        let project = place.shownProject
        let columns = Board(place.mac.tasks.values, of: project?.id, filter: filter).columns.filter { !$0.tasks.isEmpty }
        List(selection: $place.task) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 9) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary).accessibilityHidden(true)
                    TextField("Filter by title", text: $filter).focused($isFiltering).submitLabel(.done).autocorrectionDisabled()
                    if !filter.isEmpty {
                        Button("Clear", systemImage: "xmark.circle.fill") { filter = "" }.labelStyle(.iconOnly).buttonStyle(.plain).foregroundStyle(.secondary)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 11)
                .card(radius: 18)
                if place.projects.count > 1 || project != nil {
                    Picker("Project", selection: Binding { project?.id } set: { place.project = $0 }) {
                        Text("All projects").tag(Project.ID?.none)
                        ForEach(place.projects) { Text($0.name.oneLine).tag(Optional($0.id)) }
                    }
                    .pickerStyle(.menu)
                    .labelsHidden()
                    .padding(.horizontal, 4)
                    .card(radius: 18)
                }
            }
            .bareRow(above: 10)
            .selectionDisabled()
            ForEach(columns) { column in
                let isOpen = isOpen(column.title)
                Button { withAnimation(.snappy) { isOpen.wrappedValue.toggle() } } label: {
                    HStack {
                        PartTitle(text: column.title, count: column.tasks.count, tone: column.tone)
                        Image(systemName: "chevron.down").font(.footnote.weight(.bold)).foregroundStyle(.tertiary).rotationEffect(.degrees(isOpen.wrappedValue ? 0 : -90))
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityValue(isOpen.wrappedValue ? "Open" : "Closed")
                .bareRow(above: 14)
                .selectionDisabled()
                if isOpen.wrappedValue {
                    ForEach(column.tasks) { task in
                        TaskLink(place: place, id: task.id) { TaskRow(task: task, mac: place.mac, isChosen: $0) }.bareRow().tag(task.id)
                    }
                }
            }
            if filter.isEmpty, place.mac.isConnected {
                Button("Archived", systemImage: "archivebox") { place.panel = .archive }.buttonStyle(.other).bareRow(above: 18, below: 16).selectionDisabled()
            }
        }
        .cardList()
        .focusEffectDisabled()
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
        .scrollDismissesKeyboard(.immediately)
        .onChange(of: isFiltering) { place.isFiltering = isFiltering }
        .onDisappear { place.isFiltering = false }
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

extension Board.Column {
    fileprivate var tone: Tone {
        switch id {
        case .running: .works
        case .blocked: .bad
        case .review: .shows
        case .done: .good
        default: .quiet
        }
    }
}
