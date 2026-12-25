import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export class VoiceMonitor {
    constructor(extensionDir, callbacks) {
        this._extensionDir = extensionDir;
        this._callbacks = callbacks ?? {};
        this._destroyed = false;
        this._active = false;
        this._mode = 'command';
        this._restartTimeoutId = null;

        this._proc = null;
        this._stdinStream = null;
        this._stdoutStream = null;
        this._cancellable = null;
        this._encoder = new TextEncoder();

        this._reqSeq = 0;
        this._pendingSiteResolves = new Map();
        this._pendingSongResolves = new Map();
        this._pendingFileResolves = new Map();
        this._pendingFolderResolves = new Map();
        this._pendingPathResolves = new Map();
        this._pendingImageConverts = new Map();
    }

    get active() {
        return this._active;
    }

    get mode() {
        return this._mode;
    }

    start(mode = 'command') {
        if (this._destroyed)
            return;

        const normalized = mode === 'wake' ? 'wake' : 'command';
        if (this._active) {
            this.setMode(normalized);
            return;
        }

        this._mode = normalized;
        this._active = true;
        this._clearRestartTimeout();
        this._spawnHelper();
    }

    setMode(mode) {
        const normalized = mode === 'wake' ? 'wake' : 'command';
        if (this._mode === normalized)
            return;

        this._mode = normalized;
        if (this._active && this._stdinStream) {
            const payload = `${JSON.stringify({cmd: 'set_mode', mode: normalized})}\n`;
            try {
                this._stdinStream.write_all(this._encoder.encode(payload), null);
            } catch (_e) {
                // Ignore if helper is restarting
            }
        }
    }

    stop() {
        this._clearRestartTimeout();
        if (!this._active && !this._proc)
            return;

        this._active = false;
        this._failPendingResolves();
        this._teardownHelper();
    }

    _clearRestartTimeout() {
        if (this._restartTimeoutId) {
            GLib.Source.remove(this._restartTimeoutId);
            this._restartTimeoutId = null;
        }
    }

    destroy() {
        this._destroyed = true;
        this.stop();
        this._callbacks = null;
        this._extensionDir = null;
    }

    resolveSite(query, allowLucky, callback) {
        if (!this._active || this._destroyed || !this._stdinStream) {
            callback(null);
            return;
        }

        const id = ++this._reqSeq;
        this._pendingSiteResolves.set(id, callback);

        const payload = `${JSON.stringify({
            cmd: 'resolve_site',
            id,
            query,
            allow_lucky: Boolean(allowLucky),
        })}\n`;

        try {
            this._stdinStream.write_all(this._encoder.encode(payload), null);
        } catch (_e) {
            this._pendingSiteResolves.delete(id);
            callback(null);
        }
    }

    resolveSong(query, platform, callback) {
        if (!this._active || this._destroyed || !this._stdinStream) {
            callback(null);
            return;
        }

        const id = ++this._reqSeq;
        this._pendingSongResolves.set(id, callback);

        const payload = `${JSON.stringify({
            cmd: 'resolve_song',
            id,
            query,
            platform: platform || 'spotify',
        })}\n`;

        try {
            this._stdinStream.write_all(this._encoder.encode(payload), null);
        } catch (_e) {
            this._pendingSongResolves.delete(id);
            callback(null);
        }
    }

    resolveFile(query, folderHint, callback) {
        if (!this._active || this._destroyed || !this._stdinStream) {
            callback(null);
            return;
        }

        const id = ++this._reqSeq;
        this._pendingFileResolves.set(id, callback);

        const payload = `${JSON.stringify({
            cmd: 'resolve_file',
            id,
            query,
            folder: folderHint || null,
        })}\n`;

        try {
            this._stdinStream.write_all(this._encoder.encode(payload), null);
        } catch (_e) {
            this._pendingFileResolves.delete(id);
            callback(null);
        }
    }

    resolveFolder(query, callback) {
        if (!this._active || this._destroyed || !this._stdinStream) {
            callback(null);
            return;
        }

        const id = ++this._reqSeq;
        this._pendingFolderResolves.set(id, callback);

        const payload = `${JSON.stringify({
            cmd: 'resolve_folder',
            id,
            query,
        })}\n`;

        try {
            this._stdinStream.write_all(this._encoder.encode(payload), null);
        } catch (_e) {
            this._pendingFolderResolves.delete(id);
            callback(null);
        }
    }

    resolvePath(query, kind, callback) {
        if (!this._active || this._destroyed || !this._stdinStream) {
            callback(null);
            return;
        }

        const id = ++this._reqSeq;
        this._pendingPathResolves.set(id, callback);

        const payload = `${JSON.stringify({
            cmd: 'resolve_path',
            id,
            query,
            kind: kind || 'auto',
        })}\n`;

        try {
            this._stdinStream.write_all(this._encoder.encode(payload), null);
        } catch (_e) {
            this._pendingPathResolves.delete(id);
            callback(null);
        }
    }

    convertImage(query, targetType, folderHint, callback) {
        if (!this._active || this._destroyed || !this._stdinStream) {
            callback(null);
            return;
        }

        const id = ++this._reqSeq;
        this._pendingImageConverts.set(id, callback);

        const payload = `${JSON.stringify({
            cmd: 'convert_image',
            id,
            query,
            target_type: targetType,
            folder: folderHint || null,
        })}\n`;

        try {
            this._stdinStream.write_all(this._encoder.encode(payload), null);
        } catch (_e) {
            this._pendingImageConverts.delete(id);
            callback(null);
        }
    }

    _failPendingResolves() {
        if (this._pendingSiteResolves.size > 0)
            this._pendingSiteResolves.clear();
        if (this._pendingSongResolves.size > 0)
            this._pendingSongResolves.clear();
        if (this._pendingFileResolves.size > 0)
            this._pendingFileResolves.clear();
        if (this._pendingFolderResolves.size > 0)
            this._pendingFolderResolves.clear();
        if (this._pendingPathResolves.size > 0)
            this._pendingPathResolves.clear();
        if (this._pendingImageConverts.size > 0)
            this._pendingImageConverts.clear();
    }

    _spawnHelper() {
        const helperPath = this._extensionDir.get_child('voiceHelper.py').get_path();
        this._cancellable = new Gio.Cancellable();

        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE,
            });
            this._proc = launcher.spawnv(['python3', '-Bu', helperPath, '--mode', this._mode]);
        } catch (e) {
            this._active = false;
            this._callbacks?.onError?.(`Voice helper launch failed: ${e.message}`);
            return;
        }

        const proc = this._proc;
        this._stdinStream = proc.get_stdin_pipe();
        this._stdoutStream = Gio.DataInputStream.new(proc.get_stdout_pipe());

        proc.wait_async(null, (p, res) => {
            try {
                p.wait_finish(res);
            } catch (_e) {
                // Ignore
            }
            if (this._proc === p) {
                this._proc = null;
                this._stdinStream = null;
                this._stdoutStream = null;
                if (this._active && !this._destroyed) {
                    this._clearRestartTimeout();
                    this._restartTimeoutId = GLib.timeout_add(
                        GLib.PRIORITY_DEFAULT,
                        2000,
                        () => {
                            this._restartTimeoutId = null;
                            if (this._active && !this._destroyed && !this._proc)
                                this._spawnHelper();
                            return GLib.SOURCE_REMOVE;
                        }
                    );
                }
            }
        });

        this._readNextLine(this._stdoutStream, this._cancellable);
    }

    _teardownHelper() {
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        if (this._stdinStream) {
            try {
                this._stdinStream.write_all(this._encoder.encode('quit\n'), null);
            } catch (_e) {
                // Ignore
            }
            try {
                this._stdinStream.close(null);
            } catch (_e) {
                // Ignore
            }
            this._stdinStream = null;
        }

        if (this._stdoutStream) {
            try {
                this._stdoutStream.close(null);
            } catch (_e) {
                // Ignore
            }
            this._stdoutStream = null;
        }

        const proc = this._proc;
        this._proc = null;
        if (proc) {
            try {
                proc.send_signal(15); // SIGTERM
            } catch (_e) {
                try {
                    proc.force_exit();
                } catch (_e2) {
                    // Ignore
                }
            }
        }
    }

    _readNextLine(stream, cancellable) {
        if (!stream || !cancellable || cancellable.is_cancelled() || !this._active || this._destroyed)
            return;

        stream.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
            if (cancellable.is_cancelled() || !this._active || this._destroyed)
                return;

            let line;
            try {
                [line] = s.read_line_finish_utf8(res);
            } catch (_e) {
                return;
            }

            if (line === null)
                return;

            try {
                const msg = JSON.parse(line);
                this._handleMessage(msg);
            } catch (_e) {
                // Ignore malformed lines
            }

            this._readNextLine(s, cancellable);
        });
    }

    _handleMessage(msg) {
        if (!msg || !this._active || this._destroyed)
            return;

        switch (msg.type) {
        case 'level':
            if (typeof msg.level === 'number')
                this._callbacks?.onLevel?.(msg.level);
            break;
        case 'speech_start':
            this._callbacks?.onSpeechStart?.();
            break;
        case 'transcript':
            if (typeof msg.text === 'string' && msg.text.trim().length > 0) {
                const alts =
                    Array.isArray(msg.alternatives) && msg.alternatives.length > 0
                        ? msg.alternatives
                        : [msg.text];
                this._callbacks?.onTranscript?.(msg.text, msg.mode ?? this._mode, alts);
            }
            break;
        case 'site_resolved': {
            const cb = this._pendingSiteResolves.get(msg.id);
            if (cb) {
                this._pendingSiteResolves.delete(msg.id);
                cb(msg.url ?? null);
            }
            break;
        }
        case 'song_resolved': {
            const cb = this._pendingSongResolves.get(msg.id);
            if (cb) {
                this._pendingSongResolves.delete(msg.id);
                cb(msg.result ?? null);
            }
            break;
        }
        case 'file_resolved': {
            const cb = this._pendingFileResolves.get(msg.id);
            if (cb) {
                this._pendingFileResolves.delete(msg.id);
                cb(msg.result ?? null);
            }
            break;
        }
        case 'folder_resolved': {
            const cb = this._pendingFolderResolves.get(msg.id);
            if (cb) {
                this._pendingFolderResolves.delete(msg.id);
                cb(msg.result ?? null);
            }
            break;
        }
        case 'path_resolved': {
            const cb = this._pendingPathResolves.get(msg.id);
            if (cb) {
                this._pendingPathResolves.delete(msg.id);
                cb(msg.result ?? null);
            }
            break;
        }
        case 'image_converted': {
            const cb = this._pendingImageConverts.get(msg.id);
            if (cb) {
                this._pendingImageConverts.delete(msg.id);
                cb(msg.result ?? null);
            }
            break;
        }
        case 'error':
            this._callbacks?.onError?.(msg.message ?? 'Voice error');
            break;
        }
    }
}
