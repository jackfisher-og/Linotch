import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_ROOT_IFACE = 'org.mpris.MediaPlayer2';
const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const DBUS_PROPS_IFACE = 'org.freedesktop.DBus.Properties';

const POSITION_TICK_MS = 500;
const POSITION_SYNC_INTERVAL_US = 4_000_000;

function unpackValue(variant) {
    if (!variant)
        return null;
    try {
        return variant.deepUnpack ? variant.deepUnpack() : variant.unpack();
    } catch (_e) {
        return null;
    }
}

function unwrapNested(val) {
    if (val && typeof val.deepUnpack === 'function')
        return val.deepUnpack();
    if (val && typeof val.unpack === 'function')
        return val.unpack();
    return val;
}

function resolveAppIcon(desktopEntry, identity, busName) {
    const appSystem = Shell.AppSystem.get_default();
    const candidates = [];

    if (desktopEntry) {
        const clean = desktopEntry.replace(/\.desktop$/i, '');
        candidates.push(`${clean}.desktop`, `${clean.toLowerCase()}.desktop`);
    }

    const suffix = busName.slice(MPRIS_PREFIX.length).split('.')[0];
    if (suffix) {
        const lower = suffix.toLowerCase();
        candidates.push(`${lower}.desktop`);
        if (lower === 'firefox')
            candidates.push('org.mozilla.firefox.desktop');
        else if (lower === 'chromium')
            candidates.push('org.chromium.Chromium.desktop', 'chromium-browser.desktop');
        else if (lower === 'chrome')
            candidates.push('google-chrome.desktop', 'com.google.Chrome.desktop');
        else if (lower === 'brave')
            candidates.push('brave-browser.desktop', 'com.brave.Browser.desktop');
        else if (lower === 'vlc')
            candidates.push('org.videolan.VLC.desktop');
        else if (lower === 'spotify')
            candidates.push('com.spotify.Client.desktop');
    }

    for (const id of candidates) {
        try {
            const app = appSystem.lookup_app(id);
            if (app) {
                const icon = app.get_icon();
                if (icon)
                    return {gicon: icon, iconName: null, appName: app.get_name()};
            }
        } catch (_e) {
            // Try next candidate
        }
    }

    if (desktopEntry) {
        try {
            const app = appSystem.lookup_heuristic_basename(`${desktopEntry}.desktop`);
            if (app) {
                const icon = app.get_icon();
                if (icon)
                    return {gicon: icon, iconName: null, appName: app.get_name()};
            }
        } catch (_e) {
            // Fall through
        }
    }

    // Search running apps by identity name
    if (identity) {
        const target = identity.toLowerCase();
        try {
            for (const app of appSystem.get_running()) {
                const name = (app.get_name?.() ?? '').toLowerCase();
                if (name && (name === target || name.includes(target) || target.includes(name))) {
                    const icon = app.get_icon();
                    if (icon)
                        return {gicon: icon, iconName: null, appName: app.get_name()};
                }
            }
        } catch (_e) {
            // Fall through
        }
    }

    const hint = `${desktopEntry ?? ''} ${identity ?? ''} ${suffix ?? ''}`.toLowerCase();
    if (hint.includes('firefox'))
        return {gicon: null, iconName: 'firefox', appName: identity || 'Firefox'};
    if (hint.includes('chrome') || hint.includes('chromium') || hint.includes('brave'))
        return {gicon: null, iconName: 'web-browser-symbolic', appName: identity || 'Browser'};
    if (hint.includes('spotify'))
        return {gicon: null, iconName: 'spotify', appName: identity || 'Spotify'};
    if (hint.includes('vlc'))
        return {gicon: null, iconName: 'vlc', appName: identity || 'VLC'};

    return {
        gicon: null,
        iconName: 'audio-x-generic-symbolic',
        appName: identity || suffix || 'Media Player',
    };
}

export class MediaMonitor {
    constructor(onChange) {
        this._onChange = onChange;
        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();
        this._players = new Map();
        this._activeBusName = null;
        this._manualSelection = false;

        this._positionActive = false;
        this._positionTickId = null;

        this._nameOwnerSubId = null;
        this._watchSessionBus();
    }

    getState() {
        const list = this._getOrderedPlayers();
        if (list.length === 0) {
            return {
                hasPlayers: false,
                playerCount: 0,
                activeIndex: -1,
                active: null,
            };
        }

        let activeIndex = list.findIndex(p => p.busName === this._activeBusName);
        if (activeIndex < 0) {
            activeIndex = 0;
            this._activeBusName = list[0].busName;
        }

        const p = list[activeIndex];
        const positionUs = this._computeCurrentPositionUs(p);

        return {
            hasPlayers: true,
            playerCount: list.length,
            activeIndex,
            active: {
                busName: p.busName,
                appName: p.appName,
                gicon: p.gicon,
                iconName: p.iconName,
                title: p.title,
                artist: p.artist,
                status: p.status,
                isPlaying: p.status === 'Playing',
                lengthUs: p.lengthUs,
                positionUs,
                progress:
                    p.lengthUs > 0
                        ? Math.max(0, Math.min(1, positionUs / p.lengthUs))
                        : 0,
                canGoPrevious: p.canGoPrevious,
                canGoNext: p.canGoNext,
                canSeek: p.canSeek && p.lengthUs > 0,
            },
        };
    }

    setPositionTracking(active) {
        if (this._positionActive === active)
            return;

        this._positionActive = active;
        if (active) {
            const activePlayer = this._getActivePlayer();
            if (activePlayer)
                this._fetchPosition(activePlayer);
            this._startPositionTicker();
        } else {
            this._stopPositionTicker();
        }
    }

    switchPlayer(step) {
        const list = this._getOrderedPlayers();
        if (list.length <= 1)
            return;

        let idx = list.findIndex(p => p.busName === this._activeBusName);
        if (idx < 0)
            idx = 0;

        const nextIdx = (idx + step + list.length) % list.length;
        this._activeBusName = list[nextIdx].busName;
        this._manualSelection = true;

        this._fetchPosition(list[nextIdx]);
        this._emit();
    }

    playPause() {
        this._callPlayerMethod('PlayPause');
    }

    play() {
        this._callPlayerMethod('Play');
    }

    pause() {
        this._callPlayerMethod('Pause');
    }

    previous() {
        this._callPlayerMethod('Previous');
    }

    next() {
        this._callPlayerMethod('Next');
    }

    seekToFraction(fraction) {
        const player = this._getActivePlayer();
        if (!player || !player.playerProxy || player.lengthUs <= 0 || !player.canSeek)
            return;

        const clamped = Math.max(0, Math.min(1, fraction));
        const targetUs = Math.round(clamped * player.lengthUs);

        // Optimistically update local position for snappy scrubbing
        player.positionUs = targetUs;
        player.positionUpdatedUs = GLib.get_monotonic_time();
        this._emit();

        if (player.trackId) {
            try {
                player.playerProxy.call(
                    'SetPosition',
                    new GLib.Variant('(ox)', [player.trackId, targetUs]),
                    Gio.DBusCallFlags.NONE,
                    -1,
                    this._cancellable,
                    null
                );
                return;
            } catch (_e) {
                // Fall back to relative Seek
            }
        }

        const currentUs = this._computeCurrentPositionUs(player);
        const offsetUs = targetUs - currentUs;
        try {
            player.playerProxy.call(
                'Seek',
                new GLib.Variant('(x)', [offsetUs]),
                Gio.DBusCallFlags.NONE,
                -1,
                this._cancellable,
                null
            );
        } catch (_e) {
            // Ignore seek failure
        }
    }

    destroy() {
        this._destroyed = true;
        this._positionActive = false;
        this._stopPositionTicker();

        if (this._nameOwnerSubId) {
            try {
                Gio.DBus.session.signal_unsubscribe(this._nameOwnerSubId);
            } catch (_e) {
                // Ignore
            }
            this._nameOwnerSubId = null;
        }

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        for (const player of this._players.values())
            this._disconnectPlayer(player);
        this._players.clear();
        this._onChange = null;
    }

    _watchSessionBus() {
        this._nameOwnerSubId = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus',
            'org.freedesktop.DBus',
            'NameOwnerChanged',
            '/org/freedesktop/DBus',
            null,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                if (this._destroyed)
                    return;

                const [name, oldOwner, newOwner] = params.deepUnpack();
                if (!name || !name.startsWith(MPRIS_PREFIX))
                    return;

                if (newOwner && !oldOwner)
                    this._addPlayer(name);
                else if (!newOwner && oldOwner)
                    this._removePlayer(name);
                else if (newOwner && oldOwner)
                    this._addPlayer(name);
            }
        );

        Gio.DBus.session.call(
            'org.freedesktop.DBus',
            '/org/freedesktop/DBus',
            'org.freedesktop.DBus',
            'ListNames',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed)
                    return;

                try {
                    const reply = conn.call_finish(res);
                    const [names] = reply.deepUnpack();
                    for (const name of names) {
                        if (name.startsWith(MPRIS_PREFIX))
                            this._addPlayer(name);
                    }
                } catch (_e) {
                    // Ignore
                }
            }
        );
    }

    _addPlayer(busName) {
        if (this._destroyed || this._players.has(busName))
            return;

        const player = {
            busName,
            rootProxy: null,
            playerProxy: null,
            rootPropId: null,
            playerPropId: null,
            seekedSubId: null,
            identity: '',
            desktopEntry: '',
            appName: busName.slice(MPRIS_PREFIX.length),
            gicon: null,
            iconName: 'audio-x-generic-symbolic',
            title: '',
            artist: '',
            trackId: null,
            status: 'Stopped',
            lengthUs: 0,
            positionUs: 0,
            positionUpdatedUs: GLib.get_monotonic_time(),
            rate: 1.0,
            canGoPrevious: true,
            canGoNext: true,
            canSeek: true,
            lastActiveUs: GLib.get_monotonic_time(),
        };

        this._players.set(busName, player);

        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION,
            Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null,
            busName,
            MPRIS_PATH,
            MPRIS_ROOT_IFACE,
            this._cancellable,
            (_src, res) => {
                if (this._destroyed || !this._players.has(busName))
                    return;

                try {
                    const proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    player.rootProxy = proxy;
                    this._readRootProps(player);
                    player.rootPropId = proxy.connect('g-properties-changed', () => {
                        if (!this._destroyed && this._players.has(busName)) {
                            this._readRootProps(player);
                            this._emit();
                        }
                    });
                    this._emit();
                } catch (_e) {
                    // Ignore
                }
            }
        );

        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION,
            Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null,
            busName,
            MPRIS_PATH,
            MPRIS_PLAYER_IFACE,
            this._cancellable,
            (_src, res) => {
                if (this._destroyed || !this._players.has(busName))
                    return;

                try {
                    const proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    player.playerProxy = proxy;
                    this._readPlayerProps(player);
                    this._fetchPosition(player);

                    player.playerPropId = proxy.connect('g-properties-changed', () => {
                        if (!this._destroyed && this._players.has(busName)) {
                            const prevStatus = player.status;
                            const prevTrack = player.title;
                            this._readPlayerProps(player);

                            if (player.status === 'Playing' && prevStatus !== 'Playing') {
                                player.lastActiveUs = GLib.get_monotonic_time();
                                const current = this._getActivePlayer();
                                if (!current || !this._manualSelection || current.status !== 'Playing') {
                                    this._activeBusName = player.busName;
                                    this._manualSelection = false;
                                }
                            }

                            if (player.title !== prevTrack || player.status !== prevStatus)
                                this._fetchPosition(player);

                            this._emit();
                        }
                    });

                    player.seekedSubId = Gio.DBus.session.signal_subscribe(
                        busName,
                        MPRIS_PLAYER_IFACE,
                        'Seeked',
                        MPRIS_PATH,
                        null,
                        Gio.DBusSignalFlags.NONE,
                        (_conn, _sender, _path, _iface, _signal, params) => {
                            if (this._destroyed || !this._players.has(busName))
                                return;
                            try {
                                const [posUs] = params.deepUnpack();
                                player.positionUs = Math.max(0, Number(posUs) || 0);
                                player.positionUpdatedUs = GLib.get_monotonic_time();
                                this._emit();
                            } catch (_e) {
                                // Ignore
                            }
                        }
                    );

                    if (!this._activeBusName || player.status === 'Playing') {
                        const current = this._getActivePlayer();
                        if (!current || current.status !== 'Playing')
                            this._activeBusName = player.busName;
                    }

                    this._emit();
                } catch (_e) {
                    this._removePlayer(busName);
                }
            }
        );
    }

    _removePlayer(busName) {
        const player = this._players.get(busName);
        if (!player)
            return;

        this._disconnectPlayer(player);
        this._players.delete(busName);

        if (this._activeBusName === busName) {
            this._activeBusName = null;
            this._manualSelection = false;
            const list = this._getOrderedPlayers();
            if (list.length > 0)
                this._activeBusName = list[0].busName;
        }

        this._emit();
    }

    _disconnectPlayer(player) {
        if (player.rootProxy && player.rootPropId) {
            try {
                player.rootProxy.disconnect(player.rootPropId);
            } catch (_e) {
                // Ignore
            }
            player.rootPropId = null;
        }
        if (player.playerProxy && player.playerPropId) {
            try {
                player.playerProxy.disconnect(player.playerPropId);
            } catch (_e) {
                // Ignore
            }
            player.playerPropId = null;
        }
        if (player.seekedSubId) {
            try {
                Gio.DBus.session.signal_unsubscribe(player.seekedSubId);
            } catch (_e) {
                // Ignore
            }
            player.seekedSubId = null;
        }
        player.rootProxy = null;
        player.playerProxy = null;
    }

    _readRootProps(player) {
        const proxy = player.rootProxy;
        if (!proxy)
            return;

        const identity = unpackValue(proxy.get_cached_property('Identity'));
        const desktopEntry = unpackValue(proxy.get_cached_property('DesktopEntry'));

        if (typeof identity === 'string' && identity.trim())
            player.identity = identity.trim();
        if (typeof desktopEntry === 'string' && desktopEntry.trim())
            player.desktopEntry = desktopEntry.trim();

        const resolved = resolveAppIcon(player.desktopEntry, player.identity, player.busName);
        player.gicon = resolved.gicon;
        player.iconName = resolved.iconName;
        player.appName = player.identity || resolved.appName;
    }

    _readPlayerProps(player) {
        const proxy = player.playerProxy;
        if (!proxy)
            return;

        const status = unpackValue(proxy.get_cached_property('PlaybackStatus'));
        if (typeof status === 'string')
            player.status = status;

        const rate = unpackValue(proxy.get_cached_property('Rate'));
        player.rate = typeof rate === 'number' && rate > 0 ? rate : 1.0;

        const canPrev = unpackValue(proxy.get_cached_property('CanGoPrevious'));
        player.canGoPrevious = canPrev !== false;

        const canNext = unpackValue(proxy.get_cached_property('CanGoNext'));
        player.canGoNext = canNext !== false;

        const canSeek = unpackValue(proxy.get_cached_property('CanSeek'));
        player.canSeek = canSeek !== false;

        const meta = unpackValue(proxy.get_cached_property('Metadata'));
        if (meta && typeof meta === 'object') {
            const rawTitle = unwrapNested(meta['xesam:title']);
            const rawArtist = unwrapNested(meta['xesam:artist']);
            const rawLength = unwrapNested(meta['mpris:length']);
            const rawTrackId = unwrapNested(meta['mpris:trackid']);

            player.title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
            if (Array.isArray(rawArtist))
                player.artist = rawArtist.filter(Boolean).join(', ').trim();
            else if (typeof rawArtist === 'string')
                player.artist = rawArtist.trim();
            else
                player.artist = '';

            player.lengthUs =
                typeof rawLength === 'number' && rawLength > 0 ? rawLength : 0;
            player.trackId = typeof rawTrackId === 'string' ? rawTrackId : null;
        }
    }

    _fetchPosition(player) {
        if (this._destroyed || !player?.busName)
            return;

        Gio.DBus.session.call(
            player.busName,
            MPRIS_PATH,
            DBUS_PROPS_IFACE,
            'Get',
            new GLib.Variant('(ss)', [MPRIS_PLAYER_IFACE, 'Position']),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, res) => {
                if (this._destroyed || !this._players.has(player.busName))
                    return;

                try {
                    const reply = conn.call_finish(res);
                    const [inner] = reply.deepUnpack();
                    const posVal = unwrapNested(inner);
                    if (typeof posVal === 'number' && posVal >= 0) {
                        player.positionUs = posVal;
                        player.positionUpdatedUs = GLib.get_monotonic_time();
                        this._emit();
                    }
                } catch (_e) {
                    // Some players don't expose Position
                }
            }
        );
    }

    _computeCurrentPositionUs(player) {
        let pos = player.positionUs ?? 0;
        if (player.status === 'Playing') {
            const elapsed = Math.max(0, GLib.get_monotonic_time() - player.positionUpdatedUs);
            pos += Math.round(elapsed * (player.rate || 1.0));
        }
        if (player.lengthUs > 0)
            pos = Math.min(player.lengthUs, pos);
        return Math.max(0, pos);
    }

    _getOrderedPlayers() {
        const all = [...this._players.values()].filter(
            p => p.playerProxy && (p.title || p.status === 'Playing' || p.status === 'Paused')
        );

        // Keep stable order: Playing first, then Paused, then Stopped, then by busName
        const rank = s => (s === 'Playing' ? 0 : s === 'Paused' ? 1 : 2);
        all.sort((a, b) => {
            const diff = rank(a.status) - rank(b.status);
            if (diff !== 0)
                return diff;
            return a.busName.localeCompare(b.busName);
        });

        return all;
    }

    _getActivePlayer() {
        const list = this._getOrderedPlayers();
        if (list.length === 0)
            return null;
        return list.find(p => p.busName === this._activeBusName) ?? list[0];
    }

    _callPlayerMethod(method) {
        const player = this._getActivePlayer();
        if (!player?.playerProxy)
            return;

        try {
            player.playerProxy.call(
                method,
                null,
                Gio.DBusCallFlags.NONE,
                -1,
                this._cancellable,
                null
            );
        } catch (_e) {
            // Ignore
        }
    }

    _startPositionTicker() {
        this._stopPositionTicker();
        this._positionTickId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            POSITION_TICK_MS,
            () => {
                if (this._destroyed || !this._positionActive) {
                    this._positionTickId = null;
                    return GLib.SOURCE_REMOVE;
                }

                const active = this._getActivePlayer();
                if (active && active.status === 'Playing') {
                    const now = GLib.get_monotonic_time();
                    if (now - active.positionUpdatedUs >= POSITION_SYNC_INTERVAL_US)
                        this._fetchPosition(active);
                    else
                        this._emit();
                }

                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _stopPositionTicker() {
        if (this._positionTickId) {
            GLib.Source.remove(this._positionTickId);
            this._positionTickId = null;
        }
    }

    _emit() {
        if (!this._destroyed && this._onChange)
            this._onChange(this.getState());
    }
}
