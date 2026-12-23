import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

const MAX_HISTORY = 25;

export class NotificationMonitor {
    constructor(onNotification, onHistoryChanged = null) {
        this._onNotification = onNotification;
        this._onHistoryChanged = onHistoryChanged;
        this._destroyed = false;

        this._origShowNotification = null;
        this._sourceAddedId = null;
        this._sourceSignalIds = new Map();
        this._notifSettings = null;

        this._history = [];
        this._seq = 0;

        this._seedExistingNotifications();
        this._installHook();
    }

    get history() {
        return [...this._history];
    }

    destroy() {
        this._destroyed = true;
        this._restoreTrayHook();
        this._disconnectFallbackSources();
        this._history = [];
        this._notifSettings = null;
        this._onNotification = null;
        this._onHistoryChanged = null;
    }

    removeHistoryItem(id) {
        const idx = this._history.findIndex(item => item.id === id);
        if (idx < 0)
            return;

        const [removed] = this._history.splice(idx, 1);
        try {
            const reason =
                MessageTray.NotificationDestroyedReason?.DISMISSED ?? 2;
            removed.notification?.destroy?.(reason);
        } catch (_e) {
            // Ignore
        }
        this._emitHistory();
    }

    activateHistoryItem(id) {
        const idx = this._history.findIndex(item => item.id === id);
        if (idx < 0)
            return;

        const [item] = this._history.splice(idx, 1);
        this.activateNotification(item.notification);
        this._emitHistory();
    }

    clearHistory() {
        if (this._history.length === 0)
            return;

        const items = this._history.splice(0);
        const reason =
            MessageTray.NotificationDestroyedReason?.DISMISSED ?? 2;
        for (const item of items) {
            try {
                item.notification?.destroy?.(reason);
            } catch (_e) {
                // Ignore
            }
        }
        this._emitHistory();
    }

    dismissNotification(notification) {
        if (!notification)
            return;

        try {
            if (notification.isTransient) {
                const reason =
                    MessageTray.NotificationDestroyedReason?.EXPIRED ?? 1;
                notification.destroy(reason);
            }
        } catch (_e) {
            // Notification may already be destroyed
        }
    }

    activateNotification(notification) {
        if (!notification)
            return;

        try {
            if (typeof notification.activate === 'function')
                notification.activate();
        } catch (_e) {
            // Ignore activation errors on expired notifications
        }

        this.dismissNotification(notification);
    }

    _installHook() {
        const tray = Main.messageTray;
        if (
            tray &&
            typeof tray._showNotification === 'function' &&
            Array.isArray(tray._notificationQueue)
        ) {
            this._origShowNotification = tray._showNotification;
            tray._showNotification = () => {
                if (this._destroyed)
                    return this._origShowNotification.call(tray);

                const notification = tray._notificationQueue.shift();
                if (!notification)
                    return;

                try {
                    notification.acknowledged = true;
                } catch (_e) {
                    // Ignore read-only property variations
                }

                try {
                    tray.emit('queue-changed');
                } catch (_e) {
                    // Ignore if signal name differs
                }

                const payload = this._extractPayload(notification);
                if (payload) {
                    this._recordHistory(payload);
                    this._onNotification?.(payload);
                }
            };
            return;
        }

        // Fallback for future GNOME Shell builds where _showNotification/_notificationQueue changed
        this._installFallbackSourceMonitor();
    }

    _seedExistingNotifications() {
        const tray = Main.messageTray;
        if (!tray || typeof tray.getSources !== 'function')
            return;

        try {
            const existing = [];
            for (const source of tray.getSources()) {
                const list = source?.notifications ?? [];
                for (const notification of list) {
                    const payload = this._extractPayload(notification);
                    if (payload)
                        existing.push(payload);
                }
            }
            // Add oldest-to-newest so newest ends up at index 0
            for (const payload of existing.slice(-MAX_HISTORY))
                this._recordHistory(payload, false);
        } catch (_e) {
            // Ignore tray inspection errors
        }
    }

    _recordHistory(payload, notify = true) {
        const existingIdx = this._history.findIndex(
            item => item.notification && item.notification === payload.notification
        );
        if (existingIdx >= 0)
            this._history.splice(existingIdx, 1);

        this._seq += 1;
        const entry = {
            id: this._seq,
            timestampSec: Math.floor(GLib.get_real_time() / 1_000_000),
            ...payload,
        };

        this._history.unshift(entry);
        if (this._history.length > MAX_HISTORY)
            this._history.splice(MAX_HISTORY);

        if (notify)
            this._emitHistory();
    }

    _emitHistory() {
        if (!this._destroyed && this._onHistoryChanged)
            this._onHistoryChanged([...this._history]);
    }

    _restoreTrayHook() {
        const tray = Main.messageTray;
        if (tray && this._origShowNotification) {
            tray._showNotification = this._origShowNotification;
            this._origShowNotification = null;
        }
    }

    _installFallbackSourceMonitor() {
        const tray = Main.messageTray;
        if (!tray)
            return;

        try {
            this._notifSettings = new Gio.Settings({
                schema_id: 'org.gnome.desktop.notifications',
            });
        } catch (_e) {
            this._notifSettings = null;
        }

        if (typeof tray.getSources === 'function') {
            for (const source of tray.getSources())
                this._trackSource(source);
        }

        try {
            this._sourceAddedId = tray.connect('source-added', (_t, source) => {
                if (!this._destroyed)
                    this._trackSource(source);
            });
        } catch (_e) {
            this._sourceAddedId = null;
        }
    }

    _trackSource(source) {
        if (!source || this._sourceSignalIds.has(source))
            return;

        const ids = [];
        for (const signalName of ['notification-added', 'notification-show']) {
            try {
                const id = source.connect(signalName, (_src, notification) => {
                    if (this._destroyed || !notification)
                        return;
                    if (!this._shouldShowBannerFallback(notification))
                        return;

                    const payload = this._extractPayload(notification);
                    if (payload) {
                        this._recordHistory(payload);
                        this._onNotification?.(payload);
                    }
                });
                ids.push(id);
                break;
            } catch (_e) {
                // Try next signal name
            }
        }

        try {
            const destroyId = source.connect('destroy', () => {
                this._untrackSource(source);
            });
            ids.push(destroyId);
        } catch (_e) {
            // Ignore
        }

        if (ids.length > 0)
            this._sourceSignalIds.set(source, ids);
    }

    _untrackSource(source) {
        const ids = this._sourceSignalIds.get(source);
        if (!ids)
            return;

        for (const id of ids) {
            try {
                source.disconnect(id);
            } catch (_e) {
                // Ignore
            }
        }
        this._sourceSignalIds.delete(source);
    }

    _disconnectFallbackSources() {
        const tray = Main.messageTray;
        if (tray && this._sourceAddedId) {
            try {
                tray.disconnect(this._sourceAddedId);
            } catch (_e) {
                // Ignore
            }
            this._sourceAddedId = null;
        }

        for (const source of [...this._sourceSignalIds.keys()])
            this._untrackSource(source);
    }

    _shouldShowBannerFallback(notification) {
        const isCritical =
            MessageTray.Urgency &&
            notification.urgency === MessageTray.Urgency.CRITICAL;
        if (isCritical)
            return true;

        if (this._notifSettings) {
            try {
                if (!this._notifSettings.get_boolean('show-banners'))
                    return false;
            } catch (_e) {
                // Ignore
            }
        }

        if (notification.source?.policy?.showBanners === false)
            return false;

        return true;
    }

    _extractPayload(notification) {
        const source = notification.source ?? null;

        const rawAppName = (
            source?.title ||
            source?.app?.get_name?.() ||
            ''
        ).trim();

        const rawTitle = (notification.title ?? '').trim();
        const rawBody = (
            notification.body ??
            notification.bannerBodyText ??
            ''
        ).replace(/\s+/g, ' ').trim();

        const usesMarkup = Boolean(notification.useMarkup || notification.bannerBodyMarkup);
        const cleanBody = usesMarkup
            ? rawBody.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
            : rawBody;

        const appName = rawAppName || rawTitle || 'Notification';
        let text = '';

        if (rawTitle && rawTitle.toLowerCase() !== appName.toLowerCase()) {
            text = cleanBody ? `${rawTitle} — ${cleanBody}` : rawTitle;
        } else {
            text = cleanBody || rawTitle;
        }

        let gicon = null;
        let iconName = null;

        if (notification.gicon) {
            gicon = notification.gicon;
        } else if (typeof source?.app?.get_icon === 'function') {
            gicon = source.app.get_icon();
        } else if (source?.icon) {
            gicon = source.icon;
        }

        if (!gicon) {
            iconName =
                source?.iconName ||
                notification.iconName ||
                'preferences-system-notifications-symbolic';
        }

        return {
            notification,
            appName,
            text,
            gicon,
            iconName,
        };
    }
}
