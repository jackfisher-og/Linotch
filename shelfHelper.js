#!/usr/bin/env gjs -m
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango';
import System from 'system';

const DEFAULT_WIDTH = 380;
const DEFAULT_HEIGHT = 98;
const SCROLL_COOLDOWN_US = 260_000;

const CSS = `
window.linotch-shelf-window {
    background-color: transparent;
    background: none;
    box-shadow: none;
    border: none;
    margin: 0;
    padding: 0;
}

.shelf-root {
    background-color: #000000;
    border-radius: 0 0 22px 22px;
    padding: 4px 16px 7px 16px;
}

.shelf-root.theme-frosted {
    background-color: rgba(14, 15, 20, 0.80);
    border: 1px solid rgba(255, 255, 255, 0.16);
    border-top: none;
}

.shelf-root.theme-liquid {
    background: linear-gradient(
        180deg,
        rgba(18, 22, 32, 0.72) 0%,
        rgba(9, 11, 18, 0.80) 100%
    );
    border: 1px solid rgba(255, 255, 255, 0.26);
    border-top: none;
    box-shadow: inset 0 -1px 0 rgba(255, 255, 255, 0.14);
}

.shelf-slide-content {
    transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease-out;
    transform: translateX(0px);
    opacity: 1;
}

.shelf-slide-content.slide-from-right {
    transition: none;
    transform: translateX(48px);
    opacity: 0;
}

.shelf-slide-content.slide-from-left {
    transition: none;
    transform: translateX(-48px);
    opacity: 0;
}

.shelf-dropzone {
    border: 1.5px dashed rgba(255, 255, 255, 0.24);
    border-radius: 12px;
    background-color: rgba(255, 255, 255, 0.04);
    padding: 8px 14px;
    transition: border-color 140ms ease, background-color 140ms ease;
}

.shelf-root.drop-active .shelf-dropzone,
.shelf-root.drop-active .shelf-files-area {
    border: 1.5px dashed #3b9eff;
    background-color: rgba(59, 158, 255, 0.16);
}

.shelf-dropzone-icon {
    color: rgba(255, 255, 255, 0.65);
}

.shelf-root.drop-active .shelf-dropzone-icon {
    color: #3b9eff;
}

.shelf-dropzone-title {
    color: rgba(255, 255, 255, 0.88);
    font-size: 12px;
    font-weight: 600;
}

.shelf-dropzone-subtitle {
    color: rgba(255, 255, 255, 0.52);
    font-size: 10.5px;
}

.shelf-files-area {
    border: 1.5px solid transparent;
    border-radius: 12px;
    padding: 2px;
    transition: border-color 140ms ease, background-color 140ms ease;
}

.shelf-scroller {
    background: transparent;
}

.shelf-chip {
    background-color: rgba(255, 255, 255, 0.11);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 10px;
    padding: 5px 8px;
    transition: background-color 120ms ease, border-color 120ms ease;
}

.shelf-chip:hover {
    background-color: rgba(255, 255, 255, 0.18);
    border-color: rgba(255, 255, 255, 0.24);
}

.shelf-chip-icon {
    color: #ffffff;
}

.shelf-chip-name {
    color: #ffffff;
    font-size: 11px;
    font-weight: 600;
}

.shelf-chip-remove {
    min-width: 16px;
    min-height: 16px;
    padding: 0;
    margin: 0;
    border-radius: 999px;
    border: none;
    background: transparent;
    color: rgba(255, 255, 255, 0.55);
    font-size: 10px;
}

.shelf-chip-remove:hover {
    background-color: rgba(255, 69, 58, 0.35);
    color: #ffffff;
}

.shelf-footer {
    margin-top: 4px;
    min-height: 18px;
}

.shelf-action-pill {
    background-color: rgba(59, 158, 255, 0.2);
    border: 1px solid rgba(59, 158, 255, 0.45);
    border-radius: 999px;
    padding: 2px 8px;
    color: #64b5ff;
    font-size: 10px;
    font-weight: 700;
}

.shelf-action-pill:hover {
    background-color: rgba(59, 158, 255, 0.32);
    color: #ffffff;
}

.shelf-clear-btn {
    min-height: 18px;
    padding: 1px 7px;
    border-radius: 999px;
    border: none;
    background-color: rgba(255, 255, 255, 0.08);
    color: rgba(255, 255, 255, 0.65);
    font-size: 10px;
    font-weight: 600;
}

.shelf-clear-btn:hover {
    background-color: rgba(255, 69, 58, 0.28);
    color: #ff6961;
}

.shelf-hint {
    color: rgba(255, 255, 255, 0.42);
    font-size: 10px;
}

.shelf-dot-btn {
    min-width: 0;
    min-height: 0;
    padding: 3px;
    margin: 0;
    border: none;
    background: transparent;
    box-shadow: none;
}

.shelf-dot {
    min-width: 5px;
    min-height: 5px;
    border-radius: 999px;
    background-color: rgba(255, 255, 255, 0.3);
}

.shelf-dot.active {
    background-color: #ffffff;
}
`;

function parseSocketArg(argv) {
    for (let i = 0; i < argv.length - 1; i++) {
        if (argv[i] === '--socket')
            return argv[i + 1];
    }
    return null;
}

function buildContentProviderForFiles(files) {
    const providers = [];

    if (typeof Gdk.FileList?.new_from_array === 'function') {
        try {
            const fileList = Gdk.FileList.new_from_array(files);
            const value = new GObject.Value();
            value.init(Gdk.FileList.$gtype);
            value.set_boxed(fileList);
            providers.push(Gdk.ContentProvider.new_for_value(value));
        } catch (_e) {
            // Fall through to text/uri-list provider
        }
    }

    const uriLines = `${files.map(f => f.get_uri()).join('\r\n')}\r\n`;
    const bytes = new GLib.Bytes(new TextEncoder().encode(uriLines));
    providers.push(Gdk.ContentProvider.new_for_bytes('text/uri-list', bytes));

    if (providers.length === 1)
        return providers[0];

    return Gdk.ContentProvider.new_union(providers);
}

class ShelfHelperApp {
    constructor(socketPath) {
        this._socketPath = socketPath;
        this._encoder = new TextEncoder();
        this._connection = null;
        this._inputStream = null;
        this._outputStream = null;
        this._cancellable = new Gio.Cancellable();

        this._items = [];
        this._lastScrollUs = 0;
        this._scrollAccum = 0;
        this._slideTimerId = null;

        this._app = new Gtk.Application({
            application_id: 'dev.linotch.ShelfHelper',
            flags: Gio.ApplicationFlags.NON_UNIQUE,
        });

        this._app.connect('activate', () => this._onActivate());
    }

    run() {
        return this._app.run([]);
    }

    _onActivate() {
        if (this._window)
            return;

        this._app.hold();
        this._loadCss();
        this._buildWindow();
        this._connectSocket();
    }

    _loadCss() {
        const provider = new Gtk.CssProvider();
        if (typeof provider.load_from_string === 'function')
            provider.load_from_string(CSS);
        else
            provider.load_from_data(CSS, -1);
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(),
            provider,
            Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        );
    }

    _buildWindow() {
        this._window = new Gtk.Window({
            application: this._app,
            title: 'linotch-shelf-helper',
            decorated: false,
            resizable: false,
            focusable: false,
            default_width: DEFAULT_WIDTH,
            default_height: DEFAULT_HEIGHT,
            visible: false,
        });
        this._window.add_css_class('linotch-shelf-window');
        this._window.set_hide_on_close(true);

        this._root = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            hexpand: true,
            vexpand: true,
        });
        this._root.add_css_class('shelf-root');
        this._root.set_overflow(Gtk.Overflow.HIDDEN);
        this._window.set_child(this._root);

        // Main stack switching between empty dropzone and populated file strip
        this._bodyStack = new Gtk.Stack({
            hexpand: true,
            vexpand: true,
            transition_type: Gtk.StackTransitionType.CROSSFADE,
            transition_duration: 120,
        });
        this._bodyStack.add_css_class('shelf-slide-content');
        this._root.append(this._bodyStack);

        // Empty dropzone page
        const emptyBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 10,
            halign: Gtk.Align.FILL,
            valign: Gtk.Align.FILL,
            hexpand: true,
            vexpand: true,
        });
        emptyBox.add_css_class('shelf-dropzone');

        const emptyCenter = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 10,
            halign: Gtk.Align.CENTER,
            valign: Gtk.Align.CENTER,
            hexpand: true,
            vexpand: true,
        });

        const dropIcon = new Gtk.Image({
            icon_name: 'document-send-symbolic',
            pixel_size: 18,
        });
        dropIcon.add_css_class('shelf-dropzone-icon');

        const textCol = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 1,
            valign: Gtk.Align.CENTER,
        });

        this._emptyTitle = new Gtk.Label({
            label: 'Drop files here',
            halign: Gtk.Align.START,
        });
        this._emptyTitle.add_css_class('shelf-dropzone-title');

        const emptySub = new Gtk.Label({
            label: 'Hold files while switching apps or workspaces',
            halign: Gtk.Align.START,
        });
        emptySub.add_css_class('shelf-dropzone-subtitle');

        textCol.append(this._emptyTitle);
        textCol.append(emptySub);
        emptyCenter.append(dropIcon);
        emptyCenter.append(textCol);
        emptyBox.append(emptyCenter);
        this._bodyStack.add_named(emptyBox, 'empty');

        // Populated files area
        const filesArea = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            hexpand: true,
            vexpand: true,
        });
        filesArea.add_css_class('shelf-files-area');

        this._scroller = new Gtk.ScrolledWindow({
            hscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
            vscrollbar_policy: Gtk.PolicyType.NEVER,
            hexpand: true,
            vexpand: true,
        });
        this._scroller.add_css_class('shelf-scroller');

        this._chipRow = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 6,
            valign: Gtk.Align.CENTER,
        });
        this._scroller.set_child(this._chipRow);
        filesArea.append(this._scroller);
        this._bodyStack.add_named(filesArea, 'files');

        // Footer: left actions, center page dots, right clear button
        const footer = new Gtk.CenterBox({
            hexpand: true,
        });
        footer.add_css_class('shelf-footer');

        this._footerLeft = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 6,
            valign: Gtk.Align.CENTER,
        });

        this._dragAllPill = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 4,
            valign: Gtk.Align.CENTER,
            visible: false,
        });
        this._dragAllPill.add_css_class('shelf-action-pill');
        this._dragAllLabel = new Gtk.Label({label: 'Drag All'});
        this._dragAllPill.append(this._dragAllLabel);
        this._attachDragSource(this._dragAllPill, () => this._items.map(i => i.file));

        this._hintLabel = new Gtk.Label({
            label: '',
            valign: Gtk.Align.CENTER,
            visible: false,
        });
        this._hintLabel.add_css_class('shelf-hint');

        this._footerLeft.append(this._dragAllPill);
        this._footerLeft.append(this._hintLabel);
        footer.set_start_widget(this._footerLeft);

        // Center page dots (matching all 7 notch views)
        const dotsBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 2,
            halign: Gtk.Align.CENTER,
            valign: Gtk.Align.CENTER,
        });

        for (let page = 0; page < 7; page++) {
            const dotBtn = this._createDotButton(page === 1, () =>
                this._send({type: 'page', page})
            );
            dotsBox.append(dotBtn);
        }
        footer.set_center_widget(dotsBox);

        this._clearBtn = new Gtk.Button({
            label: 'Clear',
            valign: Gtk.Align.CENTER,
            visible: false,
            focusable: false,
        });
        this._clearBtn.add_css_class('shelf-clear-btn');
        this._clearBtn.connect('clicked', () => this._clearItems());
        footer.set_end_widget(this._clearBtn);

        this._root.append(footer);

        this._attachWindowControllers();
        this._refreshView();
    }

    _createDotButton(active, onClick) {
        const btn = new Gtk.Button({
            focusable: false,
        });
        btn.add_css_class('shelf-dot-btn');
        const dot = new Gtk.Box({
            halign: Gtk.Align.CENTER,
            valign: Gtk.Align.CENTER,
        });
        dot.add_css_class('shelf-dot');
        if (active)
            dot.add_css_class('active');
        btn.set_child(dot);
        btn.connect('clicked', onClick);
        return btn;
    }

    _attachWindowControllers() {
        // Pointer hover tracking
        const motion = new Gtk.EventControllerMotion();
        motion.connect('enter', () => this._send({type: 'pointer', inside: true}));
        motion.connect('leave', () => this._send({type: 'pointer', inside: false}));
        this._root.add_controller(motion);

        // Horizontal scroll or mouse wheel switches between adjacent notch views (prev: Clock, next: Stats)
        const scroll = new Gtk.EventControllerScroll({
            flags: Gtk.EventControllerScrollFlags.BOTH_AXES,
            propagation_phase: Gtk.PropagationPhase.CAPTURE,
        });
        scroll.connect('scroll-end', () => {
            this._scrollAccum = 0;
        });
        scroll.connect('scroll', (ctrl, dx, dy) => {
            const isHorizontal = Math.abs(dx) > Math.abs(dy);
            const delta = isHorizontal ? dx : dy;
            if (delta === 0)
                return Gdk.EVENT_PROPAGATE;

            const now = GLib.get_monotonic_time();
            if (now - this._lastScrollUs < SCROLL_COOLDOWN_US)
                return Gdk.EVENT_STOP;

            // For horizontal scroll with files, let the inner chip scroller move first while it has room
            if (isHorizontal && this._items.length > 0) {
                const hadj = this._scroller.get_hadjustment();
                if (hadj) {
                    const canScrollLeft = hadj.get_value() > hadj.get_lower() + 0.5;
                    const canScrollRight =
                        hadj.get_value() + hadj.get_page_size() < hadj.get_upper() - 0.5;
                    if ((delta < 0 && canScrollLeft) || (delta > 0 && canScrollRight)) {
                        this._scrollAccum = 0;
                        return Gdk.EVENT_PROPAGATE;
                    }
                }
            }

            const isSurfaceUnit =
                typeof Gdk.ScrollUnit !== 'undefined' &&
                typeof ctrl.get_unit === 'function' &&
                ctrl.get_unit() === Gdk.ScrollUnit.SURFACE;
            const normDelta = isSurfaceUnit ? delta / 30 : delta;

            this._scrollAccum += normDelta;
            if (this._scrollAccum <= -0.6) {
                this._scrollAccum = 0;
                this._lastScrollUs = now;
                this._send({type: 'scroll', direction: 'prev'});
                return Gdk.EVENT_STOP;
            }
            if (this._scrollAccum >= 0.6) {
                this._scrollAccum = 0;
                this._lastScrollUs = now;
                this._send({type: 'scroll', direction: 'next'});
                return Gdk.EVENT_STOP;
            }
            return Gdk.EVENT_STOP;
        });
        this._root.add_controller(scroll);

        // DropTarget accepting files from Nautilus, browsers, VS Code, etc.
        const dropTarget = Gtk.DropTarget.new(
            Gdk.FileList.$gtype,
            Gdk.DragAction.COPY | Gdk.DragAction.MOVE
        );

        dropTarget.connect('enter', () => {
            this._root.add_css_class('drop-active');
            this._emptyTitle.set_label('Release to add to shelf');
            this._send({type: 'pointer', inside: true});
            return Gdk.DragAction.COPY;
        });

        dropTarget.connect('leave', () => {
            this._root.remove_css_class('drop-active');
            this._emptyTitle.set_label('Drop files here');
        });

        dropTarget.connect('drop', (_target, value) => {
            this._root.remove_css_class('drop-active');
            this._emptyTitle.set_label('Drop files here');

            const fileList =
                typeof value?.get_files === 'function' ? value : value?.get_boxed?.();
            const files = fileList?.get_files?.() ?? [];
            if (files.length === 0)
                return false;

            this._addFiles(files);
            return true;
        });

        this._root.add_controller(dropTarget);
    }

    _attachDragSource(widget, getFilesFn) {
        const dragSource = new Gtk.DragSource({
            actions: Gdk.DragAction.COPY | Gdk.DragAction.MOVE,
        });

        dragSource.connect('prepare', () => {
            const files = getFilesFn();
            if (!files || files.length === 0)
                return null;
            return buildContentProviderForFiles(files);
        });

        dragSource.connect('drag-begin', (source) => {
            this._send({type: 'dragging', active: true});
            try {
                const paintable = new Gtk.WidgetPaintable({widget});
                source.set_icon(paintable, 16, 16);
            } catch (_e) {
                // Default icon is fine
            }
        });

        dragSource.connect('drag-end', () => {
            this._send({type: 'dragging', active: false});
        });

        widget.add_controller(dragSource);
    }

    _addFiles(files) {
        let added = false;

        for (const file of files) {
            const uri = file.get_uri();
            if (!uri || this._items.some(item => item.uri === uri))
                continue;

            let name = file.get_basename() || uri;
            let gicon = null;
            try {
                const info = file.query_info(
                    'standard::display-name,standard::icon',
                    Gio.FileQueryInfoFlags.NONE,
                    null
                );
                name = info.get_display_name() || name;
                gicon = info.get_icon();
            } catch (_e) {
                // Use basename & fallback icon
            }

            this._items.push({file, uri, name, gicon});
            added = true;
        }

        if (added) {
            this._refreshView();
            this._send({type: 'items-changed', count: this._items.length});
        }
    }

    _removeItem(uri) {
        const next = this._items.filter(item => item.uri !== uri);
        if (next.length === this._items.length)
            return;

        this._items = next;
        this._refreshView();
        this._send({type: 'items-changed', count: this._items.length});
    }

    _clearItems() {
        if (this._items.length === 0)
            return;

        this._items = [];
        this._refreshView();
        this._send({type: 'items-changed', count: 0});
    }

    _refreshView() {
        let child = this._chipRow.get_first_child();
        while (child) {
            const next = child.get_next_sibling();
            this._chipRow.remove(child);
            child = next;
        }

        for (const item of this._items) {
            const chip = new Gtk.Box({
                orientation: Gtk.Orientation.HORIZONTAL,
                spacing: 6,
                valign: Gtk.Align.CENTER,
            });
            chip.add_css_class('shelf-chip');
            chip.set_tooltip_text(item.file.get_path() || item.uri);

            const icon = item.gicon
                ? Gtk.Image.new_from_gicon(item.gicon)
                : new Gtk.Image({icon_name: 'text-x-generic-symbolic'});
            icon.set_pixel_size(16);
            icon.add_css_class('shelf-chip-icon');

            const label = new Gtk.Label({
                label: item.name,
                ellipsize: Pango.EllipsizeMode.MIDDLE,
                max_width_chars: 14,
            });
            label.add_css_class('shelf-chip-name');

            const removeBtn = new Gtk.Button({
                label: '×',
                valign: Gtk.Align.CENTER,
                focusable: false,
            });
            removeBtn.add_css_class('shelf-chip-remove');
            removeBtn.connect('clicked', () => this._removeItem(item.uri));

            chip.append(icon);
            chip.append(label);
            chip.append(removeBtn);

            this._attachDragSource(chip, () => [item.file]);
            this._chipRow.append(chip);
        }

        const count = this._items.length;
        this._bodyStack.set_visible_child_name(count > 0 ? 'files' : 'empty');
        this._clearBtn.set_visible(count > 0);

        if (count > 1) {
            this._dragAllLabel.set_label(`Drag All (${count})`);
            this._dragAllPill.set_visible(true);
            this._hintLabel.set_visible(false);
        } else if (count === 1) {
            this._dragAllPill.set_visible(false);
            this._hintLabel.set_label('Drag chip to any app');
            this._hintLabel.set_visible(true);
        } else {
            this._dragAllPill.set_visible(false);
            this._hintLabel.set_visible(false);
        }
    }

    _connectSocket() {
        if (!this._socketPath) {
            this._app.quit();
            return;
        }

        const client = new Gio.SocketClient();
        const addr = Gio.UnixSocketAddress.new(this._socketPath);

        client.connect_async(addr, this._cancellable, (c, res) => {
            try {
                this._connection = c.connect_finish(res);
            } catch (_e) {
                this._app.quit();
                return;
            }

            this._inputStream = Gio.DataInputStream.new(this._connection.get_input_stream());
            this._outputStream = this._connection.get_output_stream();

            this._send({type: 'ready', count: this._items.length});
            this._readNextLine();
        });
    }

    _readNextLine() {
        if (!this._inputStream)
            return;

        this._inputStream.read_line_async(
            GLib.PRIORITY_DEFAULT,
            this._cancellable,
            (stream, res) => {
                let line;
                try {
                    [line] = stream.read_line_finish_utf8(res);
                } catch (_e) {
                    this._shutdown();
                    return;
                }

                if (line === null) {
                    this._shutdown();
                    return;
                }

                try {
                    const msg = JSON.parse(line);
                    this._handleCommand(msg);
                } catch (_e) {
                    // Ignore malformed message
                }

                this._readNextLine();
            }
        );
    }

    _clearSlideTimer() {
        if (this._slideTimerId) {
            GLib.Source.remove(this._slideTimerId);
            this._slideTimerId = null;
        }
    }

    _applyTheme(theme) {
        if (!this._root)
            return;

        this._root.remove_css_class('theme-frosted');
        this._root.remove_css_class('theme-liquid');
        if (theme === 'frosted')
            this._root.add_css_class('theme-frosted');
        else if (theme === 'liquid')
            this._root.add_css_class('theme-liquid');
    }

    _handleCommand(msg) {
        switch (msg.type) {
        case 'theme':
            this._applyTheme(msg.theme);
            break;
        case 'show': {
            if (msg.theme)
                this._applyTheme(msg.theme);
            const w = Math.max(100, Math.round(msg.width ?? DEFAULT_WIDTH));
            const h = Math.max(40, Math.round(msg.height ?? DEFAULT_HEIGHT));
            this._clearSlideTimer();
            this._window.set_default_size(w, h);
            this._window.set_size_request(w, h);
            this._scrollAccum = 0;

            this._bodyStack.remove_css_class('slide-from-right');
            this._bodyStack.remove_css_class('slide-from-left');

            const slideClass =
                msg.slideDir === 'from-right'
                    ? 'slide-from-right'
                    : msg.slideDir === 'from-left'
                        ? 'slide-from-left'
                        : null;

            if (slideClass) {
                this._bodyStack.add_css_class(slideClass);
                this._window.set_visible(true);
                this._slideTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20, () => {
                    this._slideTimerId = null;
                    this._bodyStack.remove_css_class(slideClass);
                    return GLib.SOURCE_REMOVE;
                });
            } else {
                this._window.set_visible(true);
            }
            break;
        }
        case 'hide':
            this._clearSlideTimer();
            this._bodyStack.remove_css_class('slide-from-right');
            this._bodyStack.remove_css_class('slide-from-left');
            this._root.remove_css_class('drop-active');
            this._emptyTitle.set_label('Drop files here');
            this._window.set_visible(false);
            break;
        case 'clear':
            this._clearItems();
            break;
        case 'quit':
            this._shutdown();
            break;
        }
    }

    _send(msg) {
        if (!this._outputStream)
            return;

        try {
            const bytes = new GLib.Bytes(this._encoder.encode(`${JSON.stringify(msg)}\n`));
            this._outputStream.write_bytes(bytes, null);
        } catch (_e) {
            this._shutdown();
        }
    }

    _shutdown() {
        this._clearSlideTimer();
        try {
            this._cancellable?.cancel();
            this._connection?.close(null);
        } catch (_e) {
            // Ignore
        }
        this._connection = null;
        this._inputStream = null;
        this._outputStream = null;
        this._window?.destroy();
        this._app.quit();
    }
}

const socketPath = parseSocketArg(System.programArgs);
const helper = new ShelfHelperApp(socketPath);
helper.run();
