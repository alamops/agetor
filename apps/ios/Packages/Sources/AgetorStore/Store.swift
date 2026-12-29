import AgetorCrypto
import AgetorModels
import Foundation
import SQLite3

/// What the phone knows of one paired Mac. None of it is secret; the secrets are in the `Keyring` under the same id.
public struct MacRecord: Sendable, Equatable, Identifiable {
    /// The device id that the Mac gave this phone, in hex.
    public let id: String
    public var name: String
    public let corePublicKey: Bytes
    public var level: RemoteLevel
    public let pairedAt: Date
    public var lastSeen: Date
    /// The newest entry of the Mac's activity log when it was last seen.
    public var auditHead: AuditHead?
    /// `Biometry.enrollment` at the pairing.
    public let enrollment: Bytes?

    public init(
        deviceId: Bytes, name: String, corePublicKey: Bytes, level: RemoteLevel, pairedAt: Date = .now, enrollment: Bytes?
    ) {
        id = deviceId.hex
        self.name = name
        self.corePublicKey = corePublicKey
        self.level = level
        self.pairedAt = pairedAt
        lastSeen = pairedAt
        self.enrollment = enrollment
    }

    fileprivate init?(row: [SQLValue]) {
        guard row.count == 9, let id = row[0].text, let name = row[1].text, let key = row[2].blob, let level = row[3].text.flatMap(RemoteLevel.init),
            let pairedAt = row[4].date, let lastSeen = row[5].date
        else { return nil }
        self.id = id
        self.name = name
        corePublicKey = key
        self.level = level
        self.pairedAt = pairedAt
        self.lastSeen = lastSeen
        if let seq = row[6].integer, let hash = row[7].blob { auditHead = AuditHead(seq: seq, hash: hash) }
        enrollment = row[8].blob
    }

    /// Whether the approve key still signs, by what iOS says about the faces or fingers now (`Biometry.enrollment`).
    public func canApprove(enrollment now: Bytes?) -> Bool { enrollment == nil || enrollment == now }

    /// Whether the log that this head is of can have grown out of the one the phone saw last.
    public func continues(with head: AuditHead?) -> Bool {
        guard let auditHead else { return true }
        guard let head else { return false }
        return head.seq > auditHead.seq || head == auditHead
    }
}

/// Everything that the phone keeps besides its secrets: the paired Macs, the last inbox and board, what was read of the tasks that were
/// open last, and what the user typed and did not send. In one database that iOS encrypts while the phone is locked, that is in no backup
/// and that forgetting a Mac empties of it.
public actor Store {
    public struct Limits: Sendable {
        public var tasks = 20
        public var bytes = 50 << 20
        public init() {}
    }

    public enum Snapshot: String, Sendable { case tasks, inbox, projects }

    private let database: Database
    private let limits: Limits

    /// `folder` belongs to the store alone. When it isn't there, the app was just installed: what an earlier installation left in the
    /// keychain is deleted before anything else happens.
    public init(folder: URL, secrets: any SecretStore, limits: Limits = Limits()) throws {
        self.limits = limits
        let file = folder.appendingPathComponent("agetor.sqlite")
        let files = FileManager.default
        // The database and not the folder: an app that was stopped between the two starts over.
        if !files.fileExists(atPath: file.path) { try secrets.deleteEverything() }
        try Self.makePrivate(folder)
        do {
            database = try Self.open(file)
        } catch let error as DatabaseError where error.isDamaged {
            // Without its database the app can't tell which Mac a key is for. The user pairs again.
            try secrets.deleteEverything()
            for name in try files.contentsOfDirectory(atPath: folder.path) { try files.removeItem(at: folder.appendingPathComponent(name)) }
            database = try Self.open(file)
        }
    }

    private static func makePrivate(_ folder: URL) throws {
        #if os(iOS)
        let attributes: [FileAttributeKey: Any] = [.protectionKey: FileProtectionType.complete]
        #else
        let attributes: [FileAttributeKey: Any] = [.posixPermissions: 0o700]
        #endif
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: attributes)
        // Again, for a folder that was there already. New files take the protection of their folder.
        try FileManager.default.setAttributes(attributes, ofItemAtPath: folder.path)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var folder = folder
        try folder.setResourceValues(values)
    }

    private static func open(_ file: URL) throws -> Database {
        let database = try Database(file: file)
        // Deleted text is overwritten, and its room is given back.
        try database.run("PRAGMA secure_delete = ON")
        try database.run("PRAGMA auto_vacuum = FULL")
        try database.run("PRAGMA foreign_keys = ON")
        // Damage in the middle of the file would show only when a Mac is looked for, at every start of the app.
        let check = try database.run("PRAGMA quick_check(1)").first?.first?.text ?? ""
        guard check == "ok" else { throw DatabaseError(check: check) }
        let version = try database.run("PRAGMA user_version").first?.first?.integer ?? 0
        for (index, migration) in migrations.enumerated().dropFirst(Int(version)) {
            try database.transaction {
                for statement in migration { try database.run(statement) }
                try database.run("PRAGMA user_version = \(index + 1)")
            }
        }
        return database
    }

    /// Append, never change: a phone runs each of them once.
    private static let migrations: [[String]] = [
        [
            """
            CREATE TABLE mac (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, core_public_key BLOB NOT NULL, level TEXT NOT NULL, paired_at INTEGER NOT NULL,
                last_seen INTEGER NOT NULL, audit_seq INTEGER, audit_hash BLOB, enrollment BLOB, push_token BLOB, push_token_at INTEGER
            ) STRICT
            """,
            """
            CREATE TABLE snapshot (
                mac TEXT NOT NULL REFERENCES mac ON DELETE CASCADE, name TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY (mac, name)
            ) STRICT
            """,
            """
            CREATE TABLE opened (
                mac TEXT NOT NULL REFERENCES mac ON DELETE CASCADE, task TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (mac, task)
            ) STRICT
            """,
            """
            CREATE TABLE event (
                mac TEXT NOT NULL, task TEXT NOT NULL, id INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY (mac, task, id),
                FOREIGN KEY (mac, task) REFERENCES opened ON DELETE CASCADE
            ) STRICT
            """,
            """
            CREATE TABLE part (
                mac TEXT NOT NULL, task TEXT NOT NULL, name TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY (mac, task, name),
                FOREIGN KEY (mac, task) REFERENCES opened ON DELETE CASCADE
            ) STRICT
            """,
            """
            CREATE TABLE draft (
                mac TEXT NOT NULL REFERENCES mac ON DELETE CASCADE, task TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY (mac, task)
            ) STRICT
            """,
            "CREATE TABLE setting (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT",
        ]
    ]

    // MARK: Macs

    private static let columns =
        "id, name, core_public_key, level, paired_at, last_seen, audit_seq, audit_hash, enrollment"

    public func macs() throws -> [MacRecord] {
        try database.run("SELECT \(Self.columns) FROM mac ORDER BY paired_at, id").compactMap(MacRecord.init(row:))
    }

    public func save(_ mac: MacRecord) throws {
        let updated = Self.columns.split(separator: ", ").dropFirst().map { "\($0) = excluded.\($0)" }.joined(separator: ", ")
        try database.run(
            "INSERT INTO mac (\(Self.columns)) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET \(updated)",
            .text(mac.id), .text(mac.name), .blob(mac.corePublicKey), .text(mac.level.rawValue), .date(mac.pairedAt), .date(mac.lastSeen),
            mac.auditHead.map { .integer($0.seq) } ?? .null, .blob(mac.auditHead?.hash), .blob(mac.enrollment))
    }

    /// The token that the push gateway has for this Mac, and since when.
    public func pushed(of mac: String) throws -> (token: Bytes, at: Date)? {
        guard let row = try database.run("SELECT push_token, push_token_at FROM mac WHERE id = ?", .text(mac)).first, let token = row[0].blob,
            let at = row[1].date
        else { return nil }
        return (token, at)
    }

    public func setPushed(_ token: Bytes, of mac: String, at now: Date = .now) throws {
        try database.run("UPDATE mac SET push_token = ?, push_token_at = ? WHERE id = ?", .blob(token), .date(now), .text(mac))
    }

    /// Deletes the Mac and all that was read from it. Its keys are the `Keyring`'s to forget.
    public func forget(_ mac: String) throws { try database.run("DELETE FROM mac WHERE id = ?", .text(mac)) }

    // MARK: The inbox and the board

    public func snapshot(_ name: Snapshot, of mac: String) throws -> Bytes? {
        try database.run("SELECT body FROM snapshot WHERE mac = ? AND name = ?", .text(mac), .text(name.rawValue)).first?.first?.blob
    }

    public func save(_ body: Bytes, as name: Snapshot, of mac: String) throws {
        try database.run(
            "INSERT INTO snapshot (mac, name, body) VALUES (?, ?, ?) ON CONFLICT (mac, name) DO UPDATE SET body = excluded.body",
            .text(mac), .text(name.rawValue), .blob(body))
    }

    // MARK: Tasks

    /// The task is on screen: from now on it is the last one to be dropped.
    public func open(_ task: String, of mac: String, at now: Date = .now) throws {
        try database.transaction {
            try database.run(
                "INSERT INTO opened (mac, task, at) VALUES (?, ?, ?) ON CONFLICT (mac, task) DO UPDATE SET at = excluded.at",
                .text(mac), .text(task), .date(now))
            try trim()
        }
    }

    public func events(of task: String, of mac: String) throws -> [(id: Int64, body: Bytes)] {
        try database.run("SELECT id, body FROM event WHERE mac = ? AND task = ? ORDER BY id", .text(mac), .text(task)).compactMap { row in
            guard let id = row[0].integer, let body = row[1].blob else { return nil }
            return (id, body)
        }
    }

    /// `replacing`: these are not a continuation of what is there. Does nothing for a task that isn't open.
    public func save(events: [(id: Int64, body: Bytes)], replacing: Bool = false, of task: String, of mac: String) throws {
        try database.transaction {
            guard try isOpen(task, mac) else { return }
            if replacing { try database.run("DELETE FROM event WHERE mac = ? AND task = ?", .text(mac), .text(task)) }
            for event in events {
                try database.run(
                    "INSERT OR REPLACE INTO event (mac, task, id, body) VALUES (?, ?, ?, ?)", .text(mac), .text(task), .integer(event.id),
                    .blob(event.body))
            }
            try trim()
        }
    }

    /// Something else of a task, such as its facts or an image, by a name of the caller's.
    public func part(_ name: String, of task: String, of mac: String) throws -> Bytes? {
        try database.run("SELECT body FROM part WHERE mac = ? AND task = ? AND name = ?", .text(mac), .text(task), .text(name)).first?.first?.blob
    }

    public func save(_ body: Bytes, as name: String, of task: String, of mac: String) throws {
        try database.transaction {
            guard try isOpen(task, mac) else { return }
            try database.run("INSERT OR REPLACE INTO part (mac, task, name, body) VALUES (?, ?, ?, ?)", .text(mac), .text(task), .text(name), .blob(body))
            try trim()
        }
    }

    private func isOpen(_ task: String, _ mac: String) throws -> Bool {
        try !database.run("SELECT 1 FROM opened WHERE mac = ? AND task = ?", .text(mac), .text(task)).isEmpty
    }

    /// Drops the tasks that were opened longest ago. The newest one stays whatever its size.
    private func trim() throws {
        let tasks = try database.run(
            """
            SELECT mac, task,
                (SELECT COALESCE(SUM(LENGTH(body)), 0) FROM event WHERE event.mac = opened.mac AND event.task = opened.task)
                + (SELECT COALESCE(SUM(LENGTH(body)), 0) FROM part WHERE part.mac = opened.mac AND part.task = opened.task)
            FROM opened ORDER BY at DESC, rowid DESC
            """)
        var bytes = 0
        for (index, row) in tasks.enumerated() {
            bytes += Int(row[2].integer ?? 0)
            if index > 0, index >= limits.tasks || bytes > limits.bytes {
                try database.run("DELETE FROM opened WHERE mac = ? AND task = ?", row[0], row[1])
            }
        }
    }

    // MARK: Drafts

    public func draft(for task: String, of mac: String) throws -> String? {
        try database.run("SELECT text FROM draft WHERE mac = ? AND task = ?", .text(mac), .text(task)).first?.first?.text
    }

    public func save(draft text: String, for task: String, of mac: String) throws {
        if text.isEmpty {
            try database.run("DELETE FROM draft WHERE mac = ? AND task = ?", .text(mac), .text(task))
        } else {
            try database.run(
                "INSERT INTO draft (mac, task, text) VALUES (?, ?, ?) ON CONFLICT (mac, task) DO UPDATE SET text = excluded.text",
                .text(mac), .text(task), .text(text))
        }
    }

    // MARK: Settings

    public func setting(_ name: String) throws -> String? {
        try database.run("SELECT value FROM setting WHERE name = ?", .text(name)).first?.first?.text
    }

    public func set(_ name: String, to value: String?) throws {
        if let value {
            try database.run("INSERT OR REPLACE INTO setting (name, value) VALUES (?, ?)", .text(name), .text(value))
        } else {
            try database.run("DELETE FROM setting WHERE name = ?", .text(name))
        }
    }
}
