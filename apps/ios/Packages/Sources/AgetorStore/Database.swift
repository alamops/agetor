import AgetorCrypto
import Foundation
import SQLite3

struct DatabaseError: Error {
    /// SQLite's extended result code.
    let code: Int32

    init(code: Int32) { self.code = code }

    /// What `PRAGMA quick_check` found. A page that can't be read, because the phone was locked at that moment, is no damage, though
    /// SQLite lists it like one: everything would be deleted for it.
    init(check: String) {
        let isUnreadable = check.contains("unable to get the page. error code=") && !check.hasSuffix("=\(SQLITE_CORRUPT)")
        code = isUnreadable ? SQLITE_IOERR : SQLITE_CORRUPT
    }

    var isDamaged: Bool { [SQLITE_CORRUPT, SQLITE_NOTADB].contains(code & 0xFF) }
}

enum SQLValue: Equatable {
    case null
    case integer(Int64)
    case text(String)
    case blob(Bytes)

    static func text(_ value: String?) -> SQLValue { value.map { .text($0) } ?? .null }
    static func date(_ value: Date?) -> SQLValue { value.map { .integer(Int64($0.timeIntervalSince1970 * 1000)) } ?? .null }
    static func blob(_ value: Bytes?) -> SQLValue { value.map { .blob($0) } ?? .null }

    var integer: Int64? { if case .integer(let value) = self { value } else { nil } }
    var text: String? { if case .text(let value) = self { value } else { nil } }
    var blob: Bytes? { if case .blob(let value) = self { value } else { nil } }
    var date: Date? { integer.map { Date(timeIntervalSince1970: Double($0) / 1000) } }
}

/// The system's SQLite. One owner at a time: the `Store` actor.
final class Database {
    private var handle: OpaquePointer?
    /// SQLite copies what is bound to a statement.
    private static let copy = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    init(file: URL) throws {
        var flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX | SQLITE_OPEN_EXRESCODE
        #if os(iOS)
        // Unreadable while the phone is locked, its journal included.
        flags |= SQLITE_OPEN_FILEPROTECTION_COMPLETE
        #endif
        let status = sqlite3_open_v2(file.path, &handle, flags, nil)
        guard status == SQLITE_OK else {
            sqlite3_close_v2(handle)
            throw DatabaseError(code: status)
        }
        sqlite3_busy_timeout(handle, 1000)
    }

    deinit { sqlite3_close_v2(handle) }

    @discardableResult
    func run(_ sql: String, _ values: SQLValue...) throws -> [[SQLValue]] { try run(sql, values) }

    @discardableResult
    func run(_ sql: String, _ values: [SQLValue]) throws -> [[SQLValue]] {
        var statement: OpaquePointer?
        try check(sqlite3_prepare_v2(handle, sql, -1, &statement, nil))
        defer { sqlite3_finalize(statement) }
        for (index, value) in values.enumerated() {
            let position = Int32(index + 1)
            let status =
                switch value {
                case .null: sqlite3_bind_null(statement, position)
                case .integer(let value): sqlite3_bind_int64(statement, position, value)
                case .text(let value): sqlite3_bind_text(statement, position, value, Int32(value.utf8.count), Self.copy)
                case .blob([]): sqlite3_bind_zeroblob(statement, position, 0)
                case .blob(let value):
                    value.withUnsafeBytes { sqlite3_bind_blob64(statement, position, $0.baseAddress, UInt64($0.count), Self.copy) }
                }
            try check(status)
        }
        var rows: [[SQLValue]] = []
        while true {
            let status = sqlite3_step(statement)
            if status == SQLITE_DONE { return rows }
            guard status == SQLITE_ROW else { throw DatabaseError(code: status) }
            rows.append((0..<sqlite3_column_count(statement)).map { column(statement, $0) })
        }
    }

    /// All or nothing.
    func transaction<Result>(_ work: () throws -> Result) throws -> Result {
        try run("BEGIN IMMEDIATE")
        do {
            let result = try work()
            try run("COMMIT")
            return result
        } catch {
            _ = try? run("ROLLBACK")
            throw error
        }
    }

    private func column(_ statement: OpaquePointer?, _ index: Int32) -> SQLValue {
        var count: Int { Int(sqlite3_column_bytes(statement, index)) }
        switch sqlite3_column_type(statement, index) {
        case SQLITE_INTEGER: return .integer(sqlite3_column_int64(statement, index))
        case SQLITE_TEXT:
            return .text(sqlite3_column_text(statement, index).map { String(decoding: UnsafeBufferPointer(start: $0, count: count), as: UTF8.self) } ?? "")
        case SQLITE_BLOB: return .blob(sqlite3_column_blob(statement, index).map { Bytes(UnsafeRawBufferPointer(start: $0, count: count)) } ?? [])
        default: return .null
        }
    }

    private func check(_ status: Int32) throws {
        guard status == SQLITE_OK else { throw DatabaseError(code: status) }
    }
}
