import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export class VoiceMonitor {
    constructor(extensionDir, callbacks) {
        this._extensionDir = extensionDir;
        this._callbacks = callbacks ?? {};
        this._destroyed = false;
        this._active = false;

        this._proc = null;
        this._stdinStream = null;
        this._stdoutStream = null;
        this._cancellable = null;
        this._encoder = new TextEncoder();

        this._reqSeq = 0;
        this._pendingSiteResolves = new Map();
    }

    get active() {
        return this._active;
    }

    start() {
        if (this._destroyed || this._active)
            return;

        this._active = true;
        this._spawnHelper();
    }

    stop() {
        if (!this._active && !this._proc)
            return;

        this._active = false;
        this._failPendingResolves();
        this._teardownHelper();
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

    _failPendingResolves() {
        if (this._pendingSiteResolves.size === 0)
            return;
        this._pendingSiteResolves.clear();
    }

    _spawnHelper() {
        const helperPath = this._extensionDir.get_child('voiceHelper.py').get_path();
        this._cancellable = new Gio.Cancellable();

        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE,
            });
            this._proc = launcher.spawnv(['python3', '-Bu', helperPath]);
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
            if (typeof msg.text === 'string' && msg.text.trim().length > 0)
                this._callbacks?.onTranscript?.(msg.text);
            break;
        case 'site_resolved': {
            const cb = this._pendingSiteResolves.get(msg.id);
            if (cb) {
                this._pendingSiteResolves.delete(msg.id);
                cb(msg.url ?? null);
            }
            break;
        }
        case 'error':
            this._callbacks?.onError?.(msg.message ?? 'Voice error');
            break;
        }
    }
}
