// agetor-dictation: Agetor's speech-to-text helper (docs/plans/agetor-whisper.md, section 3.11 "Helper").
//
// A long-lived process linked statically to whisper.cpp. It never touches the microphone: the app records, and sends audio here
// over stdin. It never writes a file, opens a socket, or logs a transcript or a word.
//
//   agetor-dictation --vad <silero-vad.bin>
//
// stdin: one JSON object per line. `detect` and `transcribe` carry `bytes` and are followed by exactly that many raw bytes of
// PCM (s16le, 16 kHz, mono). stdout: one JSON line per request, `{"id":..,"ok":true,..}` or `{"id":..,"error":"<code>"}`, and
// nothing else. stderr: short diagnostics, never a transcript, a word or a path.
//
//   {id, cmd:"verify",     path, bytes, sha256}  -> {id, ok:true}                       or model-missing / model-mismatch
//   {id, cmd:"load",       path, bytes, sha256}  -> {id, ok:true}                       or model-missing / model-mismatch
//   {id, cmd:"detect",     bytes}                -> {id, ok:true, language:"pt"|null}  (null: under 3 s of speech)
//   {id, cmd:"transcribe", bytes, language, words:[..]}
//                                                -> {id, ok:true, text, language, noSpeech}
//   {id, cmd:"cancel",     target}               -> {id, ok:true, found:bool}; the target answers "cancelled"
//   stdin closes                                 -> abort what runs, free the model, exit 0
//   a failed detect or transcribe                -> {id, error:"internal"}, then exit 1 (see fail_and_exit)
//   a load whisper.cpp gave up on (null context) -> {id, error:"internal"|"model-mismatch"}, then exit 1 (see answer_and_exit)
//
// Error codes are the DictationErrorCode strings of src/shared/dictation.ts: model-missing, model-mismatch, too-long, cancelled,
// bad-request, busy, helper-missing (the speech detector file is unusable) and internal.
//
// AGETOR_DICTATION_TRACE=1 adds one stderr line per phase (hash, load, vad, detect, decode) with its duration in ms: for measuring,
// never for content.
//
// A reader thread (main) takes input while one worker thread runs the model, so `cancel` and EOF work at any time. A cancelled
// request is answered by whoever gets there first (the reader at once; the worker is told to stop and stays silent), so the answer
// never waits for the model, and the model stays loaded for the next request.
//
// Trust: a model is opened with O_NOFOLLOW (the data folder is agent-writable), its size is checked, and it is hashed with
// SHA-256 twice: once over the descriptor, and again over the exact bytes whisper.cpp reads from that same descriptor. A second
// digest that differs frees the model and answers model-mismatch, so a file swapped in between never runs.

#include <CommonCrypto/CommonDigest.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <chrono>
#include <condition_variable>
#include <csignal>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <sys/stat.h>
#include <unistd.h>

#include "whisper.h"

namespace {

constexpr size_t kMaxLine = 256 * 1024;                  // a request line: path, hash and a word list
constexpr uint64_t kMaxAudioBytes = 32ull * 1024 * 1024; // 16 minutes; the app caps a recording at 10
constexpr int kSampleRate = 16000;
constexpr double kMinDetectSeconds = 3.0;                // under this much speech, `detect` answers null
constexpr int kMaxGapSamples = kSampleRate / 2;          // at most 0.5 s of the original silence between joined segments
constexpr int kMinSamples = kSampleRate * 3 / 10;        // under 0.3 s there is nothing to detect
// The speech detector runs twice over the same probabilities (see prepare): once with whisper.cpp's own 250 ms minimum, which only
// answers "is there speech at all", and once with this one, which picks the ranges the model hears. The detector decides in 32 ms
// windows and a range must be longer than this, so 60 ms keeps anything two windows (64 ms) long: a spoken "or", "to", "not" or "a"
// (the shortest are about 80 ms), and still drops a single window, which is a click or a breath.
constexpr int kKeepMinSpeechMs = 60;
constexpr int kMaxPromptTokens = 200;
constexpr size_t kMaxPromptBytes = 1100;
constexpr size_t kMaxQueue = 4;
constexpr int kMaxJsonDepth = 8;
constexpr size_t kMaxWords = 1000;
constexpr size_t kHashChunk = 4 * 1024 * 1024;
constexpr int kExitGraceMs = 1200;                       // how long the exit waits for the worker (the app allows 2 s)

std::atomic<bool> g_quit{false};
int g_sig_pipe[2] = {-1, -1}; // a signal handler writes here to wake the reader out of poll()

// The worker raises this when it returns, so the reader can wait for it with a deadline.
std::mutex g_done_mu;
std::condition_variable g_done_cv;
bool g_worker_done = false;

// ---------------------------------------------------------------------------------------------------------------- output

std::mutex g_out_mu;

void write_stdout(const std::string & line) {
    std::lock_guard<std::mutex> lock(g_out_mu);
    const std::string out = line + "\n";
    size_t off = 0;
    while (off < out.size()) {
        const ssize_t n = ::write(1, out.data() + off, out.size() - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            g_quit = true; // the reader of our output is gone
            return;
        }
        off += static_cast<size_t>(n);
    }
}

// Phase timings for measuring (docs/plans/agetor-whisper.md G2): only when AGETOR_DICTATION_TRACE=1, and only names and
// durations, never audio, text, words or paths.
bool trace_on() {
    static const bool on = [] { const char * v = getenv("AGETOR_DICTATION_TRACE"); return v && strcmp(v, "1") == 0; }();
    return on;
}

struct Phase {
    const char * name;
    std::chrono::steady_clock::time_point t0 = std::chrono::steady_clock::now();
    explicit Phase(const char * n) : name(n) {}
    ~Phase() {
        if (!trace_on()) return;
        const long ms = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - t0).count();
        char line[96];
        snprintf(line, sizeof line, "agetor-dictation: trace %s %ldms\n", name, ms);
        ssize_t ignored = ::write(2, line, strlen(line));
        (void) ignored;
    }
};

// A measured count, for AGETOR_DICTATION_TRACE=1 only: a name and a number, never audio, text, words or paths.
void trace_num(const char * name, long value) {
    if (!trace_on()) return;
    char line[96];
    snprintf(line, sizeof line, "agetor-dictation: trace %s %ld\n", name, value);
    ssize_t ignored = ::write(2, line, strlen(line));
    (void) ignored;
}

void diag(const char * msg) {
    std::string line = std::string("agetor-dictation: ") + msg + "\n";
    ssize_t ignored = ::write(2, line.data(), line.size());
    (void) ignored;
}

// A UTF-8 string safe to put in JSON: invalid bytes are dropped (whisper can cut a character between tokens).
std::string json_quote(const std::string & s) {
    std::string out = "\"";
    const auto * p = reinterpret_cast<const unsigned char *>(s.data());
    const size_t n = s.size();
    size_t i = 0;
    while (i < n) {
        const unsigned char c = p[i];
        size_t len = 0;
        if (c < 0x80) len = 1;
        else if (c >= 0xC2 && c <= 0xDF) len = 2;
        else if (c >= 0xE0 && c <= 0xEF) len = 3;
        else if (c >= 0xF0 && c <= 0xF4) len = 4;
        bool ok = len != 0 && i + len <= n;
        for (size_t k = 1; ok && k < len; k++) ok = (p[i + k] & 0xC0) == 0x80;
        if (ok && len == 3) {
            const unsigned cp = ((c & 0x0Fu) << 12) | ((p[i + 1] & 0x3Fu) << 6) | (p[i + 2] & 0x3Fu);
            ok = cp >= 0x800 && !(cp >= 0xD800 && cp <= 0xDFFF);
        } else if (ok && len == 4) {
            const unsigned cp = ((c & 0x07u) << 18) | ((p[i + 1] & 0x3Fu) << 12) | ((p[i + 2] & 0x3Fu) << 6) | (p[i + 3] & 0x3Fu);
            ok = cp >= 0x10000 && cp <= 0x10FFFF;
        }
        if (!ok) { i++; continue; }
        if (len == 1) {
            switch (c) {
                case '"':  out += "\\\""; break;
                case '\\': out += "\\\\"; break;
                case '\n': out += "\\n"; break;
                case '\r': out += "\\r"; break;
                case '\t': out += "\\t"; break;
                default:
                    if (c < 0x20 || c == 0x7F) {
                        char buf[8];
                        snprintf(buf, sizeof buf, "\\u%04x", c);
                        out += buf;
                    } else {
                        out += static_cast<char>(c);
                    }
            }
        } else {
            out.append(reinterpret_cast<const char *>(p + i), len);
        }
        i += len;
    }
    out += "\"";
    return out;
}

// ------------------------------------------------------------------------------------------------------------------ JSON

struct Json {
    enum Type { Null, Bool, Num, Str, Arr, Obj } type = Null;
    bool b = false;
    double num = 0;
    std::string str;
    std::vector<Json> arr;
    std::vector<std::pair<std::string, Json>> obj;

    const Json * get(const char * key) const {
        if (type != Obj) return nullptr;
        for (const auto & kv : obj) if (kv.first == key) return &kv.second;
        return nullptr;
    }
};

class JsonParser {
public:
    explicit JsonParser(const std::string & s) : s_(s) {}

    bool parse(Json & out) {
        if (!value(out, 0)) return false;
        ws();
        return i_ == s_.size();
    }

private:
    const std::string & s_;
    size_t i_ = 0;

    void ws() { while (i_ < s_.size() && (s_[i_] == ' ' || s_[i_] == '\t' || s_[i_] == '\r' || s_[i_] == '\n')) i_++; }

    bool lit(const char * w) {
        const size_t n = strlen(w);
        if (s_.compare(i_, n, w) != 0) return false;
        i_ += n;
        return true;
    }

    static void put_utf8(std::string & o, unsigned cp) {
        if (cp < 0x80) o += static_cast<char>(cp);
        else if (cp < 0x800) { o += static_cast<char>(0xC0 | (cp >> 6)); o += static_cast<char>(0x80 | (cp & 0x3F)); }
        else if (cp < 0x10000) {
            o += static_cast<char>(0xE0 | (cp >> 12)); o += static_cast<char>(0x80 | ((cp >> 6) & 0x3F)); o += static_cast<char>(0x80 | (cp & 0x3F));
        } else {
            o += static_cast<char>(0xF0 | (cp >> 18)); o += static_cast<char>(0x80 | ((cp >> 12) & 0x3F));
            o += static_cast<char>(0x80 | ((cp >> 6) & 0x3F)); o += static_cast<char>(0x80 | (cp & 0x3F));
        }
    }

    bool hex4(unsigned & v) {
        if (i_ + 4 > s_.size()) return false;
        v = 0;
        for (int k = 0; k < 4; k++) {
            const char c = s_[i_++];
            v <<= 4;
            if (c >= '0' && c <= '9') v |= static_cast<unsigned>(c - '0');
            else if (c >= 'a' && c <= 'f') v |= static_cast<unsigned>(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') v |= static_cast<unsigned>(c - 'A' + 10);
            else return false;
        }
        return true;
    }

    bool string(std::string & out) {
        if (i_ >= s_.size() || s_[i_] != '"') return false;
        i_++;
        while (i_ < s_.size()) {
            const char c = s_[i_++];
            if (c == '"') return true;
            if (static_cast<unsigned char>(c) < 0x20) return false;
            if (c != '\\') { out += c; continue; }
            if (i_ >= s_.size()) return false;
            const char e = s_[i_++];
            switch (e) {
                case '"': out += '"'; break;
                case '\\': out += '\\'; break;
                case '/': out += '/'; break;
                case 'b': out += '\b'; break;
                case 'f': out += '\f'; break;
                case 'n': out += '\n'; break;
                case 'r': out += '\r'; break;
                case 't': out += '\t'; break;
                case 'u': {
                    unsigned cp;
                    if (!hex4(cp)) return false;
                    if (cp >= 0xD800 && cp <= 0xDBFF) {
                        // A valid pair is one astral character. A high surrogate with no low one after it is U+FFFD, and the
                        // escape that follows (if any) is read on its own: one bad word must not end the session.
                        const size_t save = i_;
                        unsigned lo = 0;
                        if (i_ + 2 <= s_.size() && s_[i_] == '\\' && s_[i_ + 1] == 'u') {
                            i_ += 2;
                            if (hex4(lo) && lo >= 0xDC00 && lo <= 0xDFFF) {
                                cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                            } else {
                                i_ = save;
                                cp = 0xFFFD;
                            }
                        } else {
                            cp = 0xFFFD;
                        }
                    } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
                        cp = 0xFFFD; // a low surrogate on its own
                    }
                    put_utf8(out, cp);
                    break;
                }
                default: return false;
            }
        }
        return false;
    }

    bool value(Json & out, int depth) {
        if (depth > kMaxJsonDepth) return false;
        ws();
        if (i_ >= s_.size()) return false;
        const char c = s_[i_];
        if (c == '{') {
            i_++;
            out.type = Json::Obj;
            ws();
            if (i_ < s_.size() && s_[i_] == '}') { i_++; return true; }
            for (;;) {
                ws();
                std::string key;
                if (!string(key)) return false;
                ws();
                if (i_ >= s_.size() || s_[i_++] != ':') return false;
                Json v;
                if (!value(v, depth + 1)) return false;
                out.obj.emplace_back(std::move(key), std::move(v));
                ws();
                if (i_ >= s_.size()) return false;
                const char d = s_[i_++];
                if (d == '}') return true;
                if (d != ',') return false;
            }
        }
        if (c == '[') {
            i_++;
            out.type = Json::Arr;
            ws();
            if (i_ < s_.size() && s_[i_] == ']') { i_++; return true; }
            for (;;) {
                Json v;
                if (!value(v, depth + 1)) return false;
                out.arr.push_back(std::move(v));
                ws();
                if (i_ >= s_.size()) return false;
                const char d = s_[i_++];
                if (d == ']') return true;
                if (d != ',') return false;
            }
        }
        if (c == '"') { out.type = Json::Str; return string(out.str); }
        if (c == 't') { out.type = Json::Bool; out.b = true; return lit("true"); }
        if (c == 'f') { out.type = Json::Bool; out.b = false; return lit("false"); }
        if (c == 'n') { out.type = Json::Null; return lit("null"); }
        if (c == '-' || (c >= '0' && c <= '9')) {
            const size_t start = i_;
            if (s_[i_] == '-') i_++;
            while (i_ < s_.size() && ((s_[i_] >= '0' && s_[i_] <= '9') || s_[i_] == '.' || s_[i_] == 'e' || s_[i_] == 'E' || s_[i_] == '+' || s_[i_] == '-')) i_++;
            const std::string tok = s_.substr(start, i_ - start);
            char * end = nullptr;
            out.num = strtod(tok.c_str(), &end);
            out.type = Json::Num;
            return end != nullptr && *end == '\0' && !tok.empty();
        }
        return false;
    }
};

// A request id echoed back as JSON: a string or an integer; anything else is null.
std::string id_to_json(const Json * id) {
    if (!id) return "null";
    if (id->type == Json::Str) return json_quote(id->str);
    if (id->type == Json::Num) {
        // An integer the app's JSON.parse reads back exactly (|n| <= 2^53); a fraction, an infinity or anything larger
        // cannot be echoed as a number (and a cast of it to int64 would be undefined), so it answers as null.
        constexpr double kMaxExactId = 9007199254740992.0;
        const double n = id->num;
        if (!(n >= -kMaxExactId && n <= kMaxExactId) || n != std::floor(n)) return "null";
        char buf[40];
        snprintf(buf, sizeof buf, "%lld", static_cast<long long>(n));
        return buf;
    }
    return "null";
}

// ---------------------------------------------------------------------------------------------------------------- requests

enum class Cmd { Verify, Load, Detect, Transcribe };

struct Req {
    Cmd cmd = Cmd::Verify;
    std::string id_json = "null";
    std::string path;                     // verify, load
    uint64_t model_bytes = 0;             // verify, load
    std::string sha256;                   // verify, load (lowercase hex)
    std::string language = "auto";        // transcribe
    std::vector<std::string> words;       // transcribe
    std::vector<int16_t> pcm;             // detect, transcribe
    std::atomic<bool> answered{false};
    std::atomic<bool> cancelled{false};
};

using ReqPtr = std::shared_ptr<Req>;

bool aborted(const Req & r) { return g_quit.load() || r.cancelled.load(); }

// Test seam (docs/architecture/testing-seams.md): AGETOR_DICTATION_FAIL_INFERENCE=detect|language|decode|decode-freed|throw|open|stat|read|
// load-read-last|load-read-early|vad-init-once makes that step report the failure a Metal error or a disk error would (`detect`: the language step
// of a `detect`; `language`: the language step of a `transcribe`; `decode`: whisper_full failing; `decode-freed`: whisper_full
// returning -7, which has already freed the state; `throw`: an exception out of a detect or transcribe; `open`, `stat`, `read`:
// opening, fstat-ing or reading the model file failing with EIO; `load-read-last`: only the last read whisper.cpp makes while it
// loads the model (the last tensor) fails with EIO, though the bytes are still on the disk; `load-read-early`: every read past the middle
// of the model fails with EIO, so whisper.cpp gives up after it allocated the model's buffers and the helper must exit (R5-N8); `vad-init-once`: the first start of the
// speech detector fails and later ones succeed). A mode may carry a pause, `<site>:<ms>` (`decode-freed:1500`): an inference site
// then waits that long before it reports its failure, so a test can land a `cancel` after the work started instead of racing it.
// Honored only outside a release build (a build that defines AGETOR_RELEASE_BUILD has no seam at all) and only under
// NODE_ENV=test or AGETOR_E2E_HARNESS_SEAMS=1, the rule the app's own seams follow.
bool injected_failure(const char * site) {
#ifdef AGETOR_RELEASE_BUILD
    (void) site;
    return false;
#else
    struct Mode {
        std::string site;
        long pause_ms = 0;
    };
    static const Mode mode = [] {
        Mode m;
        const char * on = getenv("AGETOR_DICTATION_FAIL_INFERENCE");
        const char * env = getenv("NODE_ENV");
        const char * harness = getenv("AGETOR_E2E_HARNESS_SEAMS");
        const bool allowed = (env && strcmp(env, "test") == 0) || (harness && strcmp(harness, "1") == 0);
        if (on && allowed) {
            m.site = on;
            const size_t colon = m.site.find(':');
            if (colon != std::string::npos) {
                m.pause_ms = std::max(0L, std::min(30000L, strtol(m.site.c_str() + colon + 1, nullptr, 10)));
                m.site.resize(colon);
            }
        }
        return m;
    }();
    if (mode.site.empty() || mode.site != site) return false;
    if (mode.pause_ms > 0 && (strcmp(site, "detect") == 0 || strcmp(site, "language") == 0 || strcmp(site, "decode") == 0 || strcmp(site, "decode-freed") == 0)) {
        std::this_thread::sleep_for(std::chrono::milliseconds(mode.pause_ms));
    }
    return true;
#endif
}

// One answer per request: whoever flips `answered` first writes it.
void answer(Req & r, const std::string & body) {
    if (r.answered.exchange(true)) return;
    write_stdout("{\"id\":" + r.id_json + "," + body + "}");
}

void answer_error(Req & r, const char * code) { answer(r, std::string("\"error\":\"") + code + "\""); }

void reply_raw(const std::string & id_json, const std::string & body) { write_stdout("{\"id\":" + id_json + "," + body + "}"); }

// A detect or transcribe that fails (not one that is stopped: that answers `cancelled`) ends the process. ggml's Metal backend keeps a
// sticky error flag after one failed command buffer ("recreate the backend to recover"), and whisper_full returning -7 has already
// freed the state the context still points at, so nothing run on this context afterwards can be trusted. The answer goes out first,
// then the process leaves without freeing anything (a free over a failed backend aborts); the client sees EOF and the next request
// starts a fresh helper, which loads the model again. Every `internal` answer to an inference request goes through here.
[[noreturn]] void fail_and_exit(Req & r) {
    answer_error(r, "internal");
    diag("inference failed; exiting so that the next request starts a clean helper");
    std::lock_guard<std::mutex> lock(g_out_mu); // never cut a line another thread is writing
    _exit(1);
}

// Answers a load that left whisper.cpp's buffers allocated and unreachable (see do_load), then ends the process the way fail_and_exit
// does: nothing is freed (the leak is the reason), the kernel reclaims it, and the client sees EOF and starts a clean helper.
[[noreturn]] void answer_and_exit(Req & r, const char * code) {
    answer_error(r, code);
    diag("a load failed inside whisper.cpp; exiting so that its buffers do not stay allocated");
    std::lock_guard<std::mutex> lock(g_out_mu); // never cut a line another thread is writing
    _exit(1);
}

// The `internal` answer for any request that ends in an error nobody expected: an inference request ends the process (above), a
// verify or a load (which touch no inference state) answers and carries on.
void internal_error(Req & r) {
    if (r.cmd == Cmd::Detect || r.cmd == Cmd::Transcribe) fail_and_exit(r);
    answer_error(r, "internal");
}

std::mutex g_q_mu;
std::condition_variable g_q_cv;
std::deque<ReqPtr> g_queue;
ReqPtr g_current;

// ------------------------------------------------------------------------------------------------------- model integrity

std::string hex_of(const unsigned char * d, size_t n) {
    static const char * digits = "0123456789abcdef";
    std::string out;
    out.reserve(n * 2);
    for (size_t i = 0; i < n; i++) { out += digits[d[i] >> 4]; out += digits[d[i] & 15]; }
    return out;
}

struct Sha256 {
    CC_SHA256_CTX ctx;
    Sha256() { CC_SHA256_Init(&ctx); }
    void update(const void * p, size_t n) {
        const auto * c = static_cast<const unsigned char *>(p);
        while (n > 0) {
            const size_t k = std::min<size_t>(n, 1u << 30);
            CC_SHA256_Update(&ctx, c, static_cast<CC_LONG>(k));
            c += k;
            n -= k;
        }
    }
    std::string finish() {
        unsigned char d[CC_SHA256_DIGEST_LENGTH];
        CC_SHA256_Final(d, &ctx);
        return hex_of(d, sizeof d);
    }
};

struct Fd {
    int fd = -1;
    Fd() = default;
    explicit Fd(int f) : fd(f) {}
    Fd(const Fd &) = delete;
    Fd & operator=(const Fd &) = delete;
    ~Fd() { if (fd >= 0) ::close(fd); }
};

enum class Check { Ok, Missing, Mismatch, Cancelled, Error };

bool valid_sha256(const std::string & s) {
    if (s.size() != 64) return false;
    for (char c : s) if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
    return true;
}

// pread into `buf` until `n` bytes or EOF. Returns the bytes read, or -1 on an error.
ssize_t pread_full(int fd, void * buf, size_t n, off_t off) {
    if (injected_failure("read")) { errno = EIO; return -1; }
    size_t got = 0;
    while (got < n) {
        const ssize_t r = ::pread(fd, static_cast<char *>(buf) + got, n - got, off + static_cast<off_t>(got));
        if (r < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (r == 0) break;
        got += static_cast<size_t>(r);
    }
    return static_cast<ssize_t>(got);
}

// Opens a model without following a symlink at its last component, and checks it is a regular file of the cataloged size.
Check open_model(const Req & r, Fd & out) {
    if (r.path.empty() || r.path.size() > 4096 || r.path[0] != '/' || r.path.find('\0') != std::string::npos) return Check::Missing;
    // O_NONBLOCK: a FIFO planted at the path must not block the open (it is refused just below).
    const int fd = injected_failure("open") ? -1 : ::open(r.path.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0) {
        const int why = injected_failure("open") ? EIO : errno;
        // Absent, not a folder path, a symlink (ELOOP) or not ours to read: the model is not there. Anything else (a disk error, no
        // descriptors left, no memory) says nothing about the file, so it is an error, never a verdict on the model.
        return (why == ENOENT || why == ENOTDIR || why == ELOOP || why == EACCES || why == EPERM) ? Check::Missing : Check::Error;
    }
    out.fd = fd;
    struct stat st;
    if (injected_failure("stat") || ::fstat(fd, &st) != 0) return Check::Error;
    if (!S_ISREG(st.st_mode)) return Check::Missing;
    if (static_cast<uint64_t>(st.st_size) != r.model_bytes) return Check::Mismatch;
    return Check::Ok;
}

// Hashes exactly [off, model_bytes) of the file and requires nothing after it. `h` carries the digest so far.
Check hash_rest(const Req & r, int fd, uint64_t off, Sha256 & h) {
    std::vector<char> buf(kHashChunk);
    while (off < r.model_bytes) {
        if (aborted(r)) return Check::Cancelled;
        const size_t want = static_cast<size_t>(std::min<uint64_t>(buf.size(), r.model_bytes - off));
        const ssize_t got = pread_full(fd, buf.data(), want, static_cast<off_t>(off));
        if (got < 0) return Check::Error; // the disk failed: that says nothing about the file's bytes, so it is never a mismatch
        if (static_cast<size_t>(got) != want) return Check::Mismatch; // shrank under us
        h.update(buf.data(), want);
        off += want;
    }
    char extra;
    const ssize_t more = pread_full(fd, &extra, 1, static_cast<off_t>(r.model_bytes));
    if (more < 0) return Check::Error;
    if (more != 0) return Check::Mismatch; // grew
    return Check::Ok;
}

// ---------------------------------------------------------------------------------------------------------- model + audio

whisper_context * g_ctx = nullptr;
whisper_vad_context * g_vad = nullptr;
std::string g_vad_path;
int g_threads = 4;

// The vocabulary ids of the tokens the symbol policy can ever suppress, found once per loaded model (see nst_filter_ids).
std::unordered_map<std::string, int> g_nst_ids;
const whisper_context * g_nst_owner = nullptr;

void free_model() {
    if (g_ctx) { whisper_free(g_ctx); g_ctx = nullptr; }
    g_nst_owner = nullptr; // a later model may be allocated at the same address with another vocabulary
    g_nst_ids.clear();
}

// A failed start is never remembered: the next request tries again (a start that failed for a moment, such as no memory left or the
// file busy, must not make every later request answer `helper-missing` for the life of the process). A file that is really gone
// fails fast each time.
whisper_vad_context * vad_context() {
    if (g_vad) return g_vad;
    static bool spent = false; // the `vad-init-once` seam fails the first start only
    if (!spent && injected_failure("vad-init-once")) { spent = true; return nullptr; }
    whisper_vad_context_params p = whisper_vad_default_context_params();
    p.use_gpu = false;
    // One thread: the model is tiny, and ggml's thread pool spins at every barrier, which is very slow on a busy CPU.
    p.n_threads = 1;
    g_vad = whisper_vad_init_from_file_with_params(g_vad_path.c_str(), p);
    return g_vad;
}

struct LoaderState {
    int fd = -1;
    uint64_t pos = 0;
    bool eof = false;
    bool stopped = false;
    bool failed = false; // a read hit a disk error: the bytes it should have filled are not in whisper.cpp's buffers
    const Req * req = nullptr;
    Sha256 hash;
};

whisper_context * load_hashing(LoaderState & ls) {
    whisper_model_loader loader = {};
    loader.context = &ls;
    loader.read = [](void * c, void * out, size_t n) -> size_t {
        auto * s = static_cast<LoaderState *>(c);
        if (aborted(*s->req)) { s->stopped = true; s->eof = true; return 0; }
        // `load-read-last` (test seam): the last read of the file fails, though its bytes are on the disk.
        // `load-read-early`: the first read past the middle of the file fails, so whisper.cpp has allocated the model's buffers
        // and then gives up ("not all tensors loaded"): the case where it leaks them (R5-N8).
        const bool injected = (injected_failure("load-read-last") && s->pos + n >= s->req->model_bytes) ||
                              (injected_failure("load-read-early") && s->pos >= s->req->model_bytes / 2);
        const ssize_t got = injected ? -1 : pread_full(s->fd, out, n, static_cast<off_t>(s->pos));
        if (got < 0) { s->failed = true; s->eof = true; return 0; }
        s->hash.update(out, static_cast<size_t>(got));
        s->pos += static_cast<uint64_t>(got);
        if (static_cast<size_t>(got) < n) s->eof = true;
        return n;
    };
    loader.eof = [](void * c) -> bool { return static_cast<LoaderState *>(c)->eof; };
    loader.close = [](void *) {};
    whisper_context_params cp = whisper_context_default_params();
    cp.use_gpu = true;
    return whisper_init_with_params(&loader, cp);
}

void do_verify(Req & r) {
    Fd f;
    Check c = open_model(r, f);
    if (c == Check::Ok) {
        Sha256 h;
        c = hash_rest(r, f.fd, 0, h);
        if (c == Check::Ok && h.finish() != r.sha256) c = Check::Mismatch;
    }
    switch (c) {
        case Check::Ok: answer(r, "\"ok\":true"); break;
        case Check::Missing: answer_error(r, "model-missing"); break;
        case Check::Mismatch: answer_error(r, "model-mismatch"); break;
        case Check::Cancelled: answer_error(r, "cancelled"); break;
        case Check::Error: diag("could not read the model"); answer_error(r, "internal"); break;
    }
}

void do_load(Req & r) {
    // A load always starts from nothing loaded: whatever it answers, no earlier model is left behind that the caller
    // believes was replaced, and the old one's memory is free before the new one comes in.
    free_model();
    Fd f;
    Check c = open_model(r, f);
    if (c == Check::Ok) {
        Phase phase("hash");
        Sha256 first;
        c = hash_rest(r, f.fd, 0, first);
        if (c == Check::Ok && first.finish() != r.sha256) c = Check::Mismatch;
    }
    if (c == Check::Missing) return answer_error(r, "model-missing");
    if (c == Check::Mismatch) return answer_error(r, "model-mismatch");
    if (c == Check::Cancelled) return answer_error(r, "cancelled");
    if (c == Check::Error) { diag("could not read the model"); return answer_error(r, "internal"); }

    // The second pass: whisper.cpp reads the model through this descriptor and we hash what it reads.
    LoaderState ls;
    ls.fd = f.fd;
    ls.req = &r;
    whisper_context * ctx;
    {
        Phase phase("load");
        ctx = load_hashing(ls);
    }
    if (ls.failed) {
        // Never a good load: `hash_rest` below would read the same bytes again from the disk, find them intact and pass a model
        // whose last tensor was never filled. It is an `internal` (a read error), never a `model-mismatch`: the file may be fine,
        // and the core deletes a model on a mismatch.
        c = Check::Error;
    } else if (ctx && !ls.stopped && ls.pos <= r.model_bytes) {
        // Bytes whisper.cpp did not consume still belong to the file the catalog hashed.
        c = hash_rest(r, f.fd, ls.pos, ls.hash);
    } else {
        c = ls.stopped ? Check::Cancelled : Check::Ok;
    }
    if (c == Check::Ok && ctx && ls.hash.finish() != r.sha256) c = Check::Mismatch;
    if (ctx == nullptr || c != Check::Ok) {
        if (ctx) whisper_free(ctx);
        if (c == Check::Cancelled || ls.stopped) return answer_error(r, "cancelled");
        // From here on, a null `ctx` is a load whisper.cpp gave up on after it may have allocated the model's buffers (up to 574 MB):
        // it does `delete ctx` without freeing them and hands us nothing to free (R5-N8), so the process leaves after the answer
        // instead of carrying the leak until it ends. A non-null `ctx` was freed above, and the helper lives on.
        const bool leaked = ctx == nullptr;
        if (c == Check::Mismatch) return leaked ? answer_and_exit(r, "model-mismatch") : answer_error(r, "model-mismatch");
        if (c == Check::Error) {
            diag("could not read the model");
            return leaked ? answer_and_exit(r, "internal") : answer_error(r, "internal");
        }
        // The file matched twice, so the bytes are the cataloged ones and whisper.cpp still refused them (or Metal failed).
        // If the file changed during the load, finish the hash to say so.
        Sha256 h;
        Check again = hash_rest(r, f.fd, 0, h);
        if (again == Check::Ok && h.finish() != r.sha256) again = Check::Mismatch;
        if (again == Check::Mismatch) return answer_and_exit(r, "model-mismatch");
        if (again == Check::Error) { diag("could not read the model"); return answer_and_exit(r, "internal"); }
        diag("model rejected by whisper.cpp");
        return answer_and_exit(r, "internal");
    }
    g_ctx = ctx;
    if (aborted(r)) { free_model(); return answer_error(r, "cancelled"); }
    answer(r, "\"ok\":true");
}

struct Prepared {
    std::vector<float> samples; // speech only, segments joined by at most 0.5 s of their original silence
    double speech_sec = 0;      // the speech the detector's own gate found (250 ms and longer): what `detect` counts
    double joined_sec = 0;
    bool any = false;
};

enum class Prep { Ok, Failed, Cancelled };

using Ranges = std::vector<std::pair<size_t, size_t>>; // [start, end) in samples

// The segments come back in centiseconds.
Ranges ranges_of(whisper_vad_segments * segs, size_t n) {
    Ranges ranges;
    const int count = whisper_vad_segments_n_segments(segs);
    for (int i = 0; i < count; i++) {
        const double t0 = whisper_vad_segments_get_segment_t0(segs, i);
        const double t1 = whisper_vad_segments_get_segment_t1(segs, i);
        size_t s = static_cast<size_t>(std::max(0.0, t0 / 100.0 * kSampleRate + 0.5));
        size_t e = static_cast<size_t>(std::max(0.0, t1 / 100.0 * kSampleRate + 0.5));
        s = std::min(s, n);
        e = std::min(e, n);
        if (e > s) ranges.emplace_back(s, e);
    }
    return ranges;
}

// What the model hears. The speech detector runs over the audio once; its probabilities are then cut into ranges twice:
//   1. with whisper.cpp's own defaults (a range must outlast 250 ms): the gate. No range here means silence, noise or a click, and
//      the request answers "no speech" without the model hearing anything.
//   2. only once the gate has passed, with kKeepMinSpeechMs: the ranges that are kept. A word of 250 ms or less between two pauses
//      ("or", "to", "not") is a range of its own here, where the defaults drop it and the join below, which keeps at most 0.5 s of
//      silence after a kept range, would cut it out of the audio.
Prep prepare(const Req & r, Prepared & out) {
    const size_t n = r.pcm.size();
    if (n < static_cast<size_t>(kMinSamples)) return Prep::Ok; // nothing to hear
    std::vector<float> f(n);
    for (size_t i = 0; i < n; i++) f[i] = static_cast<float>(r.pcm[i]) / 32768.0f;

    whisper_vad_context * vctx = vad_context();
    if (!vctx) return Prep::Failed;
    if (aborted(r)) return Prep::Cancelled;
    Phase phase("vad");
    whisper_vad_params gate = whisper_vad_default_params();
    whisper_vad_segments * segs = whisper_vad_segments_from_samples(vctx, gate, f.data(), static_cast<int>(n));
    if (!segs) return Prep::Failed;
    const Ranges found = ranges_of(segs, n);
    whisper_vad_free_segments(segs);
    if (found.empty()) return Prep::Ok;

    size_t speech = 0;
    for (const auto & range : found) speech += range.second - range.first;

    // The same probabilities again (they stay in the context), with the shorter minimum.
    whisper_vad_params keep_params = gate;
    keep_params.min_speech_duration_ms = kKeepMinSpeechMs;
    whisper_vad_segments * kept_segs = whisper_vad_segments_from_probs(vctx, keep_params);
    if (!kept_segs) return Prep::Failed;
    Ranges ranges = ranges_of(kept_segs, n);
    whisper_vad_free_segments(kept_segs);
    if (ranges.empty()) ranges = found; // cannot happen (a shorter minimum finds everything the gate found); never lose the gate's speech

    for (size_t i = 0; i < ranges.size(); i++) {
        out.samples.insert(out.samples.end(), f.begin() + static_cast<long>(ranges[i].first), f.begin() + static_cast<long>(ranges[i].second));
        if (i + 1 < ranges.size()) {
            const size_t gap = ranges[i + 1].first > ranges[i].second ? ranges[i + 1].first - ranges[i].second : 0;
            const size_t keep = std::min<size_t>(gap, kMaxGapSamples);
            out.samples.insert(out.samples.end(), f.begin() + static_cast<long>(ranges[i].second), f.begin() + static_cast<long>(ranges[i].second + keep));
        }
    }
    out.any = true;
    out.speech_sec = static_cast<double>(speech) / kSampleRate;
    out.joined_sec = static_cast<double>(out.samples.size()) / kSampleRate;
    trace_num("ranges", static_cast<long>(ranges.size()));
    trace_num("speech-ms", std::lround(out.speech_sec * 1000.0));
    trace_num("joined-ms", std::lround(out.joined_sec * 1000.0));
    return Prep::Ok;
}

bool refuse_encoder(whisper_context *, whisper_state *, void *) { return false; }
bool abort_cb(void * ud) { return aborted(*static_cast<const Req *>(ud)); }
bool encoder_gate(whisper_context *, whisper_state *, void * ud) { return !aborted(*static_cast<const Req *>(ud)); }

// How many languages the loaded model knows: whisper.cpp numbers them from 0 and a model's vocabulary holds only the first
// n_vocab - 51766 of them (small: 99), so a later id, such as `yue` (99) on small, names another special token there.
int model_language_count() {
    if (!g_ctx) return 0;
    if (!whisper_is_multilingual(g_ctx)) return 1; // English only
    return std::min(whisper_lang_max_id() + 1, std::max(1, whisper_n_vocab(g_ctx) - 51765 - 1));
}

// The language of the audio, found with a short encoder window. whisper_full sets the window (audio_ctx) before it calls
// encoder_begin_callback, so a first call whose callback refuses sets the window and the mel without encoding anything; then
// whisper_lang_auto_detect encodes the short window once. Returns a language id, or -1.
int detect_language(const Prepared & p, const char * site) {
    if (injected_failure(site)) return -1;
    whisper_full_params fp = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
    fp.n_threads = g_threads;
    fp.language = "en";
    fp.print_progress = fp.print_realtime = fp.print_special = fp.print_timestamps = false;
    fp.audio_ctx = std::min(1500, static_cast<int>(p.joined_sec * 50.0) + 256);
    fp.encoder_begin_callback = refuse_encoder;
    Phase phase("detect");
    // The encoder is refused on purpose, so a healthy call returns 0 with nothing decoded; anything else is a failure.
    if (whisper_full(g_ctx, fp, p.samples.data(), static_cast<int>(p.samples.size())) != 0) return -1;
    std::vector<float> probs(static_cast<size_t>(whisper_lang_max_id()) + 1, 0.0f);
    if (whisper_lang_auto_detect(g_ctx, 0, g_threads, probs.data()) < 0) return -1;
    // The best language this model has: never an id past its own table (see model_language_count).
    int best = -1;
    const int count = model_language_count();
    for (int i = 0; i < count; i++) if (best < 0 || probs[static_cast<size_t>(i)] > probs[static_cast<size_t>(best)]) best = i;
    return best;
}

void do_detect(Req & r) {
    if (!g_ctx) return answer_error(r, "model-missing");
    if (injected_failure("throw")) throw std::runtime_error("injected");
    Prepared p;
    switch (prepare(r, p)) {
        case Prep::Failed: return answer_error(r, "helper-missing");
        case Prep::Cancelled: return answer_error(r, "cancelled");
        case Prep::Ok: break;
    }
    if (!p.any || p.speech_sec < kMinDetectSeconds) return answer(r, "\"ok\":true,\"language\":null");
    if (aborted(r)) return answer_error(r, "cancelled");
    const int id = detect_language(p, "detect");
    // The failure comes before the abort check: a cancel that lands during a failing detect must not hide it, or the broken
    // context stays loaded and the next request runs on it (detect_language has no abort hook, so a failure is never a cancel).
    if (id < 0) fail_and_exit(r);
    if (aborted(r)) return answer_error(r, "cancelled");
    answer(r, std::string("\"ok\":true,\"language\":") + json_quote(whisper_lang_str(id)));
}

// ---- BEGIN symbol-policy (std only: src/bun/dictation/native-symbols.test.ts compiles this region on its own)
//
// Which symbol tokens the decoder may not write (R5-M3). whisper.cpp's `suppress_nst` forbids every stand-alone symbol token for every
// word: it keeps "[Music]" and "♪" out of a transcript, and also makes `C#`, `snake_case` or `feature/x` impossible to write, though
// the user told Agetor to expect them (D10). The flag is applied AFTER `logits_filter_callback`, so a callback cannot lift it; the helper
// therefore leaves the flag off and suppresses the same tokens itself in a callback, minus the tokens its accepted prompt words need.
// With no accepted word the set is exactly the flag's, so silence and noise behave as before.
//
// The list is whisper.cpp v1.9.6's `non_speech_tokens` (src/whisper.cpp), the pinned commit of scripts/build-dictation.ts. A test
// compares it with the checkout, so a new pin that changes the list fails there.
const char * const kNonSpeechTokens[] = {
    "\"", "#", "(", ")", "*", "+", "/", ":", ";", "<", "=", ">", "@", "[", "\\", "]", "^",
    "_", "`", "{", "|", "}", "~", "「", "」", "『", "』", "<<", ">>", "<<<", ">>>", "--",
    "---", "-(", "-[", "('", "(\"", "((", "))", "(((", ")))", "[[", "]]", "{{", "}}", "♪♪",
    "♪♪♪", "♩", "♪", "♫", "♬", "♭", "♮", "♯",
};

// Does `symbol` occur in `w`: anywhere (`at_word_start` false), or only where a word begins (the start, or after a space)?
bool word_has_symbol(const std::string & w, const std::string & symbol, bool at_word_start) {
    for (size_t i = w.find(symbol); i != std::string::npos; i = w.find(symbol, i + 1)) {
        if (!at_word_start || i == 0 || w[i - 1] == ' ' || w[i - 1] == '\t') return true;
    }
    return false;
}

// The vocabulary strings to suppress: each non-speech token and its leading-space form, and the word-initial hyphen and apostrophe
// (the flag allows both only between letters). A token is left out when an accepted word contains its symbol, and the leading-space
// form only when a word BEGINS with the symbol: `C#` frees `#` (not ` #`), `@alice` frees `@` and ` @`, `-v` frees ` -`.
std::vector<std::string> suppressed_nst_tokens(const std::vector<std::string> & accepted_words) {
    const auto needed = [&](const std::string & symbol, bool at_word_start) {
        for (const auto & w : accepted_words) if (word_has_symbol(w, symbol, at_word_start)) return true;
        return false;
    };
    std::vector<std::string> out;
    std::unordered_set<std::string> seen;
    const auto add = [&](const std::string & token) { if (seen.insert(token).second) out.push_back(token); };
    for (const char * t : kNonSpeechTokens) {
        const std::string symbol = t;
        if (!needed(symbol, false)) add(symbol);
        if (!needed(symbol, true)) add(" " + symbol);
    }
    for (const char * t : {"-", "'"}) {
        const std::string symbol = t;
        if (!needed(symbol, true)) add(" " + symbol);
    }
    return out;
}

// The tokens a segment may never START with, whatever the accepted words are (R6-S1): every non-speech token that begins with one of the
// marks captions are made of, "[MUSIC PLAYING]", "(clicking)", "*sigh*", "♪ ... ♪", and its leading-space form. The expected words free
// a symbol for the whole recording (`[id].tsx` frees `[`), which let noise type a caption or echo the prompt's own word list on the Light
// model; a word the user wants still comes out in the middle of a sentence, where this set does not apply. With no accepted word these
// tokens are already in `suppressed_nst_tokens`, so the set only ever narrows what a word lifted.
std::vector<std::string> segment_start_tokens() {
    std::vector<std::string> out;
    for (const char * t : kNonSpeechTokens) {
        const std::string token = t;
        for (const char * mark : {"(", "[", "*", "\xe2\x99\xaa" /* ♪ */}) {
            if (token.rfind(mark, 0) != 0) continue;
            out.push_back(token);
            out.push_back(" " + token);
            break;
        }
    }
    return out;
}
// ---- END symbol-policy

// The ids of the tokens that policy can ever name, found once per loaded model (a scan of the vocabulary, about 52,000 entries).
const std::unordered_map<std::string, int> & nst_vocab_ids() {
    if (g_nst_owner == g_ctx && !g_nst_ids.empty()) return g_nst_ids;
    g_nst_ids.clear();
    std::unordered_set<std::string> wanted;
    for (const auto & t : suppressed_nst_tokens({})) wanted.insert(t);
    const int n = whisper_n_vocab(g_ctx);
    for (int id = 0; id < n; id++) {
        const char * s = whisper_token_to_str(g_ctx, id);
        if (s && wanted.count(s)) g_nst_ids.emplace(s, id);
    }
    g_nst_owner = g_ctx;
    return g_nst_ids;
}

struct NstFilter {
    std::vector<int> ids;       // forbidden everywhere: the policy's set minus what the accepted words need
    std::vector<int> start_ids; // forbidden at the start of a segment whatever the words are (R6-S1)
};

// whisper.cpp calls this with the logits of every decoding step, before its own filters that follow; forbidding a token is -INFINITY.
// `tokens` are the tokens decoded so far in this 30 s window (it can hold several segments): none, or a timestamp last, means the next one starts a segment.
void nst_logits_filter(whisper_context * ctx, whisper_state *, const whisper_token_data * tokens, int n_tokens, float * logits, void * ud) {
    const auto * f = static_cast<const NstFilter *>(ud);
    for (const int id : f->ids) logits[id] = -INFINITY;
    const bool segment_start = n_tokens == 0 || tokens[n_tokens - 1].id >= whisper_token_beg(ctx);
    if (segment_start) for (const int id : f->start_ids) logits[id] = -INFINITY;
}

NstFilter make_nst_filter(const std::vector<std::string> & accepted_words) {
    const auto & ids = nst_vocab_ids();
    NstFilter f;
    for (const auto & t : suppressed_nst_tokens(accepted_words)) {
        const auto it = ids.find(t);
        if (it != ids.end()) f.ids.push_back(it->second); // a string this model has no token for needs nothing
    }
    for (const auto & t : segment_start_tokens()) {
        const auto it = ids.find(t);
        if (it != ids.end()) f.start_ids.push_back(it->second);
    }
    return f;
}

// The expected words as an initial prompt: added in order until the next one would pass 200 tokens. `accepted` gets the words that
// made it in (only those can lift a symbol ban: a word that did not reach the prompt tells the model nothing).
std::string build_prompt(const std::vector<std::string> & words, std::vector<std::string> & accepted) {
    std::string prompt;
    std::vector<whisper_token> tokens(kMaxPromptBytes);
    for (const auto & w : words) {
        const std::string candidate = prompt.empty() ? w : prompt + ", " + w;
        // A token is at least one byte, so a text this size always fits the buffer; and it is far past 200 tokens anyway.
        if (candidate.size() > kMaxPromptBytes) break;
        const int n = whisper_tokenize(g_ctx, candidate.c_str(), tokens.data(), static_cast<int>(tokens.size()));
        if (n < 0 || n > kMaxPromptTokens) break;
        prompt = candidate;
        accepted.push_back(w);
    }
    return prompt;
}

bool known_language(const std::string & code) {
    for (int i = 0; i <= whisper_lang_max_id(); i++) {
        const char * c = whisper_lang_str(i);
        if (c && code == c) return true;
    }
    return false;
}

std::string trim(const std::string & s) {
    size_t a = 0, b = s.size();
    while (a < b && (s[a] == ' ' || s[a] == '\n' || s[a] == '\t' || s[a] == '\r')) a++;
    while (b > a && (s[b - 1] == ' ' || s[b - 1] == '\n' || s[b - 1] == '\t' || s[b - 1] == '\r')) b--;
    return s.substr(a, b - a);
}

void do_transcribe(Req & r) {
    if (!g_ctx) return answer_error(r, "model-missing");
    if (injected_failure("throw")) throw std::runtime_error("injected");
    if (r.language != "auto" && whisper_is_multilingual(g_ctx)) {
        // A code this model's vocabulary has no token for (see model_language_count) is refused, not mapped to another token.
        const int id = whisper_lang_id(r.language.c_str());
        if (id < 0 || id >= model_language_count()) return answer_error(r, "bad-request");
    }
    Prepared p;
    switch (prepare(r, p)) {
        case Prep::Failed: return answer_error(r, "helper-missing");
        case Prep::Cancelled: return answer_error(r, "cancelled");
        case Prep::Ok: break;
    }
    if (!p.any) return answer(r, "\"ok\":true,\"text\":\"\",\"language\":null,\"noSpeech\":true");
    if (aborted(r)) return answer_error(r, "cancelled");

    std::string lang = r.language;
    if (!whisper_is_multilingual(g_ctx)) {
        lang = "en";
    } else if (lang == "auto") {
        const int id = detect_language(p, "language");
        if (id < 0) fail_and_exit(r); // before the abort check, as in do_detect
        if (aborted(r)) return answer_error(r, "cancelled");
        lang = whisper_lang_str(id);
    }

    std::vector<std::string> accepted;
    const std::string prompt = build_prompt(r.words, accepted);
    const NstFilter nst = make_nst_filter(accepted);
    whisper_full_params fp = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
    fp.n_threads = g_threads;
    fp.language = lang.c_str();
    fp.translate = false;
    fp.detect_language = false;
    fp.print_progress = fp.print_realtime = fp.print_special = fp.print_timestamps = false;
    // The flag would forbid `C#` and `snake_case` for a user who asked for them; the callback forbids the same tokens minus theirs.
    fp.suppress_nst = false;
    fp.logits_filter_callback = nst_logits_filter;
    fp.logits_filter_callback_user_data = const_cast<NstFilter *>(&nst);
    fp.audio_ctx = 0; // the full window: a shorter one makes whisper repeat sentences
    fp.initial_prompt = prompt.empty() ? nullptr : prompt.c_str();
    fp.carry_initial_prompt = true;
    fp.abort_callback = abort_cb;
    fp.abort_callback_user_data = &r;
    fp.encoder_begin_callback = encoder_gate;
    fp.encoder_begin_callback_user_data = &r;

    int rc;
    {
        Phase phase("decode");
        rc = whisper_full(g_ctx, fp, p.samples.data(), static_cast<int>(p.samples.size()));
    }
    if (injected_failure("decode")) rc = -8;
    if (injected_failure("decode-freed")) rc = -7;
    // -7 has already freed the state: nothing may run on this context again, so it exits whether or not a cancel came in. It is
    // checked before the abort check, which would otherwise answer `cancelled` and keep the broken context for the next request.
    // (An abort ends whisper_full with -6, -8 or -9, which leave the state alone; those stay `cancelled` while aborted.)
    if (rc == -7) fail_and_exit(r);
    if (aborted(r)) return answer_error(r, "cancelled");
    if (rc != 0) fail_and_exit(r);

    std::string text;
    const int segs = whisper_full_n_segments(g_ctx);
    for (int i = 0; i < segs; i++) {
        const char * t = whisper_full_get_segment_text(g_ctx, i);
        if (t) text += t;
    }
    text = trim(text);
    if (text.empty()) return answer(r, "\"ok\":true,\"text\":\"\",\"language\":" + json_quote(lang) + ",\"noSpeech\":true");
    answer(r, "\"ok\":true,\"text\":" + json_quote(text) + ",\"language\":" + json_quote(lang) + ",\"noSpeech\":false");
}

void worker_main() {
    struct Done {
        ~Done() {
            { std::lock_guard<std::mutex> lock(g_done_mu); g_worker_done = true; }
            g_done_cv.notify_all();
        }
    } done;
    for (;;) {
        ReqPtr req;
        {
            std::unique_lock<std::mutex> lock(g_q_mu);
            g_q_cv.wait(lock, [] { return g_quit.load() || !g_queue.empty(); });
            if (g_quit.load()) return;
            req = g_queue.front();
            g_queue.pop_front();
            g_current = req;
        }
        if (req->cancelled.load()) {
            answer_error(*req, "cancelled");
        } else {
            try {
                switch (req->cmd) {
                    case Cmd::Verify: do_verify(*req); break;
                    case Cmd::Load: do_load(*req); break;
                    case Cmd::Detect: do_detect(*req); break;
                    case Cmd::Transcribe: do_transcribe(*req); break;
                }
            } catch (const std::bad_alloc &) {
                internal_error(*req);
            } catch (...) {
                internal_error(*req);
            }
        }
        // A request that returned without answering (a bug) must not leave the app waiting.
        if (!req->answered.load()) internal_error(*req);
        std::lock_guard<std::mutex> lock(g_q_mu);
        g_current.reset();
    }
}

// ------------------------------------------------------------------------------------------------------------------ stdin

struct Stdin {
    char buf[65536];
    size_t pos = 0, len = 0;

    // false at EOF or when asked to quit.
    bool fill() {
        while (!g_quit.load()) {
            struct pollfd fds[2] = {{0, POLLIN, 0}, {g_sig_pipe[0], POLLIN, 0}};
            const int pr = ::poll(fds, 2, -1);
            if (pr < 0) {
                if (errno == EINTR) continue;
                return false;
            }
            if (fds[1].revents != 0 || g_quit.load()) return false;
            const ssize_t n = ::read(0, buf, sizeof buf);
            if (n > 0) { pos = 0; len = static_cast<size_t>(n); return true; }
            if (n == 0) return false;
            if (errno != EINTR && errno != EAGAIN) return false;
        }
        return false;
    }

    // One line without its newline. `too_long` is set (and the rest of the line dropped) past kMaxLine.
    bool line(std::string & out, bool & too_long) {
        out.clear();
        too_long = false;
        for (;;) {
            if (pos >= len && !fill()) return false;
            while (pos < len) {
                const char c = buf[pos++];
                if (c == '\n') return true;
                if (out.size() < kMaxLine) out += c; else too_long = true;
            }
        }
    }

    // Exactly n bytes into dst (or dropped when dst is null). false at EOF.
    bool take(void * dst, uint64_t n) {
        auto * d = static_cast<char *>(dst);
        while (n > 0) {
            if (pos >= len && !fill()) return false;
            const size_t k = static_cast<size_t>(std::min<uint64_t>(n, len - pos));
            if (d) { memcpy(d, buf + pos, k); d += k; }
            pos += k;
            n -= k;
        }
        return true;
    }
};

bool as_uint(const Json * j, uint64_t & out) {
    if (!j || j->type != Json::Num || j->num < 0 || j->num > 9.0e15 || j->num != static_cast<double>(static_cast<uint64_t>(j->num))) return false;
    out = static_cast<uint64_t>(j->num);
    return true;
}

std::string clean_word(const std::string & w) {
    std::string o;
    for (unsigned char c : w) o += (c < 0x20 || c == 0x7F) ? ' ' : static_cast<char>(c);
    return trim(o);
}

void enqueue(const ReqPtr & r) {
    {
        std::lock_guard<std::mutex> lock(g_q_mu);
        if (g_queue.size() >= kMaxQueue) { answer_error(*r, "busy"); return; }
        g_queue.push_back(r);
    }
    g_q_cv.notify_one();
}

void handle_cancel(const std::string & id_json, const std::string & target) {
    bool found = false;
    ReqPtr hit;
    if (target == "null") { reply_raw(id_json, "\"ok\":true,\"found\":false"); return; } // an id that cannot be echoed names nothing
    {
        std::lock_guard<std::mutex> lock(g_q_mu);
        for (auto it = g_queue.begin(); it != g_queue.end(); ++it) {
            if ((*it)->id_json == target) { hit = *it; g_queue.erase(it); break; }
        }
        if (!hit && g_current && g_current->id_json == target) hit = g_current;
    }
    if (hit) {
        // Whoever flips `answered` first owns the one answer. A request whose answer already went out is not found, even if
        // the worker has not cleared g_current yet; the flag is set first so a running model stops either way.
        hit->cancelled = true;
        if (!hit->answered.exchange(true)) {
            found = true;
            write_stdout("{\"id\":" + hit->id_json + ",\"error\":\"cancelled\"}");
        }
    }
    reply_raw(id_json, std::string("\"ok\":true,\"found\":") + (found ? "true" : "false"));
}

// false once stdin is gone.
bool handle_line(Stdin & in, const std::string & line) {
    Json j;
    if (!JsonParser(line).parse(j) || j.type != Json::Obj) {
        // The stream cannot be trusted past a line we cannot read: it may have been followed by audio.
        reply_raw("null", "\"error\":\"bad-request\"");
        g_quit = true;
        return false;
    }
    const std::string id_json = id_to_json(j.get("id"));
    const Json * cmd = j.get("cmd");
    if (!cmd || cmd->type != Json::Str) { reply_raw(id_json, "\"error\":\"bad-request\""); return true; }
    auto req = std::make_shared<Req>();
    req->id_json = id_json;

    auto bad = [&]() { reply_raw(id_json, "\"error\":\"bad-request\""); return true; };

    if (cmd->str == "cancel") {
        const Json * t = j.get("target");
        if (!t || (t->type != Json::Str && t->type != Json::Num)) return bad();
        handle_cancel(id_json, id_to_json(t));
        return true;
    }
    if (cmd->str == "verify" || cmd->str == "load") {
        req->cmd = cmd->str == "load" ? Cmd::Load : Cmd::Verify;
        const Json * path = j.get("path");
        const Json * sha = j.get("sha256");
        uint64_t bytes = 0;
        if (!path || path->type != Json::Str || !sha || sha->type != Json::Str || !as_uint(j.get("bytes"), bytes) || bytes == 0) return bad();
        req->path = path->str;
        req->model_bytes = bytes;
        req->sha256 = sha->str;
        std::transform(req->sha256.begin(), req->sha256.end(), req->sha256.begin(), [](unsigned char c) { return static_cast<char>(tolower(c)); });
        if (!valid_sha256(req->sha256)) return bad();
        enqueue(req);
        return true;
    }
    if (cmd->str == "detect" || cmd->str == "transcribe") {
        req->cmd = cmd->str == "detect" ? Cmd::Detect : Cmd::Transcribe;
        uint64_t bytes = 0;
        if (!as_uint(j.get("bytes"), bytes)) return bad(); // no length: nothing to skip, the next line is a request
        // The audio follows the line whatever we think of the request, so it is always consumed.
        const bool too_big = bytes > kMaxAudioBytes;
        const bool keep = !too_big && (bytes & 1) == 0;
        if (keep) req->pcm.resize(static_cast<size_t>(bytes / 2));
        if (!in.take(keep ? static_cast<void *>(req->pcm.data()) : nullptr, bytes)) return false;
        if (too_big) { reply_raw(id_json, "\"error\":\"too-long\""); return true; }
        if (bytes & 1) return bad();
        if (req->cmd == Cmd::Transcribe) {
            const Json * lang = j.get("language");
            if (lang) {
                if (lang->type != Json::Str) return bad();
                req->language = lang->str;
            }
            if (req->language != "auto" && !known_language(req->language)) return bad();
            const Json * words = j.get("words");
            if (words) {
                if (words->type != Json::Arr || words->arr.size() > kMaxWords) return bad();
                for (const auto & w : words->arr) {
                    if (w.type != Json::Str) return bad();
                    const std::string c = clean_word(w.str);
                    if (!c.empty()) req->words.push_back(c);
                }
            }
        }
        enqueue(req);
        return true;
    }
    return bad();
}

// Async-signal-safe: raise the flag and wake the reader out of poll(), whichever moment the signal lands (a flag alone would
// lose the race against a read(0) the reader is just entering).
void on_signal(int) {
    g_quit = true;
    const int saved = errno;
    const char b = 1;
    ssize_t ignored = ::write(g_sig_pipe[1], &b, 1);
    (void) ignored;
    errno = saved;
}

} // namespace

int main(int argc, char ** argv) {
    // The helper never loads a library, runs a program or writes a file because of its environment (R5-N7). whisper.cpp v1.9.6
    // dlopen()s the library ANEFORGE_DYLIB names when ANEFORGE_ENCODER is set; ggml's abort handler execs gdb or lldb from PATH when
    // GGML_BACKTRACE_LLDB is set; and GGML_METAL_CAPTURE_COMPUTE writes a GPU trace of the audio to /tmp. Nothing here needs any of
    // them, and they are removed before anything reads them (whisper.cpp reads them while it loads a model, long after this line).
    for (const char * name : {"ANEFORGE_DYLIB", "ANEFORGE_ENCODER", "GGML_BACKTRACE_LLDB", "GGML_METAL_CAPTURE_COMPUTE"}) unsetenv(name);
    for (int i = 1; i + 1 < argc; i++) {
        if (strcmp(argv[i], "--vad") == 0) g_vad_path = argv[i + 1];
    }
    if (g_vad_path.empty()) {
        diag("usage: agetor-dictation --vad <file>");
        return 64;
    }

    signal(SIGPIPE, SIG_IGN);
    if (::pipe(g_sig_pipe) != 0) { diag("cannot create a pipe"); return 70; }
    for (int fd : g_sig_pipe) {
        ::fcntl(fd, F_SETFD, FD_CLOEXEC);
        ::fcntl(fd, F_SETFL, ::fcntl(fd, F_GETFL) | O_NONBLOCK);
    }
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_signal; // no SA_RESTART: a blocked read(0) must return
    sigemptyset(&sa.sa_mask);
    sigaction(SIGTERM, &sa, nullptr);
    sigaction(SIGINT, &sa, nullptr);

    const unsigned hw = std::thread::hardware_concurrency();
    g_threads = static_cast<int>(std::max(2u, std::min(4u, hw == 0 ? 4u : hw)));

    // Only errors are worth a line, and none of them carries user text. Three of them are our own doing and not errors: the
    // encoder callback that refuses on purpose (see detect_language), and the encode and decode that stop because a request
    // was cancelled or stdin closed. whisper.cpp logs them as errors, so they are dropped; the request still answers.
    whisper_log_set([](ggml_log_level level, const char * text, void *) {
        if (level != GGML_LOG_LEVEL_ERROR || !text) return;
        if (strstr(text, "encoder_begin_callback") || strstr(text, "failed to encode") || strstr(text, "failed to decode")) return;
        // A line that names a file ("failed to open VAD model '/…'") would put a path on stderr: only the fact is kept.
        if (strchr(text, '/')) { diag("whisper.cpp reported an error (details withheld)"); return; }
        ssize_t ignored = ::write(2, text, strlen(text));
        (void) ignored;
    }, nullptr);

    // The worker (and every thread it makes) runs with SIGTERM and SIGINT blocked, so the main thread, which reads stdin, is
    // the only one a signal can interrupt.
    sigset_t term, old;
    sigemptyset(&term);
    sigaddset(&term, SIGTERM);
    sigaddset(&term, SIGINT);
    pthread_sigmask(SIG_BLOCK, &term, &old);
    std::thread worker(worker_main);
    pthread_sigmask(SIG_SETMASK, &old, nullptr);

    Stdin in;
    std::string line;
    bool too_long = false;
    while (!g_quit.load() && in.line(line, too_long)) {
        if (too_long) { reply_raw("null", "\"error\":\"bad-request\""); g_quit = true; break; }
        if (line.empty()) continue;
        if (!handle_line(in, line)) break;
    }

    // stdin closed (or a signal, or a protocol error): stop what runs, then free the model before exit, or ggml aborts.
    {
        std::lock_guard<std::mutex> lock(g_q_mu);
        g_quit = true;
    }
    g_q_cv.notify_all();
    {
        // Decoding and loading stop at once (their abort hooks). The speech detector and the language detector cannot be
        // interrupted, so on a long recording or a starved CPU the worker can take a few seconds. Past the deadline the process
        // leaves without freeing anything: the kernel reclaims it, and the abort ggml raises over a live context never runs.
        std::unique_lock<std::mutex> lock(g_done_mu);
        if (!g_done_cv.wait_for(lock, std::chrono::milliseconds(kExitGraceMs), [] { return g_worker_done; })) _exit(0);
    }
    worker.join();
    free_model();
    if (g_vad) { whisper_vad_free(g_vad); g_vad = nullptr; }
    // Leave without running the static destructors. A load stopped half way (stdin closed while the weights were read) leaves
    // whisper.cpp's Metal buffers half built, and ggml's destructors then abort: SIGABRT and a macOS crash report on a normal quit.
    // Everything that matters is freed above and every answer went out through write(2), so nothing is lost.
    _exit(0);
}
