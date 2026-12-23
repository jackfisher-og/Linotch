import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

const MAX_ITEMS = 5;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const THUMB_MAX_PX = 160;
const CAPTURE_DEBOUNCE_MS = 45;

const IMAGE_MIMES = [
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/bmp',
    'image/gif',
];

const TEXT_MIMES = [
    'text/plain;charset=utf-8',
    'text/plain',
    'UTF8_STRING',
    'STRING',
    'TEXT',
];

const MIME_EXTENSIONS = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/bmp': 'bmp',
    'image/gif': 'gif',
};

export class ClipboardMonitor {
    constructor(onChange) {
        this._onChange = onChange;
        this._destroyed = false;
        this._items = [];
        this._seq = 0;
        this._instanceId = GLib.get_monotonic_time();
        this._debounceId = null;

        this._clipboard = St.Clipboard.get_default();
        this._selection = global.display.get_selection();
        this._ownerChangedId = this._selection.connect(
            'owner-changed',
            (_selection, selectionType) => {
                if (this._destroyed)
                    return;
                if (selectionType !== Meta.SelectionType.SELECTION_CLIPBOARD)
                    return;
                this._scheduleCapture();
            }
        );

        // Capture whatever is already on the clipboard at startup
        this._scheduleCapture();
    }

    get items() {
        return [...this._items];
    }

    selectItem(key) {
        if (this._destroyed)
            return;

        const idx = this._items.findIndex(item => item.key === key);
        if (idx < 0)
            return;

        const [item] = this._items.splice(idx, 1);
        this._items.unshift(item);

        try {
            if (item.type === 'text') {
                this._clipboard.set_text(St.ClipboardType.CLIPBOARD, item.text);
            } else if (item.type === 'image' && item.bytes && item.mimeType) {
                this._clipboard.set_content(
                    St.ClipboardType.CLIPBOARD,
                    item.mimeType,
                    item.bytes
                );
            }
        } catch (_e) {
            // Ignore clipboard write errors
        }

        this._emit();
    }

    destroy() {
        this._destroyed = true;
        this._clearDebounce();

        if (this._selection && this._ownerChangedId) {
            this._selection.disconnect(this._ownerChangedId);
            this._ownerChangedId = null;
        }
        this._selection = null;
        this._clipboard = null;

        for (const item of this._items)
            this._cleanupItem(item);
        this._items = [];
        this._onChange = null;
    }

    _clearDebounce() {
        if (this._debounceId) {
            GLib.Source.remove(this._debounceId);
            this._debounceId = null;
        }
    }

    _scheduleCapture() {
        this._clearDebounce();
        this._debounceId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            CAPTURE_DEBOUNCE_MS,
            () => {
                this._debounceId = null;
                if (!this._destroyed)
                    this._captureClipboard();
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _captureClipboard() {
        if (this._destroyed || !this._clipboard || !this._selection)
            return;

        let mimeTypes = [];
        try {
            mimeTypes =
                this._selection.get_mimetypes(Meta.SelectionType.SELECTION_CLIPBOARD) ?? [];
        } catch (_e) {
            mimeTypes = [];
        }

        const imageMime = IMAGE_MIMES.find(m => mimeTypes.includes(m));
        if (imageMime) {
            this._clipboard.get_content(
                St.ClipboardType.CLIPBOARD,
                imageMime,
                (_cb, bytes) => {
                    if (this._destroyed)
                        return;
                    if (bytes && bytes.get_size() > 0 && bytes.get_size() <= MAX_IMAGE_BYTES) {
                        this._recordImage(imageMime, bytes);
                        return;
                    }
                    // Fall back to text if image retrieval returned empty
                    if (TEXT_MIMES.some(m => mimeTypes.includes(m)))
                        this._readText();
                }
            );
            return;
        }

        if (mimeTypes.length === 0 || TEXT_MIMES.some(m => mimeTypes.includes(m)))
            this._readText();
    }

    _readText() {
        if (this._destroyed || !this._clipboard)
            return;

        this._clipboard.get_text(St.ClipboardType.CLIPBOARD, (_cb, text) => {
            if (this._destroyed || typeof text !== 'string')
                return;
            if (text.trim().length === 0)
                return;

            this._recordText(text);
        });
    }

    _recordText(text) {
        const key = `text:${text}`;
        const existingIdx = this._items.findIndex(item => item.key === key);

        if (existingIdx === 0)
            return;

        if (existingIdx > 0) {
            const [existing] = this._items.splice(existingIdx, 1);
            this._items.unshift(existing);
            this._emit();
            return;
        }

        const preview = text.replace(/\r\n/g, '\n').trim();
        this._pushNewItem({
            key,
            type: 'text',
            text,
            preview,
        });
    }

    _recordImage(mimeType, bytes) {
        let hash;
        try {
            hash = GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, bytes);
        } catch (_e) {
            return;
        }

        if (!hash)
            return;

        const key = `image:${hash}`;
        const existingIdx = this._items.findIndex(item => item.key === key);

        if (existingIdx === 0)
            return;

        if (existingIdx > 0) {
            const [existing] = this._items.splice(existingIdx, 1);
            this._items.unshift(existing);
            this._emit();
            return;
        }

        const thumbPath = this._saveThumbnail(mimeType, bytes);
        this._pushNewItem({
            key,
            type: 'image',
            mimeType,
            bytes,
            thumbPath,
        });
    }

    _pushNewItem(item) {
        this._items.unshift(item);

        if (this._items.length > MAX_ITEMS) {
            const evicted = this._items.splice(MAX_ITEMS);
            for (const old of evicted)
                this._cleanupItem(old);
        }

        this._emit();
    }

    _saveThumbnail(mimeType, bytes) {
        const runtimeDir = GLib.get_user_runtime_dir();
        this._seq += 1;

        // Try decoding and scaling to a lightweight PNG thumbnail first
        try {
            const stream = Gio.MemoryInputStream.new_from_bytes(bytes);
            const pixbuf = GdkPixbuf.Pixbuf.new_from_stream_at_scale(
                stream,
                THUMB_MAX_PX,
                THUMB_MAX_PX,
                true,
                null
            );
            stream.close(null);

            if (pixbuf) {
                const pngPath = GLib.build_filenamev([
                    runtimeDir,
                    `linotch-clip-${this._instanceId}-${this._seq}.png`,
                ]);
                pixbuf.savev(pngPath, 'png', [], []);
                return pngPath;
            }
        } catch (_e) {
            // Fall back to writing raw bytes
        }

        try {
            const ext = MIME_EXTENSIONS[mimeType] ?? 'img';
            const rawPath = GLib.build_filenamev([
                runtimeDir,
                `linotch-clip-${this._instanceId}-${this._seq}.${ext}`,
            ]);
            const file = Gio.File.new_for_path(rawPath);
            const out = file.replace(null, false, Gio.FileCreateFlags.PRIVATE, null);
            out.write_bytes(bytes, null);
            out.close(null);
            return rawPath;
        } catch (_e) {
            return null;
        }
    }

    _cleanupItem(item) {
        if (!item?.thumbPath)
            return;

        try {
            const file = Gio.File.new_for_path(item.thumbPath);
            if (file.query_exists(null))
                file.delete(null);
        } catch (_e) {
            // Ignore cleanup errors
        }
        item.thumbPath = null;
    }

    _emit() {
        if (!this._destroyed && this._onChange)
            this._onChange([...this._items]);
    }
}
