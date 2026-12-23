import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const HELPER_TITLE = 'linotch-shelf-helper';
const HELPER_APP_ID = 'dev.linotch.ShelfHelper';

export class ShelfManager {
    constructor(extensionDir, callbacks) {
        this._extensionDir = extensionDir;
        this._callbacks = callbacks;
        this._destroyed = false;

        this._encoder = new TextEncoder();
        this._cancellable = new Gio.Cancellable();

        this._socketPath = GLib.build_filenamev([
            GLib.get_user_runtime_dir(),
            `linotch-shelf-${GLib.get_monotonic_time()}.sock`,
        ]);
        this._socketService = null;
        this._incomingId = null;
        this._connection = null;
        this._inputStream = null;
        this._outputStream = null;

        this._waylandClient = null;
        this._proc = null;
        this._metaWindow = null;
        this._windowUnmanagedId = null;

        this._visible = false;
        this._targetRect = null;
        this._pendingShow = false;
        this._itemCount = 0;
        this._theme = 'solid';

        this._windowCreatedId = global.display.connect(
            'window-created',
            (_display, win) => this._onWindowCreated(win)
        );
        this._windowMapId = global.window_manager.connect(
            'map',
            (_wm, actor) => this._onWindowMapped(actor)
        );

        this._xdndBeginId = null;
        this._xdndEndId = null;
        if (Main.xdndHandler) {
            this._xdndBeginId = Main.xdndHandler.connect('drag-begin', () => {
                if (!this._destroyed)
                    this._callbacks.onExternalDragBegin?.();
            });
            this._xdndEndId = Main.xdndHandler.connect('drag-end', () => {
                if (!this._destroyed)
                    this._callbacks.onExternalDragEnd?.();
            });
        }

        this._startSocketServer();
        this._spawnHelper();
    }

    get itemCount() {
        return this._itemCount;
    }

    setTheme(theme) {
        this._theme = theme || 'solid';
        if (this._connection)
            this._send({type: 'theme', theme: this._theme});
    }

    show(stageX, stageY, logicalWidth, logicalHeight, stageWidth, stageHeight, slideDir = null) {
        if (this._destroyed)
            return;

        this._visible = true;
        this._pendingSlideDir = slideDir;
        this._targetRect = {
            x: Math.round(stageX),
            y: Math.round(stageY),
            logicalWidth: Math.round(logicalWidth),
            logicalHeight: Math.round(logicalHeight),
            stageWidth: Math.round(stageWidth),
            stageHeight: Math.round(stageHeight),
        };

        if (!this._connection) {
            this._pendingShow = true;
            if (!this._proc && !this._waylandClient)
                this._spawnHelper();
            return;
        }

        const actor = this._metaWindow?.get_compositor_private?.();
        if (actor)
            this._suppressEffectForActor(actor);

        this._pendingShow = false;
        this._send({
            type: 'show',
            width: this._targetRect.logicalWidth,
            height: this._targetRect.logicalHeight,
            slideDir: this._pendingSlideDir,
            theme: this._theme,
        });

        if (this._metaWindow) {
            this._positionWindow();
            this._callbacks?.onWindowMapped?.();
        }
    }

    hide() {
        this._visible = false;
        this._pendingShow = false;

        const actor = this._metaWindow?.get_compositor_private?.();
        if (actor)
            this._suppressEffectForActor(actor);

        if (this._connection)
            this._send({type: 'hide'});
    }

    updatePosition(stageX, stageY, logicalWidth, logicalHeight, stageWidth, stageHeight) {
        if (!this._targetRect && !this._visible)
            return;

        this._targetRect = {
            x: Math.round(stageX),
            y: Math.round(stageY),
            logicalWidth: Math.round(logicalWidth),
            logicalHeight: Math.round(logicalHeight),
            stageWidth: Math.round(stageWidth),
            stageHeight: Math.round(stageHeight),
        };

        if (this._visible && this._metaWindow)
            this._positionWindow();
    }

    destroy() {
        this._destroyed = true;
        this._visible = false;
        this._pendingShow = false;

        if (this._windowCreatedId) {
            global.display.disconnect(this._windowCreatedId);
            this._windowCreatedId = null;
        }

        if (this._windowMapId) {
            global.window_manager.disconnect(this._windowMapId);
            this._windowMapId = null;
        }

        if (Main.xdndHandler) {
            if (this._xdndBeginId) {
                Main.xdndHandler.disconnect(this._xdndBeginId);
                this._xdndBeginId = null;
            }
            if (this._xdndEndId) {
                Main.xdndHandler.disconnect(this._xdndEndId);
                this._xdndEndId = null;
            }
        }

        this._detachMetaWindow();

        if (this._connection) {
            this._send({type: 'quit'});
            try {
                this._connection.close(null);
            } catch (_e) {
                // Ignore
            }
            this._connection = null;
        }

        this._inputStream = null;
        this._outputStream = null;

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        if (this._socketService) {
            if (this._incomingId) {
                this._socketService.disconnect(this._incomingId);
                this._incomingId = null;
            }
            this._socketService.stop();
            this._socketService.close();
            this._socketService = null;
        }

        if (this._proc) {
            try {
                this._proc.force_exit();
            } catch (_e) {
                // Ignore
            }
            this._proc = null;
        }
        this._waylandClient = null;

        this._unlinkSocket();
        this._callbacks = null;
    }

    _unlinkSocket() {
        try {
            const file = Gio.File.new_for_path(this._socketPath);
            if (file.query_exists(null))
                file.delete(null);
        } catch (_e) {
            // Ignore cleanup errors
        }
    }

    _startSocketServer() {
        this._unlinkSocket();

        this._socketService = new Gio.SocketService();
        const address = Gio.UnixSocketAddress.new(this._socketPath);
        this._socketService.add_address(
            address,
            Gio.SocketType.STREAM,
            Gio.SocketProtocol.DEFAULT,
            null
        );

        this._incomingId = this._socketService.connect('incoming', (_service, connection) => {
            if (this._destroyed)
                return true;

            this._acceptConnection(connection);
            return true;
        });

        this._socketService.start();
    }

    _acceptConnection(connection) {
        if (this._connection) {
            try {
                this._connection.close(null);
            } catch (_e) {
                // Ignore
            }
        }

        this._connection = connection;
        this._inputStream = Gio.DataInputStream.new(connection.get_input_stream());
        this._outputStream = connection.get_output_stream();

        this._readNextLine();
    }

    _readNextLine() {
        if (!this._inputStream || this._destroyed)
            return;

        this._inputStream.read_line_async(
            GLib.PRIORITY_DEFAULT,
            this._cancellable,
            (stream, res) => {
                if (this._destroyed)
                    return;

                let line;
                try {
                    [line] = stream.read_line_finish_utf8(res);
                } catch (_e) {
                    this._onHelperDisconnected();
                    return;
                }

                if (line === null) {
                    this._onHelperDisconnected();
                    return;
                }

                try {
                    const msg = JSON.parse(line);
                    this._handleMessage(msg);
                } catch (_e) {
                    // Ignore malformed message
                }

                this._readNextLine();
            }
        );
    }

    _onHelperDisconnected() {
        this._connection = null;
        this._inputStream = null;
        this._outputStream = null;
        this._proc = null;
        this._waylandClient = null;
        this._detachMetaWindow();

        if (!this._destroyed) {
            this._callbacks.onPointerChanged?.(false);
            this._callbacks.onDraggingChanged?.(false);
        }
    }

    _handleMessage(msg) {
        if (this._destroyed || !this._callbacks)
            return;

        switch (msg.type) {
        case 'ready':
            this._itemCount = msg.count ?? 0;
            this._send({type: 'theme', theme: this._theme});
            if (this._pendingShow && this._visible && this._targetRect) {
                this._pendingShow = false;
                this._send({
                    type: 'show',
                    width: this._targetRect.logicalWidth,
                    height: this._targetRect.logicalHeight,
                    slideDir: this._pendingSlideDir ?? null,
                    theme: this._theme,
                });
            }
            break;
        case 'pointer':
            this._callbacks.onPointerChanged?.(Boolean(msg.inside));
            break;
        case 'dragging':
            this._callbacks.onDraggingChanged?.(Boolean(msg.active));
            break;
        case 'scroll':
            this._callbacks.onScroll?.(msg.direction);
            break;
        case 'page':
            this._callbacks.onPageRequested?.(msg.page);
            break;
        case 'items-changed':
            this._itemCount = msg.count ?? 0;
            this._callbacks.onItemsChanged?.(this._itemCount);
            break;
        }
    }

    _send(msg) {
        if (!this._outputStream || this._destroyed)
            return;

        try {
            const bytes = new GLib.Bytes(this._encoder.encode(`${JSON.stringify(msg)}\n`));
            this._outputStream.write_bytes(bytes, null);
        } catch (_e) {
            // Helper may have closed
        }
    }

    _spawnHelper() {
        const gjsPath = GLib.find_program_in_path('gjs');
        if (!gjsPath)
            return;

        const helperPath = this._extensionDir.get_child('shelfHelper.js').get_path();
        const argv = [gjsPath, '-m', helperPath, '--socket', this._socketPath];

        // Try trusted WaylandClient first so we can hide the helper window from Alt-Tab/overview
        if (Meta.is_wayland_compositor?.()) {
            try {
                const launcher = new Gio.SubprocessLauncher({
                    flags: Gio.SubprocessFlags.NONE,
                });

                if (typeof Meta.WaylandClient?.new_subprocess === 'function') {
                    this._waylandClient = Meta.WaylandClient.new_subprocess(
                        global.context,
                        launcher,
                        argv
                    );
                    return;
                }

                if (typeof Meta.WaylandClient?.new === 'function') {
                    this._waylandClient = Meta.WaylandClient.new(global.context, launcher);
                    this._proc = this._waylandClient.spawnv(global.display, argv);
                    return;
                }
            } catch (_e) {
                this._waylandClient = null;
                this._proc = null;
            }
        }

        try {
            this._proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
        } catch (_e) {
            this._proc = null;
        }
    }

    _isHelperWindow(win) {
        if (!win)
            return false;

        if (this._waylandClient && typeof this._waylandClient.owns_window === 'function') {
            try {
                if (this._waylandClient.owns_window(win))
                    return true;
            } catch (_e) {
                // Fall back to metadata matching
            }
        }

        const appId = win.get_gtk_application_id?.() ?? '';
        const title = win.get_title?.() ?? '';
        return appId === HELPER_APP_ID || title === HELPER_TITLE;
    }

    _detachMetaWindow() {
        if (this._metaWindow && this._windowUnmanagedId) {
            this._metaWindow.disconnect(this._windowUnmanagedId);
            this._windowUnmanagedId = null;
        }
        this._metaWindow = null;
    }

    _suppressEffectForActor(actor) {
        if (!actor || typeof Main.wm?.skipNextEffect !== 'function')
            return;

        try {
            Main.wm.skipNextEffect(actor);
        } catch (_e) {
            // Ignore
        }
    }

    _onWindowCreated(win) {
        if (this._destroyed || !this._isHelperWindow(win))
            return;

        this._detachMetaWindow();
        this._metaWindow = win;
        this._windowUnmanagedId = win.connect('unmanaged', () => {
            this._detachMetaWindow();
            if (!this._destroyed && this._visible)
                this._callbacks.onWindowHidden?.();
        });

        const actor = win.get_compositor_private?.();
        if (actor)
            this._suppressEffectForActor(actor);

        this._configureWindow(win);
        if (this._visible && this._targetRect)
            this._positionWindow();
    }

    _onWindowMapped(actor) {
        if (this._destroyed || !actor)
            return;

        const win = actor.meta_window;
        if (!this._isHelperWindow(win))
            return;

        if (win !== this._metaWindow)
            this._onWindowCreated(win);

        // Immediately clear any window-map spring/scale animation Main.wm may have started
        actor.remove_all_transitions();
        actor.set_pivot_point(0, 0);
        actor.set_scale(1, 1);
        actor.set_translation(0, 0, 0);
        actor.opacity = 255;

        this._configureWindow(win);
        this._positionWindow();

        if (this._visible)
            this._callbacks.onWindowMapped?.();
    }

    _configureWindow(win) {
        try {
            win.make_above();
            win.stick();

            if (typeof win.hide_from_window_list === 'function')
                win.hide_from_window_list();
            else if (
                this._waylandClient &&
                typeof this._waylandClient.hide_from_window_list === 'function'
            )
                this._waylandClient.hide_from_window_list(win);
        } catch (_e) {
            // Ignore optional Mutter window calls
        }
    }

    _positionWindow() {
        if (!this._metaWindow || !this._targetRect)
            return;

        const {x, y, stageWidth, stageHeight} = this._targetRect;
        try {
            this._metaWindow.move_resize_frame(false, x, y, stageWidth, stageHeight);
        } catch (_e) {
            try {
                this._metaWindow.move_frame(false, x, y);
            } catch (_e2) {
                // Ignore
            }
        }
    }
}
