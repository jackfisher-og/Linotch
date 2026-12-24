#!/usr/bin/env python3
"""
Linotch voice capture & speech-to-text helper.

Captures 16 kHz mono s16le microphone audio while the mascot spotlight is open,
performs adaptive Voice Activity Detection (VAD), transcribes spoken utterances
(preferring local Whisper when installed, with a zero-dependency online fallback),
and streams newline-delimited JSON events over stdout.
"""

from collections import deque
import glob
import http.client
import io
import json
import math
import os
import queue
import re
import shutil
import signal
import socket
import sqlite3
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import wave

SAMPLE_RATE = 16000
CHANNELS = 1
BYTES_PER_SAMPLE = 2
FRAME_MS = 20
FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) // 1000  # 320
FRAME_BYTES = FRAME_SAMPLES * BYTES_PER_SAMPLE    # 640

INITIAL_SETTLE_FRAMES = 9    # 180 ms (ignore mic ADC wake-up transient & Super+i key click)
PREROLL_FRAMES = 12          # 240 ms pre-roll so "Open" is never clipped
START_CONFIRM_FRAMES = 3     # 60 ms consecutive energy to trigger speech
MIN_SPEECH_FRAMES = 10       # 200 ms minimum speech duration
END_SILENCE_FRAMES = 21      # 420 ms silence ends a command utterance
WAKE_END_SILENCE_FRAMES = 17 # 340 ms silence ends a wake-word utterance
TRAILING_KEEP_FRAMES = 6     # 120 ms trailing padding kept in audio sent to STT
RESUME_CONFIRM_FRAMES = 2    # 40 ms consecutive voice needed to reset silence counter
MAX_UTTERANCE_FRAMES = 275   # 5.5 s hard cap per command utterance
WAKE_MAX_UTTERANCE_FRAMES = 225  # 4.5 s cap in wake mode

_emit_lock = threading.Lock()
_stop_event = threading.Event()
_active_rec_lock = threading.Lock()
_active_rec_proc = None
_mode_lock = threading.Lock()
_current_mode = 'command'


def get_mode():
    with _mode_lock:
        return _current_mode


def set_mode(mode):
    global _current_mode
    normalized = 'wake' if mode == 'wake' else 'command'
    with _mode_lock:
        _current_mode = normalized


def _terminate_recorder():
    with _active_rec_lock:
        proc = _active_rec_proc
    if proc and proc.poll() is None:
        try:
            proc.terminate()
        except Exception:
            pass


def request_stop():
    _stop_event.set()
    _terminate_recorder()


def emit(payload):
    line = json.dumps(payload, ensure_ascii=False) + '\n'
    with _emit_lock:
        try:
            sys.stdout.write(line)
            sys.stdout.flush()
        except BrokenPipeError:
            _stop_event.set()
        except Exception:
            pass


def compute_rms(pcm_bytes):
    count = len(pcm_bytes) // 2
    if count == 0:
        return 0.0
    samples = struct.unpack(f'<{count}h', pcm_bytes[:count * 2])
    mean = sum(samples) / count
    total = 0.0
    for s in samples:
        d = s - mean
        total += d * d
    return math.sqrt(total / count)


def pcm_to_wav_bytes(pcm_bytes):
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as wf:
        wf.setnchannels(CHANNELS)
        wf.setsampwidth(BYTES_PER_SAMPLE)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(pcm_bytes)
    return buf.getvalue()


def _runtime_tmp_dir():
    runtime = os.environ.get('XDG_RUNTIME_DIR')
    if runtime and os.path.isdir(runtime) and os.access(runtime, os.W_OK):
        return runtime
    return tempfile.gettempdir()


class IsleWhisperBackend:
    """Persistent local whisper.cpp JSON-line backend (isle-whisper)."""

    name = 'isle-whisper'

    def __init__(self, binary_path, model_name, data_home):
        self._binary = binary_path
        self._model = model_name
        self._data_home = data_home
        self._proc = None
        self._lock = threading.Lock()
        self._start()

    def _start(self):
        env = os.environ.copy()
        env['XDG_DATA_HOME'] = self._data_home
        if 'ISLE_WHISPER_THREADS' not in env:
            cpus = os.cpu_count() or 4
            env['ISLE_WHISPER_THREADS'] = str(max(2, min(8, cpus)))
        self._proc = subprocess.Popen(
            [self._binary, '--model', self._model, '--language', 'en'],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
            env=env,
        )
        ready_line = self._proc.stdout.readline()
        if not ready_line:
            raise RuntimeError('isle-whisper exited before ready')
        info = json.loads(ready_line)
        if 'error' in info:
            raise RuntimeError(info['error'])

    def transcribe(self, pcm_bytes):
        with self._lock:
            if not self._proc or self._proc.poll() is not None:
                return ''
            fd, path = tempfile.mkstemp(prefix='linotch-voice-', suffix='.raw', dir=_runtime_tmp_dir())
            try:
                with os.fdopen(fd, 'wb') as f:
                    f.write(pcm_bytes)
                self._proc.stdin.write(json.dumps({'audio': path}) + '\n')
                self._proc.stdin.flush()
                line = self._proc.stdout.readline()
                if not line:
                    return ''
                resp = json.loads(line)
                return (resp.get('text') or '').strip()
            finally:
                try:
                    os.unlink(path)
                except OSError:
                    pass

    def close(self):
        with self._lock:
            proc = self._proc
            self._proc = None
        if proc:
            try:
                if proc.stdin:
                    proc.stdin.close()
            except Exception:
                pass
            try:
                proc.terminate()
                proc.wait(timeout=1.5)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass


class WhisperCliBackend:
    """Local whisper.cpp CLI backend (whisper-cli / whisper-cpp)."""

    name = 'whisper-cli'

    def __init__(self, binary_path, model_path):
        self._binary = binary_path
        self._model = model_path

    def transcribe(self, pcm_bytes):
        fd, path = tempfile.mkstemp(prefix='linotch-voice-', suffix='.wav', dir=_runtime_tmp_dir())
        try:
            with os.fdopen(fd, 'wb') as f:
                f.write(pcm_to_wav_bytes(pcm_bytes))
            res = subprocess.run(
                [self._binary, '-m', self._model, '-l', 'en', '-nt', '-np', '-f', path],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=15,
            )
            if res.returncode != 0:
                return ''
            return ' '.join(res.stdout.split()).strip()
        except Exception:
            return ''
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass

    def close(self):
        pass


class FasterWhisperBackend:
    """Local Python faster-whisper backend."""

    name = 'faster-whisper'

    def __init__(self):
        from faster_whisper import WhisperModel
        self._model = WhisperModel('base.en', device='cpu', compute_type='int8')

    def transcribe(self, pcm_bytes):
        fd, path = tempfile.mkstemp(prefix='linotch-voice-', suffix='.wav', dir=_runtime_tmp_dir())
        try:
            with os.fdopen(fd, 'wb') as f:
                f.write(pcm_to_wav_bytes(pcm_bytes))
            segments, _ = self._model.transcribe(path, language='en', vad_filter=True)
            return ' '.join(seg.text.strip() for seg in segments).strip()
        except Exception:
            return ''
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass

    def close(self):
        pass


class GoogleWebSpeechBackend:
    """Fast persistent-HTTPS speech recognition using Google Web Speech API."""

    name = 'google-web-speech'
    _HOST = 'www.google.com'
    _KEY = 'AIzaSyBOti4mM-6x9WDnZIjIeyEU21OpBXqWBgw'

    def __init__(self):
        self._path = (
            '/speech-api/v2/recognize?'
            + urllib.parse.urlencode({
                'client': 'chromium',
                'lang': 'en-US',
                'key': self._KEY,
            })
        )
        self._lock = threading.Lock()
        self._conn = None
        self._retry_after = 0.0
        self._prewarm()

    def _prewarm(self):
        try:
            conn = http.client.HTTPSConnection(self._HOST, timeout=2.5)
            conn.connect()
            self._conn = conn
        except Exception:
            self._conn = None

    def _reset_conn(self):
        if self._conn:
            try:
                self._conn.close()
            except Exception:
                pass
            self._conn = None

    def transcribe(self, pcm_bytes):
        if time.monotonic() < self._retry_after:
            return None

        wav_data = pcm_to_wav_bytes(pcm_bytes)
        headers = {
            'Content-Type': f'audio/l16; rate={SAMPLE_RATE}',
            'Connection': 'keep-alive',
        }

        body = None
        with self._lock:
            for attempt in range(2):
                try:
                    if not self._conn:
                        self._conn = http.client.HTTPSConnection(self._HOST, timeout=2.5)
                    self._conn.request('POST', self._path, body=wav_data, headers=headers)
                    resp = self._conn.getresponse()
                    raw = resp.read()
                    if resp.status == 200:
                        body = raw.decode('utf-8', errors='ignore')
                    else:
                        body = ''
                    self._retry_after = 0.0
                    break
                except (http.client.HTTPException, OSError, TimeoutError):
                    self._reset_conn()
                    if attempt == 1:
                        self._retry_after = time.monotonic() + 30.0
                        return None

        if not body:
            return []

        transcripts = []
        seen = set()
        for line in body.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                data = json.loads(line)
            except json.JSONDecodeError:
                continue
            results = data.get('result') or []
            for res in results:
                for alt in res.get('alternative') or []:
                    t = str(alt.get('transcript') or '').strip()
                    if t and t.lower() not in seen:
                        seen.add(t.lower())
                        transcripts.append(t)
        return transcripts

    def close(self):
        with self._lock:
            self._reset_conn()


class HybridSpeechBackend:
    """Fast pre-warmed HTTPS STT with automatic local offline fallback."""

    name = 'hybrid'

    def __init__(self, primary, fallback_factory=None):
        self._primary = primary
        self._fallback_factory = fallback_factory
        self._fallback = None
        self._fallback_tried = False

    def _get_fallback(self):
        if not self._fallback_tried:
            self._fallback_tried = True
            if self._fallback_factory:
                try:
                    self._fallback = self._fallback_factory()
                except Exception:
                    self._fallback = None
        return self._fallback

    def transcribe(self, pcm_bytes):
        if self._primary:
            res = self._primary.transcribe(pcm_bytes)
            if res is None:
                fb = self._get_fallback()
                if fb:
                    text = fb.transcribe(pcm_bytes)
                    return [text] if text else []
                return []
            if isinstance(res, list):
                return res
            return [res] if res else []

        fb = self._get_fallback()
        if not fb:
            return []
        text = fb.transcribe(pcm_bytes)
        return [text] if text else []

    def close(self):
        if self._primary:
            self._primary.close()
        if self._fallback:
            self._fallback.close()


def _find_isle_whisper():
    binary = shutil.which('isle-whisper')
    if not binary:
        candidate = os.path.expanduser('~/.local/bin/isle-whisper')
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            binary = candidate
    if not binary:
        return None

    data_homes = []
    xdg = os.environ.get('XDG_DATA_HOME')
    if xdg:
        data_homes.append(xdg)
    default_home = os.path.expanduser('~/.local/share')
    if default_home not in data_homes:
        data_homes.append(default_home)

    preferred_models = ['tiny', 'base', 'small', 'medium']
    for data_home in data_homes:
        models_dir = os.path.join(data_home, 'isle', 'models')
        if not os.path.isdir(models_dir):
            continue
        for model_name in preferred_models:
            if glob.glob(os.path.join(models_dir, f'ggml-{model_name}*.bin')):
                return (binary, model_name, data_home)
    return None


def _find_whisper_cli():
    binary = shutil.which('whisper-cli') or shutil.which('whisper-cpp')
    if not binary:
        return None

    search_dirs = [
        os.path.expanduser('~/.local/share/linotch/models'),
        os.path.expanduser('~/.local/share/whisper'),
        os.path.expanduser('~/.local/share/isle/models'),
        os.path.expanduser('~/.cache/whisper'),
        '/usr/share/whisper',
    ]
    preferred_prefixes = ['ggml-small', 'ggml-base', 'ggml-tiny', 'ggml-medium', 'ggml-']
    for directory in search_dirs:
        if not os.path.isdir(directory):
            continue
        for prefix in preferred_prefixes:
            for path in sorted(glob.glob(os.path.join(directory, f'{prefix}*.bin'))):
                if 'silero' in os.path.basename(path).lower():
                    continue
                return (binary, path)
    return None


def init_backend():
    isle_info = _find_isle_whisper()
    # Fast local models (tiny/base) run in ~0.3-0.6s offline on CPU; prefer them directly.
    if isle_info and isle_info[1] in ('tiny', 'base'):
        try:
            return IsleWhisperBackend(*isle_info)
        except Exception as e:
            emit({'type': 'log', 'message': f'isle-whisper unavailable: {e}'})

    # For heavier CPU models (small/medium) or no local model, use pre-warmed HTTPS STT
    # (~150-300 ms) with automatic lazy fallback to local Whisper when offline.
    def _make_local_fallback():
        if isle_info:
            return IsleWhisperBackend(*isle_info)
        cli_info = _find_whisper_cli()
        if cli_info:
            return WhisperCliBackend(*cli_info)
        try:
            import faster_whisper  # noqa: F401
            return FasterWhisperBackend()
        except Exception:
            return None

    web = GoogleWebSpeechBackend()
    if web._conn is not None:
        return HybridSpeechBackend(web, fallback_factory=_make_local_fallback)

    # Offline right at startup: initialize local backend immediately
    web.close()
    local = _make_local_fallback()
    if local:
        return local

    return GoogleWebSpeechBackend()


def build_recorder_candidates():
    candidates = []

    parec = shutil.which('parec')
    if parec:
        candidates.append((
            'parec',
            [
                parec,
                '--format=s16le',
                f'--rate={SAMPLE_RATE}',
                f'--channels={CHANNELS}',
                '--raw',
                f'--latency-msec={FRAME_MS}',
                f'--process-time-msec={FRAME_MS}',
                '--client-name=Linotch',
                '--stream-name=Voice',
            ],
        ))

    pw_record = shutil.which('pw-record')
    if pw_record:
        candidates.append((
            'pw-record',
            [
                pw_record,
                '--raw',
                '--format=s16',
                f'--rate={SAMPLE_RATE}',
                f'--channels={CHANNELS}',
                f'--latency={FRAME_MS}ms',
                '-',
            ],
        ))

    arecord = shutil.which('arecord')
    if arecord:
        candidates.append((
            'arecord',
            [
                arecord,
                '-q',
                '-f', 'S16_LE',
                '-r', str(SAMPLE_RATE),
                '-c', str(CHANNELS),
                '-t', 'raw',
            ],
        ))

    return candidates


def read_exact(stream, size):
    chunks = []
    remaining = size
    while remaining > 0 and not _stop_event.is_set():
        data = stream.read(remaining)
        if not data:
            return b''
        chunks.append(data)
        remaining -= len(data)
    return b''.join(chunks) if remaining == 0 else b''


def _normalize_site_text(text):
    return re.sub(r'[^a-z0-9]+', ' ', (text or '').lower()).strip()


def _extract_host_stem(url):
    try:
        host = (urllib.parse.urlparse(url).hostname or '').lower()
    except Exception:
        return ''
    if host.startswith('www.'):
        host = host[4:]
    if not host:
        return ''
    parts = host.split('.')
    if len(parts) >= 2:
        # Handle e.g. bbc.co.uk -> bbc
        if len(parts) >= 3 and len(parts[-1]) == 2 and parts[-2] in ('co', 'com', 'org', 'gov', 'ac', 'edu', 'net'):
            return parts[-3]
        return parts[-2]
    return parts[0]


def _score_site_candidate(query_norm, query_compact, title, url, is_bookmark):
    if not url or not url.startswith(('http://', 'https://')):
        return 0
    host_stem = _normalize_site_text(_extract_host_stem(url)).replace(' ', '')
    title_norm = _normalize_site_text(title)
    title_compact = title_norm.replace(' ', '')

    score = 0
    if host_stem and host_stem == query_compact:
        score = max(score, 100 if is_bookmark else 96)
    if title_norm and (title_norm == query_norm or title_compact == query_compact):
        score = max(score, 98 if is_bookmark else 92)
    elif title_norm and len(query_compact) >= 3:
        title_words = title_norm.split()
        q_words = query_norm.split()
        if q_words and all(w in title_words for w in q_words):
            score = max(score, 84 if is_bookmark else 76)
        elif title_norm.startswith(query_norm + ' '):
            score = max(score, 86 if is_bookmark else 78)

    if score > 0 and not is_bookmark:
        # Prefer shorter/root URLs from history over deep random pages
        parsed = urllib.parse.urlparse(url)
        if parsed.path in ('', '/'):
            score += 4
    return score


def _iter_chromium_bookmarks():
    home = os.path.expanduser('~')
    bases = [
        os.path.join(home, '.config', 'google-chrome'),
        os.path.join(home, '.config', 'chromium'),
        os.path.join(home, '.config', 'BraveSoftware', 'Brave-Browser'),
        os.path.join(home, '.config', 'microsoft-edge'),
        os.path.join(home, '.config', 'vivaldi'),
        os.path.join(home, '.var', 'app', 'com.google.Chrome', 'config', 'google-chrome'),
        os.path.join(home, '.var', 'app', 'org.chromium.Chromium', 'config', 'chromium'),
        os.path.join(home, '.var', 'app', 'com.brave.Browser', 'config', 'BraveSoftware', 'Brave-Browser'),
    ]
    bookmark_files = []
    for base in bases:
        if not os.path.isdir(base):
            continue
        bookmark_files.extend(glob.glob(os.path.join(base, 'Default', 'Bookmarks')))
        bookmark_files.extend(glob.glob(os.path.join(base, 'Profile *', 'Bookmarks')))

    def walk_node(node):
        if not isinstance(node, dict):
            return
        if node.get('type') == 'url' and node.get('url'):
            yield (node.get('name') or '', node['url'])
        for child in node.get('children') or ():
            yield from walk_node(child)

    for bf in bookmark_files:
        try:
            with open(bf, 'r', encoding='utf-8', errors='ignore') as f:
                data = json.load(f)
            roots = data.get('roots') or {}
            for root in roots.values():
                yield from walk_node(root)
        except Exception:
            continue


def _query_sqlite_readonly(db_path, sql, params=()):
    fd, tmp_path = tempfile.mkstemp(prefix='linotch-db-', suffix='.sqlite', dir=_runtime_tmp_dir())
    os.close(fd)
    try:
        shutil.copy2(db_path, tmp_path)
        conn = sqlite3.connect(f'file:{tmp_path}?mode=ro', uri=True, timeout=0.5)
        try:
            cur = conn.execute(sql, params)
            return cur.fetchall()
        finally:
            conn.close()
    except Exception:
        return []
    finally:
        for suffix in ('', '-wal', '-shm'):
            try:
                os.unlink(tmp_path + suffix)
            except OSError:
                pass


def _search_chromium_bookmarks(query):
    query_norm = _normalize_site_text(query)
    query_compact = query_norm.replace(' ', '')
    if not query_compact or len(query_compact) < 2:
        return None

    best_url = None
    best_score = 0
    for title, url in _iter_chromium_bookmarks():
        score = _score_site_candidate(query_norm, query_compact, title, url, True)
        if score > best_score:
            best_score = score
            best_url = url
    return best_url if best_score >= 76 else None


def _search_browser_history(query):
    query_norm = _normalize_site_text(query)
    query_compact = query_norm.replace(' ', '')
    if not query_compact or len(query_compact) < 2:
        return None

    best_url = None
    best_score = 0

    def consider(title, url, is_bookmark):
        nonlocal best_url, best_score
        score = _score_site_candidate(query_norm, query_compact, title, url, is_bookmark)
        if score > best_score:
            best_score = score
            best_url = url

    home = os.path.expanduser('~')
    like_pat = f'%{query_compact}%'

    # 1. Firefox / Zen / LibreWolf places.sqlite (bookmarks + top history)
    ff_bases = [
        os.path.join(home, '.mozilla', 'firefox'),
        os.path.join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox'),
        os.path.join(home, '.zen'),
        os.path.join(home, '.librewolf'),
    ]
    for base in ff_bases:
        if not os.path.isdir(base):
            continue
        for places_db in glob.glob(os.path.join(base, '*', 'places.sqlite')):
            rows = _query_sqlite_readonly(
                places_db,
                """
                SELECT COALESCE(b.title, p.title, ''), p.url, 1
                FROM moz_bookmarks b
                JOIN moz_places p ON b.fk = p.id
                WHERE b.type = 1
                  AND (LOWER(COALESCE(b.title, '')) LIKE ? OR LOWER(p.url) LIKE ?)
                LIMIT 25
                """,
                (f'%{query_norm}%', like_pat),
            )
            for title, url, _ in rows:
                consider(title, url, True)

            hist_rows = _query_sqlite_readonly(
                places_db,
                """
                SELECT COALESCE(title, ''), url
                FROM moz_places
                WHERE visit_count > 0
                  AND (LOWER(COALESCE(title, '')) LIKE ? OR LOWER(url) LIKE ?)
                ORDER BY frecency DESC, visit_count DESC
                LIMIT 25
                """,
                (f'%{query_norm}%', like_pat),
            )
            for title, url in hist_rows:
                parsed = urllib.parse.urlparse(url)
                root_url = f'{parsed.scheme}://{parsed.netloc}/' if parsed.scheme and parsed.netloc else url
                consider(title, root_url, False)

    if best_score >= 95:
        return best_url

    # 2. Chromium-family History SQLite
    ch_bases = [
        os.path.join(home, '.config', 'google-chrome'),
        os.path.join(home, '.config', 'chromium'),
        os.path.join(home, '.config', 'BraveSoftware', 'Brave-Browser'),
        os.path.join(home, '.config', 'microsoft-edge'),
        os.path.join(home, '.config', 'vivaldi'),
    ]
    for base in ch_bases:
        if not os.path.isdir(base):
            continue
        for hist_db in (
            glob.glob(os.path.join(base, 'Default', 'History'))
            + glob.glob(os.path.join(base, 'Profile *', 'History'))
        ):
            rows = _query_sqlite_readonly(
                hist_db,
                """
                SELECT COALESCE(title, ''), url
                FROM urls
                WHERE visit_count > 0
                  AND (LOWER(COALESCE(title, '')) LIKE ? OR LOWER(url) LIKE ?)
                ORDER BY visit_count DESC, last_visit_time DESC
                LIMIT 25
                """,
                (f'%{query_norm}%', like_pat),
            )
            for title, url in rows:
                parsed = urllib.parse.urlparse(url)
                root_url = f'{parsed.scheme}://{parsed.netloc}/' if parsed.scheme and parsed.netloc else url
                consider(title, root_url, False)

    return best_url if best_score >= 76 else None


def _probe_single_domain(host):
    try:
        socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    except OSError:
        return None

    url = f'https://{host}'
    req = urllib.request.Request(
        url,
        method='HEAD',
        headers={'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Linotch/1.0'},
    )
    ctx = ssl.create_default_context()
    try:
        with urllib.request.urlopen(req, timeout=1.0, context=ctx) as resp:
            if resp.status < 500:
                return resp.geturl() or url
    except urllib.error.HTTPError as e:
        # 403/405/429 still proves a live website responded to HEAD
        if e.code in (401, 403, 405, 429):
            return url
    except Exception:
        pass
    return None


def _probe_tld_for_query(query):
    norm = _normalize_site_text(query)
    if not norm:
        return None
    slug = norm.replace(' ', '')
    if len(slug) < 2 or len(slug) > 40 or not re.fullmatch(r'[a-z0-9]+', slug):
        return None

    tlds = ['com', 'org', 'io', 'dev', 'tv', 'ai', 'net', 'app']
    candidates = [f'{slug}.{tld}' for tld in tlds]

    results = {}
    done_count = 0
    done_event = threading.Event()
    lock = threading.Lock()

    def _worker(idx, host):
        nonlocal done_count
        resolved = _probe_single_domain(host)
        with lock:
            if resolved:
                results[idx] = resolved
            done_count += 1
            if (idx == 0 and resolved) or done_count >= len(candidates):
                done_event.set()

    for idx, host in enumerate(candidates):
        threading.Thread(target=_worker, args=(idx, host), daemon=True).start()

    done_event.wait(timeout=1.3)

    with lock:
        for idx in range(len(candidates)):
            if idx in results:
                return results[idx]
    return None


def resolve_site_url(query, allow_lucky=False):
    raw = (query or '').strip()
    if not raw:
        return None

    # 1. Explicit domain or URL (e.g. "github.com", "docs.python.org")
    cleaned_domain = re.sub(r'\s+dot\s+', '.', raw.lower()).strip()
    if re.fullmatch(r'(?:https?://)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:/\S*)?', cleaned_domain):
        return cleaned_domain if cleaned_domain.startswith(('http://', 'https://')) else f'https://{cleaned_domain}'

    # 2. Fast JSON bookmarks lookup (< 1 ms, no SQLite copy)
    bookmark_match = _search_chromium_bookmarks(raw)
    if bookmark_match:
        return bookmark_match

    # 3. Fast concurrent HTTPS TLD probe (e.g. "YouTube" -> https://youtube.com in ~100 ms)
    probed = _probe_tld_for_query(raw)
    if probed:
        return probed

    # 4. Browser SQLite history / Firefox bookmarks fallback (for custom/niche site titles)
    history_match = _search_browser_history(raw)
    if history_match:
        return history_match

    # 5. DuckDuckGo I'm Feeling Lucky redirect when explicitly opening a website
    if allow_lucky:
        encoded = urllib.parse.quote_plus(f'\\{raw}')
        return f'https://duckduckgo.com/?q={encoded}'

    return None


def watch_stdin():
    try:
        for line in sys.stdin:
            stripped = line.strip()
            if not stripped:
                continue
            if stripped == 'quit':
                break
            try:
                msg = json.loads(stripped)
            except json.JSONDecodeError:
                continue

            if isinstance(msg, dict) and msg.get('cmd') == 'set_mode':
                set_mode(msg.get('mode'))
                continue

            if isinstance(msg, dict) and msg.get('cmd') == 'resolve_site':
                req_id = msg.get('id')
                query = msg.get('query') or ''
                allow_lucky = bool(msg.get('allow_lucky', False))

                def _run_resolve(rid=req_id, q=query, lucky=allow_lucky):
                    try:
                        url = resolve_site_url(q, allow_lucky=lucky)
                    except Exception:
                        url = None
                    if not _stop_event.is_set():
                        emit({'type': 'site_resolved', 'id': rid, 'url': url})

                threading.Thread(target=_run_resolve, daemon=True).start()
    except Exception:
        pass
    finally:
        request_stop()


def main():
    # Optional initial mode flag: --mode wake | command
    for idx, arg in enumerate(sys.argv[1:]):
        if arg == '--mode' and idx + 2 < len(sys.argv):
            set_mode(sys.argv[idx + 2])
        elif arg.startswith('--mode='):
            set_mode(arg.split('=', 1)[1])

    def _handle_signal(_signum, _frame):
        request_stop()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    stdin_thread = threading.Thread(target=watch_stdin, daemon=True)
    stdin_thread.start()

    utterance_queue = queue.Queue(maxsize=2)
    backend_holder = {'backend': None}
    backend_ready = threading.Event()

    def _transcription_worker():
        backend = None
        try:
            backend = init_backend()
            backend_holder['backend'] = backend
            emit({'type': 'ready', 'backend': backend.name})
        except Exception as e:
            emit({'type': 'error', 'message': f'STT init failed: {e}'})
        finally:
            backend_ready.set()

        while not _stop_event.is_set():
            try:
                item = utterance_queue.get(timeout=0.15)
            except queue.Empty:
                continue

            if item is None or _stop_event.is_set() or not backend:
                continue

            utt_mode, pcm_bytes = item
            try:
                raw_res = backend.transcribe(pcm_bytes)
                if isinstance(raw_res, list):
                    alts = [t.strip() for t in raw_res if isinstance(t, str) and t.strip()]
                elif isinstance(raw_res, str) and raw_res.strip():
                    alts = [raw_res.strip()]
                else:
                    alts = []
                if alts and not _stop_event.is_set():
                    emit({
                        'type': 'transcript',
                        'text': alts[0],
                        'alternatives': alts,
                        'mode': utt_mode,
                    })
            except Exception as e:
                emit({'type': 'error', 'message': f'Transcription error: {e}'})

        if backend:
            backend.close()

    worker = threading.Thread(target=_transcription_worker, daemon=True)
    worker.start()

    candidates = build_recorder_candidates()
    if not candidates:
        emit({'type': 'error', 'message': 'No audio capture utility found (parec/pw-record/arecord)'})
        _stop_event.set()
        worker.join(timeout=2.0)
        return 1

    rec_proc = None
    try:
        while not _stop_event.is_set():
            captured_any = False
            for name, cmd in candidates:
                if _stop_event.is_set():
                    break

                try:
                    rec_proc = subprocess.Popen(
                        cmd,
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.DEVNULL,
                        bufsize=0,
                    )
                except OSError:
                    rec_proc = None
                    continue

                with _active_rec_lock:
                    global _active_rec_proc
                    _active_rec_proc = rec_proc

                # Verify first frame arrives so we fall back cleanly if a recorder fails immediately
                first_frame = read_exact(rec_proc.stdout, FRAME_BYTES)
                if not first_frame:
                    try:
                        rec_proc.terminate()
                        rec_proc.wait(timeout=1.0)
                    except Exception:
                        try:
                            rec_proc.kill()
                        except Exception:
                            pass
                    rec_proc = None
                    continue

                captured_any = True
                emit({'type': 'capture_started', 'recorder': name})

                preroll = deque(maxlen=PREROLL_FRAMES)
                noise_floor = 60.0
                noise_seeded = False
                frame_index = 0
                in_speech = False
                above_count = 0
                silence_count = 0
                resume_voice_count = 0
                speech_frames = 0
                utterance_chunks = []
                last_emitted_level = -1.0

                def process_frame(frame):
                    nonlocal noise_floor, noise_seeded, frame_index, in_speech, above_count
                    nonlocal silence_count, resume_voice_count, speech_frames, utterance_chunks
                    nonlocal last_emitted_level

                    frame_index += 1
                    rms = compute_rms(frame)

                    if frame_index <= INITIAL_SETTLE_FRAMES:
                        return

                    if not noise_seeded:
                        noise_floor = max(35.0, min(600.0, rms))
                        noise_seeded = True

                    mode = get_mode()
                    start_threshold = max(noise_floor * 2.6, noise_floor + 90.0, 130.0)
                    hold_threshold = max(noise_floor * 2.1, noise_floor + 70.0, 110.0)
                    is_voice = rms >= (hold_threshold if in_speech else start_threshold)

                    if mode == 'command' and frame_index % 3 == 0:
                        norm = max(0.0, min(1.0, (rms - noise_floor * 1.25) / max(1000.0, noise_floor * 6.0)))
                        if abs(norm - last_emitted_level) >= 0.03 or (norm == 0.0 and last_emitted_level > 0.0):
                            last_emitted_level = norm
                            emit({'type': 'level', 'level': round(norm, 3)})
                    elif mode == 'wake' and last_emitted_level > 0.0:
                        last_emitted_level = 0.0

                    if not in_speech:
                        preroll.append(frame)

                        if is_voice:
                            above_count += 1
                            if above_count >= START_CONFIRM_FRAMES:
                                in_speech = True
                                silence_count = 0
                                resume_voice_count = 0
                                speech_frames = above_count
                                utterance_chunks = list(preroll)
                                preroll.clear()
                                if mode == 'command':
                                    emit({'type': 'speech_start'})
                        else:
                            above_count = 0
                            noise_floor = max(30.0, min(800.0, noise_floor * 0.96 + rms * 0.04))
                    else:
                        utterance_chunks.append(frame)
                        if is_voice:
                            speech_frames += 1
                            if silence_count == 0:
                                resume_voice_count = 0
                            else:
                                resume_voice_count += 1
                                if resume_voice_count >= RESUME_CONFIRM_FRAMES:
                                    silence_count = 0
                                    resume_voice_count = 0
                                else:
                                    silence_count += 1
                        else:
                            resume_voice_count = 0
                            silence_count += 1

                        end_silence = WAKE_END_SILENCE_FRAMES if mode == 'wake' else END_SILENCE_FRAMES
                        max_frames = WAKE_MAX_UTTERANCE_FRAMES if mode == 'wake' else MAX_UTTERANCE_FRAMES
                        hit_silence = silence_count >= end_silence
                        hit_cap = len(utterance_chunks) >= max_frames

                        if hit_silence or hit_cap:
                            if speech_frames >= MIN_SPEECH_FRAMES:
                                trim = max(0, silence_count - TRAILING_KEEP_FRAMES)
                                chunks_to_send = (
                                    utterance_chunks[:-trim]
                                    if trim > 0 and trim < len(utterance_chunks)
                                    else utterance_chunks
                                )
                                pcm_data = b''.join(chunks_to_send)
                                try:
                                    utterance_queue.put_nowait((mode, pcm_data))
                                except queue.Full:
                                    try:
                                        utterance_queue.get_nowait()
                                    except queue.Empty:
                                        pass
                                    try:
                                        utterance_queue.put_nowait((mode, pcm_data))
                                    except queue.Full:
                                        pass

                            in_speech = False
                            above_count = 0
                            silence_count = 0
                            resume_voice_count = 0
                            speech_frames = 0
                            utterance_chunks = []

                process_frame(first_frame)

                while not _stop_event.is_set():
                    frame = read_exact(rec_proc.stdout, FRAME_BYTES)
                    if not frame:
                        break
                    process_frame(frame)

                try:
                    rec_proc.terminate()
                    rec_proc.wait(timeout=1.0)
                except Exception:
                    try:
                        rec_proc.kill()
                    except Exception:
                        pass
                rec_proc = None
                break

            if not _stop_event.is_set():
                # Brief backoff before reconnecting if audio server restarted
                _stop_event.wait(1.0 if captured_any else 2.5)
    finally:
        request_stop()
        with _active_rec_lock:
            _active_rec_proc = None
        if rec_proc:
            try:
                rec_proc.terminate()
                rec_proc.wait(timeout=1.0)
            except Exception:
                try:
                    rec_proc.kill()
                except Exception:
                    pass
        try:
            utterance_queue.put_nowait(None)
        except queue.Full:
            pass
        worker.join(timeout=2.5)

    return 0


if __name__ == '__main__':
    sys.exit(main())
