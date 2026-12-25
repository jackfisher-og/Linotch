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
import pathlib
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


# --- Music Track Resolution (Zero-API-Key) ---

_MUSIC_USER_AGENT = (
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
    '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
)
_AUDIO_EXTS = frozenset({
    '.mp3', '.flac', '.ogg', '.opus', '.m4a', '.wav', '.aac', '.wma', '.webm', '.alac',
})
_UNWANTED_TRACK_TERMS = ('karaoke', 'tribute', 'ringtone', '8-bit', '8 bit', 'lullaby')


def _http_get_text(url, timeout=3.0, max_bytes=1024 * 1024):
    req = urllib.request.Request(
        url,
        headers={
            'User-Agent': _MUSIC_USER_AGENT,
            'Accept-Language': 'en-US,en;q=0.9',
        },
    )
    ctx = ssl.create_default_context()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
            if resp.status >= 400:
                return None
            raw = resp.read(max_bytes)
            return raw.decode('utf-8', errors='replace')
    except Exception:
        return None


def _http_get_json(url, timeout=3.0):
    text = _http_get_text(url, timeout=timeout)
    if not text:
        return None
    try:
        return json.loads(text)
    except Exception:
        return None


def _norm_music_text(text):
    return re.sub(r'[^a-z0-9]+', ' ', (text or '').lower()).strip()


def _split_song_query(raw):
    cleaned = re.sub(r'\s+', ' ', (raw or '').strip())
    m = re.match(r'^(.+?)\s+by\s+(.+)$', cleaned, re.IGNORECASE)
    if m:
        title_part = m.group(1).strip()
        artist_part = m.group(2).strip()
        search_term = f'{title_part} {artist_part}'.strip()
        return search_term, _norm_music_text(title_part), _norm_music_text(artist_part)
    return cleaned, _norm_music_text(cleaned), ''


def _strip_feat_suffix(title):
    return re.sub(
        r'\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring|with)\b[^\)\]]*[\)\]]',
        '',
        title or '',
        flags=re.IGNORECASE,
    ).strip()


def _score_track_candidate(query_norm, title_hint, artist_hint, track_title, track_artist):
    t_norm = _norm_music_text(track_title)
    t_base = _norm_music_text(_strip_feat_suffix(track_title))
    a_norm = _norm_music_text(track_artist)
    combined = f'{t_norm} {a_norm}'.strip()
    if not combined:
        return -100

    score = 0.0
    if title_hint:
        if t_norm == title_hint or t_base == title_hint:
            score += 65
        elif t_norm.startswith(title_hint) or title_hint in t_norm:
            score += 42
        else:
            t_words = set(t_norm.split())
            h_words = [w for w in title_hint.split() if len(w) >= 2]
            if h_words:
                matched = sum(1 for w in h_words if w in t_words)
                score += 35 * (matched / len(h_words))

    if artist_hint:
        if a_norm == artist_hint:
            score += 50
        elif artist_hint in a_norm or a_norm in artist_hint:
            score += 36
        else:
            a_words = set(a_norm.split())
            h_words = [w for w in artist_hint.split() if len(w) >= 2]
            if h_words:
                matched = sum(1 for w in h_words if w in a_words)
                score += 30 * (matched / len(h_words))
    else:
        c_words = set(combined.split())
        q_words = [w for w in query_norm.split() if len(w) >= 2]
        if q_words:
            matched = sum(1 for w in q_words if w in c_words)
            score += 35 * (matched / len(q_words))

    for bad in _UNWANTED_TRACK_TERMS:
        if bad in combined and bad not in query_norm:
            score -= 45

    if 'instrumental' in combined and 'instrumental' not in query_norm:
        score -= 20
    if 'cover' in combined and 'cover' not in query_norm:
        score -= 18

    return score


def _search_itunes_track(raw_query):
    search_term, title_hint, artist_hint = _split_song_query(raw_query)
    query_norm = _norm_music_text(search_term)
    if not query_norm:
        return None

    encoded = urllib.parse.quote_plus(search_term)
    data = _http_get_json(
        f'https://itunes.apple.com/search?term={encoded}&media=music&entity=song&limit=8',
        timeout=2.6,
    )
    results = data.get('results') if isinstance(data, dict) else None
    if not isinstance(results, list) or not results:
        return None

    best = None
    best_score = -999.0
    for idx, item in enumerate(results):
        if not isinstance(item, dict):
            continue
        url = item.get('trackViewUrl') or ''
        title = item.get('trackName') or ''
        artist = item.get('artistName') or ''
        if not url or not title:
            continue
        score = _score_track_candidate(query_norm, title_hint, artist_hint, title, artist) - idx * 1.5
        if score > best_score:
            best_score = score
            track_id = item.get('trackId')
            best = {
                'id': str(track_id) if track_id else '',
                'title': title,
                'artist': artist,
                'url': url,
                'source': 'itunes',
                'score': score,
            }
    return best


def _search_deezer_track(raw_query):
    search_term, title_hint, artist_hint = _split_song_query(raw_query)
    query_norm = _norm_music_text(search_term)
    if not query_norm:
        return None

    encoded = urllib.parse.quote_plus(search_term)
    data = _http_get_json(
        f'https://api.deezer.com/search/track?q={encoded}&limit=8',
        timeout=2.6,
    )
    items = data.get('data') if isinstance(data, dict) else None
    if not isinstance(items, list) or not items:
        return None

    best = None
    best_score = -999.0
    for idx, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        track_id = item.get('id')
        title = item.get('title') or ''
        artist_obj = item.get('artist') or {}
        artist = artist_obj.get('name') if isinstance(artist_obj, dict) else ''
        link = item.get('link') or (f'https://www.deezer.com/track/{track_id}' if track_id else '')
        if not link or not title:
            continue
        score = _score_track_candidate(query_norm, title_hint, artist_hint, title, artist) - idx * 1.5
        if score > best_score:
            best_score = score
            best = {
                'id': str(track_id) if track_id else '',
                'title': title,
                'artist': artist or '',
                'url': link,
                'source': 'deezer',
                'score': score,
            }
    return best


def _search_seed_tracks(raw_query):
    """Query iTunes and Deezer concurrently and return both matches."""
    results = {'itunes': None, 'deezer': None}

    def _run_itunes():
        results['itunes'] = _search_itunes_track(raw_query)

    def _run_deezer():
        results['deezer'] = _search_deezer_track(raw_query)

    t1 = threading.Thread(target=_run_itunes, daemon=True)
    t2 = threading.Thread(target=_run_deezer, daemon=True)
    t1.start()
    t2.start()
    t1.join(timeout=2.8)
    t2.join(timeout=2.8)
    return results['itunes'], results['deezer']


def _search_best_seed_track(raw_query):
    it, dz = _search_seed_tracks(raw_query)
    if it and dz:
        return it if it['score'] >= dz['score'] else dz
    return it or dz


def _search_statsfm_tracks(title_query):
    if not title_query:
        return []
    encoded = urllib.parse.quote_plus(title_query)
    data = _http_get_json(
        f'https://api.stats.fm/api/v1/search/elastic?query={encoded}&type=track&limit=15',
        timeout=3.0,
    )
    items = data.get('items') if isinstance(data, dict) else None
    tracks = items.get('tracks') if isinstance(items, dict) else None
    return tracks if isinstance(tracks, list) else []


def _resolve_spotify_via_statsfm(raw_query, it_seed, dz_seed):
    search_term, title_hint, artist_hint = _split_song_query(raw_query)
    best_seed = dz_seed if (dz_seed and (not it_seed or dz_seed['score'] >= it_seed['score'])) else it_seed

    effective_title_hint = title_hint or _norm_music_text(best_seed['title'] if best_seed else '')
    effective_artist_hint = artist_hint or _norm_music_text(best_seed['artist'] if best_seed else '')
    query_norm = _norm_music_text(search_term)

    # Build unique title queries (Deezer keeps "(feat. ...)" which matches Spotify's track naming)
    title_queries = []
    for candidate in (
        dz_seed['title'] if dz_seed else '',
        it_seed['title'] if it_seed else '',
        re.sub(r'\s+by\s+.+$', '', raw_query.strip(), flags=re.IGNORECASE).strip(),
    ):
        cleaned = (candidate or '').strip()
        if cleaned and cleaned.lower() not in {q.lower() for q in title_queries}:
            title_queries.append(cleaned)

    if not title_queries:
        return None

    all_tracks = []
    lock = threading.Lock()

    def _worker(q):
        found = _search_statsfm_tracks(q)
        if found:
            with lock:
                all_tracks.extend(found)

    threads = [threading.Thread(target=_worker, args=(q,), daemon=True) for q in title_queries[:3]]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=3.2)

    seen_ids = set()
    best = None
    best_score = -999.0

    for track in all_tracks:
        if not isinstance(track, dict):
            continue
        ext = track.get('externalIds') or {}
        sp_ids = ext.get('spotify') if isinstance(ext, dict) else None
        if not isinstance(sp_ids, list) or not sp_ids:
            continue
        track_id = sp_ids[0]
        if not isinstance(track_id, str) or len(track_id) < 16 or track_id in seen_ids:
            continue
        seen_ids.add(track_id)

        name = track.get('name') or ''
        artists_list = track.get('artists') or []
        artist_names = [a.get('name') for a in artists_list if isinstance(a, dict) and a.get('name')]
        artist_str = ', '.join(artist_names)
        popularity = track.get('spotifyPopularity') or 0

        score = _score_track_candidate(
            query_norm,
            effective_title_hint,
            effective_artist_hint,
            name,
            artist_str,
        )
        # Boost official popular releases over obscure covers/karaoke
        score += min(100, max(0, popularity)) * 0.42

        if score > best_score:
            best_score = score
            best = {
                'track_id': track_id,
                'title': name or (best_seed['title'] if best_seed else raw_query),
                'artist': artist_str or (best_seed['artist'] if best_seed else ''),
                'score': score,
            }

    return best if best and best_score >= 30 else None


def _lookup_songlink_page(it_seed, dz_seed, yt_video_id=None):
    """Fetch public song.link page __NEXT_DATA__ (zero API key) for cross-platform URLs."""
    urls = []
    if dz_seed and dz_seed.get('id'):
        urls.append(f"https://song.link/d/{dz_seed['id']}")
    if it_seed and it_seed.get('id'):
        urls.append(f"https://song.link/i/{it_seed['id']}")
    if yt_video_id:
        urls.append(f'https://song.link/y/{yt_video_id}')

    merged = {}
    for page_url in urls:
        html = _http_get_text(page_url, timeout=3.5, max_bytes=300 * 1024)
        if not html:
            continue
        m = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.S)
        if not m:
            continue
        try:
            nd = json.loads(m.group(1))
        except Exception:
            continue
        sections = (
            nd.get('props', {})
            .get('pageProps', {})
            .get('pageData', {})
            .get('sections', [])
        )
        for sec in sections:
            if not isinstance(sec, dict):
                continue
            for link in sec.get('links', []):
                if not isinstance(link, dict):
                    continue
                plat = link.get('platform')
                u = link.get('url') or link.get('nativeAppUriDesktop')
                if plat and u and plat not in merged:
                    merged[plat] = {'url': u, 'nativeAppUriDesktop': link.get('nativeAppUriDesktop')}
        if merged:
            break
    return merged or None


def _search_soundcloud_track(raw_query):
    search_term, _, _ = _split_song_query(raw_query)
    if not search_term:
        return None
    encoded = urllib.parse.quote_plus(search_term)
    html = _http_get_text(
        f'https://soundcloud.com/search/sounds?q={encoded}',
        timeout=3.0,
        max_bytes=250 * 1024,
    )
    if not html:
        return None

    skip_prefixes = (
        '/search', '/pages', '/terms', '/discover', '/upload',
        '/popular', '/charts', '/people', '/jobs', '/stations', '/pro',
    )
    for m in re.finditer(r'<a[^>]+href="(/[a-z0-9_-]+/[a-z0-9_-]+)"', html, re.I):
        path = m.group(1)
        if any(path.lower().startswith(p) for p in skip_prefixes):
            continue
        return f'https://soundcloud.com{path}'
    return None


def _search_youtube_video(raw_query):
    search_term, _, _ = _split_song_query(raw_query)
    if not search_term:
        return None
    encoded = urllib.parse.quote_plus(search_term)
    html = _http_get_text(
        f'https://www.youtube.com/results?search_query={encoded}',
        timeout=3.5,
        max_bytes=2500 * 1024,
    )
    if not html:
        return None

    m = re.search(
        r'"videoRenderer":\{"videoId":"([A-Za-z0-9_-]{11})".*?"title":\{"runs":\[\{"text":"((?:[^"\\]|\\.)+)"',
        html,
    )
    if m:
        vid = m.group(1)
        try:
            title = json.loads(f'"{m.group(2)}"')
        except Exception:
            title = m.group(2)
        return {'video_id': vid, 'title': title}

    m2 = re.search(r'"videoRenderer":\{"videoId":"([A-Za-z0-9_-]{11})"', html)
    if m2:
        return {'video_id': m2.group(1), 'title': search_term}

    return None


def _search_ddg_url(site_filter, raw_query, url_regex):
    search_term, _, _ = _split_song_query(raw_query)
    if not search_term:
        return None
    q = urllib.parse.quote_plus(f'site:{site_filter} {search_term}')
    html = _http_get_text(f'https://html.duckduckgo.com/html/?q={q}', timeout=3.0)
    if not html:
        return None

    # Decode DDG redirect parameters (uddg=...) before scanning
    unquoted = urllib.parse.unquote(html)
    m = re.search(url_regex, unquoted)
    return m.group(0) if m else None


def _get_music_dir():
    home = os.path.expanduser('~')
    user_dirs = os.path.join(home, '.config', 'user-dirs.dirs')
    if os.path.isfile(user_dirs):
        try:
            with open(user_dirs, 'r', encoding='utf-8', errors='replace') as fh:
                for line in fh:
                    line = line.strip()
                    if line.startswith('XDG_MUSIC_DIR='):
                        val = line.split('=', 1)[1].strip().strip('"').strip("'")
                        val = val.replace('$HOME', home)
                        if os.path.isdir(val):
                            return val
        except Exception:
            pass
    default_music = os.path.join(home, 'Music')
    return default_music if os.path.isdir(default_music) else None


def _search_local_music(raw_query):
    music_dir = _get_music_dir()
    if not music_dir:
        return None

    search_term, title_hint, artist_hint = _split_song_query(raw_query)
    query_norm = _norm_music_text(search_term)
    q_words = [w for w in query_norm.split() if len(w) >= 2]
    if not q_words:
        return None

    best_path = None
    best_title = None
    best_score = 0.0
    base_depth = music_dir.rstrip(os.sep).count(os.sep)
    scanned = 0

    for root, dirs, files in os.walk(music_dir):
        depth = root.rstrip(os.sep).count(os.sep) - base_depth
        if depth >= 4:
            dirs[:] = []
        for fname in files:
            scanned += 1
            if scanned > 4000:
                break
            stem, ext = os.path.splitext(fname)
            if ext.lower() not in _AUDIO_EXTS:
                continue
            parent = os.path.basename(root) if root != music_dir else ''
            score = _score_track_candidate(query_norm, title_hint, artist_hint, stem, parent)
            if score > best_score:
                best_score = score
                best_path = os.path.join(root, fname)
                best_title = stem
        if scanned > 4000:
            break

    if best_path and best_score >= 30:
        uri = pathlib.Path(best_path).as_uri()
        return {
            'title': best_title,
            'artist': '',
            'uri': uri,
            'url': uri,
            'fallback_uri': uri,
            'platform': 'local',
            'exact': True,
        }
    return None


def _build_platform_fallback(platform, raw_query):
    search_term, _, _ = _split_song_query(raw_query)
    enc_path = urllib.parse.quote(search_term, safe='')
    enc_plus = urllib.parse.quote_plus(search_term)

    fallbacks = {
        'spotify': f'spotify:search:{enc_path}',
        'youtube_music': f'https://music.youtube.com/search?q={enc_plus}',
        'youtube': f'https://www.youtube.com/results?search_query={enc_plus}',
        'tidal': f'https://listen.tidal.com/search?q={enc_plus}',
        'apple_music': f'https://music.apple.com/search?term={enc_plus}',
        'deezer': f'https://www.deezer.com/search/{enc_path}',
        'soundcloud': f'https://soundcloud.com/search?q={enc_plus}',
        'amazon_music': f'https://music.amazon.com/search/{enc_path}',
    }
    return fallbacks.get(platform, f'https://www.youtube.com/results?search_query={enc_plus}')


def resolve_song(query, platform='spotify'):
    raw = (query or '').strip()
    if not raw:
        return None

    plat = (platform or 'spotify').strip().lower()
    if plat == 'local':
        return _search_local_music(raw)

    fallback_uri = _build_platform_fallback(plat, raw)

    # Direct fast paths for YouTube / YouTube Music
    if plat in ('youtube', 'youtube_music'):
        yt = _search_youtube_video(raw)
        if yt and yt.get('video_id'):
            vid = yt['video_id']
            url = (
                f'https://music.youtube.com/watch?v={vid}'
                if plat == 'youtube_music'
                else f'https://www.youtube.com/watch?v={vid}'
            )
            return {
                'title': yt.get('title') or raw,
                'artist': '',
                'uri': url,
                'url': url,
                'fallback_uri': fallback_uri,
                'platform': plat,
                'exact': True,
            }

        it_seed, dz_seed = _search_seed_tracks(raw)
        seed = dz_seed if (dz_seed and (not it_seed or dz_seed['score'] >= it_seed['score'])) else it_seed
        links = _lookup_songlink_page(it_seed, dz_seed)
        key = 'youtubeMusic' if plat == 'youtube_music' else 'youtube'
        entry = (links or {}).get(key) or (links or {}).get('youtube')
        if isinstance(entry, dict) and entry.get('url'):
            url = entry['url']
            if plat == 'youtube_music':
                url = url.replace('www.youtube.com/', 'music.youtube.com/')
            return {
                'title': seed['title'] if seed else raw,
                'artist': seed['artist'] if seed else '',
                'uri': url,
                'url': url,
                'fallback_uri': fallback_uri,
                'platform': plat,
                'exact': True,
            }

        return {
            'title': raw,
            'artist': '',
            'uri': fallback_uri,
            'url': fallback_uri,
            'fallback_uri': fallback_uri,
            'platform': plat,
            'exact': False,
        }

    # Direct fast path for SoundCloud
    if plat == 'soundcloud':
        sc_url = _search_soundcloud_track(raw)
        if sc_url:
            return {
                'title': raw,
                'artist': '',
                'uri': sc_url,
                'url': sc_url,
                'fallback_uri': fallback_uri,
                'platform': 'soundcloud',
                'exact': True,
            }
        return {
            'title': raw,
            'artist': '',
            'uri': fallback_uri,
            'url': fallback_uri,
            'fallback_uri': fallback_uri,
            'platform': 'soundcloud',
            'exact': False,
        }

    # Direct fast path for Deezer
    if plat == 'deezer':
        dz = _search_deezer_track(raw)
        if dz and dz.get('id'):
            url = f"https://www.deezer.com/track/{dz['id']}"
            return {
                'title': dz['title'],
                'artist': dz['artist'],
                'uri': f"deezer://www.deezer.com/track/{dz['id']}",
                'url': url,
                'fallback_uri': fallback_uri,
                'platform': 'deezer',
                'exact': True,
            }
        return {
            'title': raw,
            'artist': '',
            'uri': fallback_uri,
            'url': fallback_uri,
            'fallback_uri': fallback_uri,
            'platform': 'deezer',
            'exact': False,
        }

    # Direct fast path for Apple Music / Cider
    if plat == 'apple_music':
        it = _search_itunes_track(raw)
        if it and it.get('url'):
            return {
                'title': it['title'],
                'artist': it['artist'],
                'uri': it['url'],
                'url': it['url'],
                'fallback_uri': fallback_uri,
                'platform': 'apple_music',
                'exact': True,
            }
        return {
            'title': raw,
            'artist': '',
            'uri': fallback_uri,
            'url': fallback_uri,
            'fallback_uri': fallback_uri,
            'platform': 'apple_music',
            'exact': False,
        }

    # Spotify: iTunes/Deezer seed metadata + stats.fm Spotify track ID resolution
    it_seed, dz_seed = _search_seed_tracks(raw)
    seed = dz_seed if (dz_seed and (not it_seed or dz_seed['score'] >= it_seed['score'])) else it_seed
    title = seed['title'] if seed else raw
    artist = seed['artist'] if seed else ''

    if plat == 'spotify':
        sp_match = _resolve_spotify_via_statsfm(raw, it_seed, dz_seed)
        if sp_match and sp_match.get('track_id'):
            track_id = sp_match['track_id']
            return {
                'title': sp_match['title'] or title,
                'artist': sp_match['artist'] or artist,
                'track_id': track_id,
                'uri': f'spotify:track:{track_id}',
                'url': f'https://open.spotify.com/track/{track_id}',
                'fallback_uri': fallback_uri,
                'platform': 'spotify',
                'exact': True,
            }

        return {
            'title': title,
            'artist': artist,
            'uri': fallback_uri,
            'url': f'https://open.spotify.com/search/{urllib.parse.quote(raw, safe="")}',
            'fallback_uri': fallback_uri,
            'platform': 'spotify',
            'exact': False,
        }

    # Cross-platform resolution via public song.link page (Tidal, Amazon Music)
    links = _lookup_songlink_page(it_seed, dz_seed)

    if plat == 'tidal':
        td_entry = (links or {}).get('tidal') if isinstance(links, dict) else None
        td_url = td_entry.get('url') if isinstance(td_entry, dict) else None
        if td_url:
            m = re.search(r'/track/(\d+)', td_url)
            tid = m.group(1) if m else None
            https_url = f'https://listen.tidal.com/track/{tid}' if tid else td_url
            deep_uri = f'tidal://track/{tid}' if tid else https_url
            return {
                'title': title,
                'artist': artist,
                'uri': deep_uri,
                'url': https_url,
                'fallback_uri': fallback_uri,
                'platform': 'tidal',
                'exact': True,
            }

    if plat == 'amazon_music':
        am_entry = (links or {}).get('amazonMusic') if isinstance(links, dict) else None
        am_url = am_entry.get('url') if isinstance(am_entry, dict) else None
        if am_url:
            return {
                'title': title,
                'artist': artist,
                'uri': am_url,
                'url': am_url,
                'fallback_uri': fallback_uri,
                'platform': 'amazon_music',
                'exact': True,
            }

    return {
        'title': title,
        'artist': artist,
        'uri': fallback_uri,
        'url': fallback_uri,
        'fallback_uri': fallback_uri,
        'platform': plat,
        'exact': False,
    }


# --- Local File & Folder Resolution ---

_SKIP_WALK_DIRS = frozenset({
    'node_modules', '__pycache__', '.git', '.hg', '.svn', '.cache', '.local',
    '.config', '.var', '.mozilla', '.zen', '.npm', '.cargo', '.rustup',
    'venv', '.venv', 'dist', 'build', 'target', 'snap', 'Trash',
})

_FILE_TYPE_HINTS = {
    'pdf': {'.pdf'},
    'text': {'.txt', '.md', '.log', '.rtf'},
    'markdown': {'.md', '.markdown'},
    'doc': {'.doc', '.docx', '.odt', '.rtf', '.pdf'},
    'document': {'.doc', '.docx', '.odt', '.rtf', '.pdf', '.txt', '.md'},
    'spreadsheet': {'.xlsx', '.xls', '.ods', '.csv', '.tsv'},
    'sheet': {'.xlsx', '.xls', '.ods', '.csv'},
    'excel': {'.xlsx', '.xls', '.csv'},
    'csv': {'.csv', '.tsv'},
    'presentation': {'.pptx', '.ppt', '.odp', '.key'},
    'slides': {'.pptx', '.ppt', '.odp'},
    'image': {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.heic'},
    'photo': {'.png', '.jpg', '.jpeg', '.webp', '.heic', '.raw'},
    'picture': {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'},
    'video': {'.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v'},
    'audio': {'.mp3', '.flac', '.ogg', '.opus', '.m4a', '.wav', '.aac'},
    'archive': {'.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar'},
    'zip': {'.zip', '.tar', '.gz', '.7z'},
    'python': {'.py'},
    'javascript': {'.js', '.mjs', '.cjs'},
    'json': {'.json'},
}


def _load_xdg_user_dirs():
    home = os.path.expanduser('~')
    mapping = {
        'home': home,
        'desktop': os.path.join(home, 'Desktop'),
        'documents': os.path.join(home, 'Documents'),
        'downloads': os.path.join(home, 'Downloads'),
        'pictures': os.path.join(home, 'Pictures'),
        'videos': os.path.join(home, 'Videos'),
        'music': os.path.join(home, 'Music'),
    }
    xdg_keys = {
        'XDG_DESKTOP_DIR': 'desktop',
        'XDG_DOCUMENTS_DIR': 'documents',
        'XDG_DOWNLOAD_DIR': 'downloads',
        'XDG_PICTURES_DIR': 'pictures',
        'XDG_VIDEOS_DIR': 'videos',
        'XDG_MUSIC_DIR': 'music',
    }
    user_dirs = os.path.join(home, '.config', 'user-dirs.dirs')
    if os.path.isfile(user_dirs):
        try:
            with open(user_dirs, 'r', encoding='utf-8', errors='replace') as fh:
                for line in fh:
                    line = line.strip()
                    if '=' not in line or line.startswith('#'):
                        continue
                    k, v = line.split('=', 1)
                    k = k.strip()
                    if k in xdg_keys:
                        val = v.strip().strip('"').strip("'").replace('$HOME', home)
                        if os.path.isdir(val):
                            mapping[xdg_keys[k]] = val
        except Exception:
            pass

    aliases = {
        'document': mapping['documents'],
        'download': mapping['downloads'],
        'picture': mapping['pictures'],
        'video': mapping['videos'],
    }
    mapping.update(aliases)
    return {k: v for k, v in mapping.items() if os.path.isdir(v)}


def _edit_distance_small(a, b, max_dist=2):
    if abs(len(a) - len(b)) > max_dist:
        return max_dist + 1
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        curr = [i]
        row_min = i
        for j, cb in enumerate(b, 1):
            cost = 0 if ca == cb else 1
            val = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
            curr.append(val)
            if val < row_min:
                row_min = val
        if row_min > max_dist:
            return max_dist + 1
        prev = curr
    return prev[-1]


def _norm_fs_text(text):
    return re.sub(r'[^a-z0-9]+', ' ', (text or '').lower()).strip()


def _parse_file_query(raw_query):
    text = re.sub(r'\s+dot\s+', '.', (raw_query or '').strip(), flags=re.IGNORECASE)
    text = re.sub(r'^(?:the|my)\s+', '', text, flags=re.IGNORECASE).strip()

    ext_hints = set()
    stem_query = text

    # Explicit dotted extension (e.g. "resume.pdf", "notes.md")
    m = re.match(r'^(.+?)\.([a-z0-9]{1,8})$', text, re.IGNORECASE)
    if m:
        stem_query = m.group(1).strip()
        ext_hints.add(f'.{m.group(2).lower()}')
    else:
        # Optional trailing spoken type word (e.g. "resume pdf", "budget spreadsheet")
        words = text.split()
        if len(words) >= 2 and words[-1].lower() in _FILE_TYPE_HINTS:
            ext_hints.update(_FILE_TYPE_HINTS[words[-1].lower()])
            stem_query = ' '.join(words[:-1]).strip()

    return text, stem_query, ext_hints


def _score_fs_candidate(query_norm, query_compact, query_words, full_name, stem, parent_name=''):
    name_norm = _norm_fs_text(full_name)
    stem_norm = _norm_fs_text(stem)
    name_compact = name_norm.replace(' ', '')
    stem_compact = stem_norm.replace(' ', '')

    if not stem_compact and not name_compact:
        return 0.0

    if stem_norm == query_norm or name_norm == query_norm or stem_compact == query_compact or name_compact == query_compact:
        return 100.0

    stem_words = stem_norm.split()
    if query_words and stem_words:
        # Contiguous word sequence match
        qlen = len(query_words)
        for idx in range(len(stem_words) - qlen + 1):
            if stem_words[idx:idx + qlen] == query_words:
                return 90.0 if idx == 0 else 84.0

    if len(query_compact) >= 3:
        if stem_compact.startswith(query_compact) or name_compact.startswith(query_compact):
            return 86.0

    if len(query_words) > 1 and all(w in stem_words for w in query_words):
        return 78.0

    if len(query_compact) >= 4 and (query_compact in stem_compact or query_compact in name_compact):
        return 72.0

    if parent_name and len(query_words) > 1:
        combined_words = set(stem_words) | set(_norm_fs_text(parent_name).split())
        if all(w in combined_words for w in query_words):
            return 68.0

    if len(query_compact) >= 5:
        max_d = 2 if len(query_compact) >= 9 else 1
        d = _edit_distance_small(query_compact, stem_compact, max_d)
        if d <= max_d:
            return 66.0 if d == 1 else 62.0

    return 0.0


def _load_recent_file_paths():
    xbel = os.path.join(os.path.expanduser('~'), '.local', 'share', 'recently-used.xbel')
    if not os.path.isfile(xbel):
        return []
    try:
        with open(xbel, 'r', encoding='utf-8', errors='replace') as fh:
            content = fh.read(512 * 1024)
    except Exception:
        return []

    paths = []
    seen = set()
    for m in re.finditer(r'href="(file://[^"]+)"', content):
        uri = m.group(1)
        parsed = urllib.parse.urlparse(uri)
        path = urllib.parse.unquote(parsed.path)
        if path and path not in seen and os.path.isfile(path):
            seen.add(path)
            paths.append(path)
    return paths


def resolve_folder(query):
    raw = (query or '').strip()
    if not raw:
        return None

    cleaned = re.sub(r'^(?:the|my)\s+', '', raw, flags=re.IGNORECASE)
    cleaned = re.sub(r'\s+(?:folder|directory)$', '', cleaned, flags=re.IGNORECASE).strip()
    if not cleaned:
        return None

    # Direct explicit path (e.g. "~/Linotch" or "/tmp")
    expanded = os.path.expanduser(cleaned)
    if (cleaned.startswith('/') or cleaned.startswith('~')) and os.path.isdir(expanded):
        return {
            'name': os.path.basename(expanded.rstrip(os.sep)) or expanded,
            'path': expanded,
            'uri': pathlib.Path(expanded).as_uri(),
            'is_dir': True,
            'score': 120.0,
        }

    xdg = _load_xdg_user_dirs()
    norm = _norm_fs_text(cleaned)
    compact = norm.replace(' ', '')
    words = norm.split()
    if not compact:
        return None

    if norm in xdg:
        p = xdg[norm]
        return {
            'name': os.path.basename(p.rstrip(os.sep)) or 'Home',
            'path': p,
            'uri': pathlib.Path(p).as_uri(),
            'is_dir': True,
            'score': 115.0,
        }

    home = os.path.expanduser('~')
    base_depth = home.rstrip(os.sep).count(os.sep)
    best_path = None
    best_score = 0.0
    scanned = 0

    for root, dirs, _files in os.walk(home):
        depth = root.rstrip(os.sep).count(os.sep) - base_depth
        # Prune hidden and noisy directories
        dirs[:] = [d for d in dirs if not d.startswith('.') and d not in _SKIP_WALK_DIRS]
        parent_name = os.path.basename(root) if root != home else ''

        for dname in dirs:
            scanned += 1
            if scanned > 4500:
                break
            full_path = os.path.join(root, dname)
            score = _score_fs_candidate(norm, compact, words, dname, dname, parent_name)
            if score > 0:
                score -= depth * 3.0
                if score > best_score:
                    best_score = score
                    best_path = full_path

        if depth >= 2 or scanned > 4500:
            dirs[:] = []
        if scanned > 4500:
            break

    if best_path and best_score >= 62.0:
        return {
            'name': os.path.basename(best_path.rstrip(os.sep)) or best_path,
            'path': best_path,
            'uri': pathlib.Path(best_path).as_uri(),
            'is_dir': True,
            'score': best_score,
        }
    return None


def resolve_file(query, folder_hint=None, allowed_exts=None):
    raw = (query or '').strip()
    if not raw:
        return None

    full_q, stem_q, ext_hints = _parse_file_query(raw)
    full_norm = _norm_fs_text(full_q)
    stem_norm = _norm_fs_text(stem_q)
    if not stem_norm and not full_norm:
        return None

    stem_compact = stem_norm.replace(' ', '')
    stem_words = stem_norm.split()
    full_compact = full_norm.replace(' ', '')
    full_words = full_norm.split()

    now = time.time()
    best_path = None
    best_score = 0.0
    seen = set()

    def consider(path, depth=0, is_recent=False):
        nonlocal best_path, best_score
        if path in seen:
            return
        seen.add(path)

        fname = os.path.basename(path)
        if not fname or fname.startswith('.'):
            return
        stem, ext = os.path.splitext(fname)
        ext_low = ext.lower()
        if allowed_exts and ext_low not in allowed_exts:
            return
        parent = os.path.basename(os.path.dirname(path))

        s1 = _score_fs_candidate(stem_norm, stem_compact, stem_words, fname, stem, parent) if stem_norm else 0.0
        s2 = _score_fs_candidate(full_norm, full_compact, full_words, fname, stem, parent) if full_norm != stem_norm else 0.0
        score = max(s1, s2)
        if score <= 0:
            return

        if ext_hints:
            if ext_low in ext_hints:
                score += 12.0
            else:
                score -= 10.0

        if is_recent:
            score += 8.0

        try:
            age_days = max(0.0, (now - os.path.getmtime(path)) / 86400.0)
            if age_days <= 7.0:
                score += 4.0 * (1.0 - age_days / 7.0)
        except Exception:
            pass

        score -= depth * 2.5

        if score > best_score:
            best_score = score
            best_path = path

    # Determine search roots
    search_roots = []
    if folder_hint:
        folder_res = resolve_folder(folder_hint)
        if not folder_res:
            return None
        search_roots.append((folder_res['path'], 4))
    else:
        for recent_path in _load_recent_file_paths():
            consider(recent_path, depth=0, is_recent=True)

        xdg = _load_xdg_user_dirs()
        priority_keys = ('desktop', 'documents', 'downloads', 'pictures', 'videos', 'music')
        added_roots = set()
        for key in priority_keys:
            p = xdg.get(key)
            if p and p not in added_roots:
                added_roots.add(p)
                search_roots.append((p, 3))
        home = os.path.expanduser('~')
        if os.path.isdir(home) and home not in added_roots:
            search_roots.append((home, 2))

    scanned = 0
    max_scan = 6000
    for root_dir, max_depth in search_roots:
        base_depth = root_dir.rstrip(os.sep).count(os.sep)
        for root, dirs, files in os.walk(root_dir):
            depth = root.rstrip(os.sep).count(os.sep) - base_depth
            dirs[:] = [d for d in dirs if not d.startswith('.') and d not in _SKIP_WALK_DIRS]

            for fname in files:
                scanned += 1
                if scanned > max_scan:
                    break
                if fname.startswith('.'):
                    continue
                consider(os.path.join(root, fname), depth=depth, is_recent=False)

            if depth >= max_depth or scanned > max_scan:
                dirs[:] = []
            if scanned > max_scan:
                break
        if scanned > max_scan:
            break

    if best_path and best_score >= 58.0:
        return {
            'name': os.path.basename(best_path),
            'path': best_path,
            'folder': os.path.basename(os.path.dirname(best_path)),
            'uri': pathlib.Path(best_path).as_uri(),
            'is_dir': False,
            'score': best_score,
        }
    return None


def resolve_path(query, kind='auto'):
    raw = (query or '').strip()
    if not raw:
        return None

    mode = (kind or 'auto').strip().lower()
    if mode == 'folder':
        return resolve_folder(raw)
    if mode == 'file':
        return resolve_file(raw)

    # Auto mode: if explicit file extension or type hint is present, check files first
    _, _, ext_hints = _parse_file_query(raw)
    if ext_hints:
        f_res = resolve_file(raw)
        if f_res:
            return f_res

    folder_res = resolve_folder(raw)
    file_res = resolve_file(raw)

    if folder_res and file_res:
        return folder_res if folder_res.get('score', 0) >= file_res.get('score', 0) else file_res
    return folder_res or file_res


# --- Image File Format Conversion (Non-Destructive Copy) ---

_IMAGE_SOURCE_EXTS = frozenset({
    '.png', '.jpg', '.jpeg', '.webp', '.ico', '.bmp', '.gif',
    '.tiff', '.tif', '.avif', '.heic', '.heif', '.svg', '.tga', '.ppm', '.pgm', '.pbm',
})

_IMAGE_TARGET_EXT_MAP = {
    'png': 'png',
    'jpg': 'jpg',
    'jpeg': 'jpeg',
    'webp': 'webp',
    'ico': 'ico',
    'icon': 'ico',
    'bmp': 'bmp',
    'bitmap': 'bmp',
    'gif': 'gif',
    'tiff': 'tiff',
    'tif': 'tif',
    'avif': 'avif',
    'tga': 'tga',
    'ppm': 'ppm',
}

_PIL_FORMAT_MAP = {
    'png': 'PNG',
    'jpg': 'JPEG',
    'jpeg': 'JPEG',
    'webp': 'WEBP',
    'ico': 'ICO',
    'bmp': 'BMP',
    'gif': 'GIF',
    'tiff': 'TIFF',
    'tif': 'TIFF',
    'tga': 'TGA',
    'ppm': 'PPM',
}

_GDK_PIXBUF_FORMAT_MAP = {
    'png': 'png',
    'jpg': 'jpeg',
    'jpeg': 'jpeg',
    'bmp': 'bmp',
    'ico': 'ico',
    'tiff': 'tiff',
    'tif': 'tiff',
}


def _normalize_target_image_ext(raw_ext):
    cleaned = re.sub(r'[^a-z0-9]+', '', (raw_ext or '').lower().strip().lstrip('.'))
    return _IMAGE_TARGET_EXT_MAP.get(cleaned)


def _unique_output_path(src_path, target_ext):
    directory = os.path.dirname(src_path)
    stem, _ = os.path.splitext(os.path.basename(src_path))
    ext = f'.{target_ext}'
    candidate = os.path.join(directory, f'{stem}{ext}')
    if os.path.abspath(candidate) != os.path.abspath(src_path) and not os.path.exists(candidate):
        return candidate

    counter = 1
    while counter < 1000:
        alt = os.path.join(directory, f'{stem} ({counter}){ext}')
        if os.path.abspath(alt) != os.path.abspath(src_path) and not os.path.exists(alt):
            return alt
        counter += 1
    return os.path.join(directory, f'{stem}_{int(time.time())}{ext}')


def _cleanup_empty_file(path):
    try:
        if os.path.exists(path) and os.path.getsize(path) == 0:
            os.remove(path)
    except Exception:
        pass


def _convert_via_pillow(src_path, dst_path, target_ext):
    pil_fmt = _PIL_FORMAT_MAP.get(target_ext)
    if not pil_fmt:
        return False
    try:
        from PIL import Image
    except Exception:
        return False

    try:
        with Image.open(src_path) as img:
            out_img = img
            if pil_fmt in ('JPEG', 'BMP', 'PPM'):
                if out_img.mode in ('RGBA', 'LA') or (out_img.mode == 'P' and 'transparency' in out_img.info):
                    rgba = out_img.convert('RGBA')
                    bg = Image.new('RGB', rgba.size, (255, 255, 255))
                    bg.paste(rgba, mask=rgba.split()[-1])
                    out_img = bg
                elif out_img.mode != 'RGB':
                    out_img = out_img.convert('RGB')
            elif pil_fmt == 'ICO':
                if out_img.mode != 'RGBA':
                    out_img = out_img.convert('RGBA')
                max_dim = min(256, max(out_img.width, out_img.height))
                sizes = [(s, s) for s in (256, 128, 64, 48, 32, 16) if s <= max_dim] or [(min(256, out_img.width), min(256, out_img.height))]
                out_img.save(dst_path, format='ICO', sizes=sizes)
                return os.path.isfile(dst_path) and os.path.getsize(dst_path) > 0

            save_kwargs = {}
            if pil_fmt == 'JPEG':
                save_kwargs['quality'] = 92
            elif pil_fmt == 'WEBP':
                save_kwargs['quality'] = 90
            out_img.save(dst_path, format=pil_fmt, **save_kwargs)
            return os.path.isfile(dst_path) and os.path.getsize(dst_path) > 0
    except Exception:
        _cleanup_empty_file(dst_path)
        return False


def _convert_via_imagemagick(src_path, dst_path, target_ext):
    tool = shutil.which('magick') or shutil.which('convert')
    if not tool:
        return False

    # Use [0] frame selector for multi-frame inputs like animated GIF/ICO
    src_arg = f'{src_path}[0]' if not src_path.lower().endswith('.svg') else src_path
    cmd = [tool, src_arg]
    if target_ext in ('jpg', 'jpeg', 'bmp', 'ppm'):
        cmd += ['-background', 'white', '-alpha', 'remove', '-alpha', 'off']
    if target_ext == 'ico':
        cmd += ['-define', 'icon:auto-resize=256,128,64,48,32,16']
    elif target_ext in ('jpg', 'jpeg', 'webp'):
        cmd += ['-quality', '92']
    cmd.append(dst_path)

    try:
        res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        if res.returncode == 0 and os.path.isfile(dst_path) and os.path.getsize(dst_path) > 0:
            return True
    except Exception:
        pass
    _cleanup_empty_file(dst_path)
    return False


def _convert_via_ffmpeg(src_path, dst_path, target_ext):
    ffmpeg = shutil.which('ffmpeg')
    if not ffmpeg:
        return False

    cmd = [ffmpeg, '-v', 'error', '-y', '-i', src_path]
    if target_ext == 'ico':
        cmd += ['-vf', "scale='min(256,iw)':'min(256,ih)':force_original_aspect_ratio=decrease"]
    cmd += ['-frames:v', '1']
    if target_ext in ('jpg', 'jpeg'):
        cmd += ['-q:v', '2']
    elif target_ext == 'avif':
        cmd += ['-still-picture', '1']
    cmd.append(dst_path)

    try:
        res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        if res.returncode == 0 and os.path.isfile(dst_path) and os.path.getsize(dst_path) > 0:
            return True
    except Exception:
        pass
    _cleanup_empty_file(dst_path)
    return False


def _convert_via_gdk_pixbuf(src_path, dst_path, target_ext):
    gdk_fmt = _GDK_PIXBUF_FORMAT_MAP.get(target_ext)
    if not gdk_fmt:
        return False
    try:
        import gi
        gi.require_version('GdkPixbuf', '2.0')
        from gi.repository import GdkPixbuf
        pixbuf = GdkPixbuf.Pixbuf.new_from_file(src_path)
        if gdk_fmt == 'ico' and (pixbuf.get_width() > 256 or pixbuf.get_height() > 256):
            scale = min(256.0 / pixbuf.get_width(), 256.0 / pixbuf.get_height())
            pixbuf = pixbuf.scale_simple(
                max(1, int(round(pixbuf.get_width() * scale))),
                max(1, int(round(pixbuf.get_height() * scale))),
                GdkPixbuf.InterpType.BILINEAR,
            )
        pixbuf.savev(dst_path, gdk_fmt, [], [])
        return os.path.isfile(dst_path) and os.path.getsize(dst_path) > 0
    except Exception:
        _cleanup_empty_file(dst_path)
        return False


def _rasterize_svg_temp(svg_path):
    rsvg = shutil.which('rsvg-convert')
    if not rsvg:
        return None
    fd, tmp_png = tempfile.mkstemp(prefix='linotch_svg_', suffix='.png')
    os.close(fd)
    try:
        res = subprocess.run(
            [rsvg, '-o', tmp_png, svg_path],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
        if res.returncode == 0 and os.path.isfile(tmp_png) and os.path.getsize(tmp_png) > 0:
            return tmp_png
    except Exception:
        pass
    try:
        os.remove(tmp_png)
    except Exception:
        pass
    return None


def convert_image_file(query, target_type, folder_hint=None):
    target_ext = _normalize_target_image_ext(target_type)
    if not target_ext:
        return {'ok': False, 'error': 'unsupported_format'}

    # Find matching image file (supports direct path too)
    src_path = None
    expanded = os.path.expanduser((query or '').strip())
    if (expanded.startswith('/') or expanded.startswith('~')) and os.path.isfile(expanded):
        _, ext = os.path.splitext(expanded)
        if ext.lower() in _IMAGE_SOURCE_EXTS:
            src_path = expanded
    if not src_path:
        found = resolve_file(query, folder_hint=folder_hint, allowed_exts=_IMAGE_SOURCE_EXTS)
        if not found:
            return {'ok': False, 'error': 'not_found'}
        src_path = found['path']

    dst_path = _unique_output_path(src_path, target_ext)
    work_src = src_path
    tmp_raster = None

    try:
        if src_path.lower().endswith('.svg'):
            if target_ext == 'png' and shutil.which('rsvg-convert'):
                res = subprocess.run(
                    [shutil.which('rsvg-convert'), '-o', dst_path, src_path],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=10,
                )
                if res.returncode == 0 and os.path.isfile(dst_path) and os.path.getsize(dst_path) > 0:
                    return {
                        'ok': True,
                        'src_name': os.path.basename(src_path),
                        'dst_name': os.path.basename(dst_path),
                        'dst_path': dst_path,
                        'dst_uri': pathlib.Path(dst_path).as_uri(),
                        'ext': target_ext,
                    }
            tmp_raster = _rasterize_svg_temp(src_path)
            if tmp_raster:
                work_src = tmp_raster

        converted = (
            _convert_via_pillow(work_src, dst_path, target_ext)
            or _convert_via_imagemagick(work_src, dst_path, target_ext)
            or _convert_via_ffmpeg(work_src, dst_path, target_ext)
            or _convert_via_gdk_pixbuf(work_src, dst_path, target_ext)
        )

        if converted:
            return {
                'ok': True,
                'src_name': os.path.basename(src_path),
                'dst_name': os.path.basename(dst_path),
                'dst_path': dst_path,
                'dst_uri': pathlib.Path(dst_path).as_uri(),
                'ext': target_ext,
            }

        return {'ok': False, 'error': 'conversion_failed'}
    finally:
        if tmp_raster:
            try:
                os.remove(tmp_raster)
            except Exception:
                pass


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
                continue

            if isinstance(msg, dict) and msg.get('cmd') == 'resolve_song':
                req_id = msg.get('id')
                query = msg.get('query') or ''
                platform = msg.get('platform') or 'spotify'

                def _run_resolve_song(rid=req_id, q=query, plat=platform):
                    try:
                        result = resolve_song(q, platform=plat)
                    except Exception:
                        result = None
                    if not _stop_event.is_set():
                        emit({'type': 'song_resolved', 'id': rid, 'result': result})

                threading.Thread(target=_run_resolve_song, daemon=True).start()
                continue

            if isinstance(msg, dict) and msg.get('cmd') == 'resolve_file':
                req_id = msg.get('id')
                query = msg.get('query') or ''
                folder_hint = msg.get('folder') or None

                def _run_resolve_file(rid=req_id, q=query, folder=folder_hint):
                    try:
                        result = resolve_file(q, folder_hint=folder)
                    except Exception:
                        result = None
                    if not _stop_event.is_set():
                        emit({'type': 'file_resolved', 'id': rid, 'result': result})

                threading.Thread(target=_run_resolve_file, daemon=True).start()
                continue

            if isinstance(msg, dict) and msg.get('cmd') == 'resolve_folder':
                req_id = msg.get('id')
                query = msg.get('query') or ''

                def _run_resolve_folder(rid=req_id, q=query):
                    try:
                        result = resolve_folder(q)
                    except Exception:
                        result = None
                    if not _stop_event.is_set():
                        emit({'type': 'folder_resolved', 'id': rid, 'result': result})

                threading.Thread(target=_run_resolve_folder, daemon=True).start()
                continue

            if isinstance(msg, dict) and msg.get('cmd') == 'resolve_path':
                req_id = msg.get('id')
                query = msg.get('query') or ''
                kind = msg.get('kind') or 'auto'

                def _run_resolve_path(rid=req_id, q=query, k=kind):
                    try:
                        result = resolve_path(q, kind=k)
                    except Exception:
                        result = None
                    if not _stop_event.is_set():
                        emit({'type': 'path_resolved', 'id': rid, 'result': result})

                threading.Thread(target=_run_resolve_path, daemon=True).start()
                continue

            if isinstance(msg, dict) and msg.get('cmd') == 'convert_image':
                req_id = msg.get('id')
                query = msg.get('query') or ''
                target_type = msg.get('target_type') or ''
                folder_hint = msg.get('folder') or None

                def _run_convert_image(rid=req_id, q=query, tt=target_type, folder=folder_hint):
                    try:
                        result = convert_image_file(q, tt, folder_hint=folder)
                    except Exception:
                        result = {'ok': False, 'error': 'conversion_failed'}
                    if not _stop_event.is_set():
                        emit({'type': 'image_converted', 'id': rid, 'result': result})

                threading.Thread(target=_run_convert_image, daemon=True).start()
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
