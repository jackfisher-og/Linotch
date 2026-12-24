import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

const COLORS = {
    WIFI_ON: '#3b9eff',
    BLUETOOTH_ON: '#0a84ff',
    AEROPLANE_ON: '#ff9f0a',
    POWER_SAVER: '#30d158',
    POWER_BALANCED: '#64d2ff',
    POWER_PERFORMANCE: '#ff453a',
    CAPS_LOCK_ON: '#ffd60a',
    NUM_LOCK_ON: '#5ac8fa',
    VOLUME_ON: '#30d158',
    VOLUME_MUTED: '#ff453a',
    MIC_UNMUTED: '#30d158',
    MIC_MUTED: '#ff453a',
    CAMERA_IN_USE: '#30d158',
    BRIGHTNESS: '#ffd60a',
    NIGHT_LIGHT_ON: '#ff9f0a',
    DND_ON: '#bf5af2',
    WORKSPACE: '#64d2ff',
    OFF: '#8e8e93',
};

const AIRPLANE_CASCADE_SUPPRESS_US = 600_000;
const CAMERA_POLL_INTERVAL_MS = 1500;

const IGNORED_CAMERA_PROCS = new Set([
    'pipewire',
    'wireplumber',
    'pipewire-media',
    'pipewire-pulse',
]);

const IGNORED_MIC_APP_IDS = new Set([
    'org.gnome.VolumeControl',
    'org.PulseAudio.pavucontrol',
]);

function isMicPipeWireNode(obj) {
    if (obj?.type !== 'PipeWire:Interface:Node')
        return false;

    if (obj.info?.state !== 'running')
        return false;

    const props = obj.info?.props;
    if (!props)
        return false;

    if (props['media.class'] !== 'Stream/Input/Audio')
        return false;

    if (props['stream.capture.sink'] === true || props['stream.capture.sink'] === 'true')
        return false;

    if (props['media.role'] === 'Event')
        return false;

    const appId = props['application.id'] ?? '';
    if (IGNORED_MIC_APP_IDS.has(appId))
        return false;

    const nodeName = props['node.name'] ?? '';
    if (nodeName === 'Peak detect')
        return false;

    const target = props['target.object'] ?? props['node.target'] ?? '';
    if (typeof target === 'string' && target.endsWith('.monitor'))
        return false;

    const paramProps = obj.info?.params?.Props;
    if (Array.isArray(paramProps) && paramProps.some(p => p?.mute === true))
        return false;

    return true;
}

function isCameraPipeWireNode(obj) {
    if (obj?.type !== 'PipeWire:Interface:Node')
        return false;

    const props = obj.info?.props;
    if (!props)
        return false;

    const mediaClass = props['media.class'] ?? '';
    if (!mediaClass.startsWith('Video/Source'))
        return false;

    const nodeName = props['node.name'] ?? '';
    const appName = props['application.name'] ?? '';
    if (appName === 'gnome-shell' || nodeName.startsWith('gnome-shell'))
        return false;

    return (
        props['media.role'] === 'Camera' ||
        props['device.api'] === 'v4l2' ||
        props['device.api'] === 'libcamera' ||
        Boolean(props['api.v4l2.path']) ||
        Boolean(props['api.libcamera.location']) ||
        nodeName.startsWith('v4l2_input.') ||
        nodeName.startsWith('libcamera_input.')
    );
}

function getIconNames(icon) {
    if (!icon)
        return [];
    if (typeof icon.get_names === 'function')
        return icon.get_names();
    if (typeof icon.to_string === 'function')
        return [icon.to_string()];
    return [];
}

export class StatusMonitor {
    constructor(onNotification, onPrivacyChanged = null) {
        this._onNotification = onNotification;
        this._onPrivacyChanged = onPrivacyChanged;
        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();
        this._textDecoder = new TextDecoder();

        this._proxies = [];
        this._settingsMonitors = [];
        this._wifiProxy = null;
        this._rfkillProxy = null;
        this._powerProfilesProxy = null;
        this._gsdBrightnessProxy = null;

        this._lastWifi = null;
        this._lastBluetooth = null;
        this._lastAirplaneMode = null;
        this._airplaneTransitionUntil = 0;

        this._lastPowerProfile = null;
        this._lastCapsLock = null;
        this._lastNumLock = null;

        this._mixerControl = null;
        this._defaultSinkChangedId = null;
        this._activeSink = null;
        this._sinkVolumeId = null;
        this._sinkMuteId = null;
        this._lastVolumePercent = null;
        this._lastMuted = null;

        this._defaultSourceChangedId = null;
        this._mixerStateChangedId = null;
        this._mixerStreamAddedId = null;
        this._mixerStreamRemovedId = null;
        this._trackedMicStreams = new Map();
        this._activeSource = null;
        this._sourceMuteId = null;
        this._lastMicMuted = null;

        this._cameraActive = false;
        this._pwMicActive = false;
        this._lastEmittedCamera = false;
        this._lastEmittedMic = false;

        this._brightnessManagerId = null;
        this._brightnessScale = null;
        this._brightnessScaleId = null;
        this._lastBrightnessPercent = null;

        this._keymap = null;
        this._keymapChangedId = null;

        this._workspaceChangedId = null;
        this._lastWorkspaceIndex = null;

        this._pwDumpPath = null;
        this._fuserPath = null;
        this._cameraPollTimeoutId = null;
        this._cameraCheckInFlight = false;
        this._cameraProc = null;
        this._lastCameraInUse = null;

        this._origOsdShow = null;
        this._origOsdShowOne = null;
        this._origOsdShowAll = null;

        this._installOsdOverride();
        this._setupWifi();
        this._setupRfkill();
        this._setupPowerProfiles();
        this._setupKeymap();
        this._setupAudio();
        this._setupBrightness();
        this._setupNightLight();
        this._setupDoNotDisturb();
        this._setupWorkspaces();
        this._setupCamera();
    }

    destroy() {
        this._destroyed = true;

        this._restoreOsdOverride();

        if (this._cameraPollTimeoutId) {
            GLib.Source.remove(this._cameraPollTimeoutId);
            this._cameraPollTimeoutId = null;
        }

        if (this._cameraProc) {
            try {
                this._cameraProc.force_exit();
            } catch (_e) {
                // Ignore if already exited
            }
            this._cameraProc = null;
        }

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        for (const entry of this._proxies) {
            if (entry.signalId)
                entry.proxy.disconnect(entry.signalId);
        }
        this._proxies = [];
        this._wifiProxy = null;
        this._rfkillProxy = null;
        this._powerProfilesProxy = null;
        this._gsdBrightnessProxy = null;

        for (const entry of this._settingsMonitors) {
            if (entry.signalId)
                entry.settings.disconnect(entry.signalId);
        }
        this._settingsMonitors = [];

        if (this._keymap && this._keymapChangedId) {
            this._keymap.disconnect(this._keymapChangedId);
            this._keymapChangedId = null;
        }
        this._keymap = null;

        this._disconnectActiveSink();
        this._disconnectActiveSource();
        this._disconnectTrackedMicStreams();
        if (this._mixerControl) {
            if (this._defaultSinkChangedId) {
                this._mixerControl.disconnect(this._defaultSinkChangedId);
                this._defaultSinkChangedId = null;
            }
            if (this._defaultSourceChangedId) {
                this._mixerControl.disconnect(this._defaultSourceChangedId);
                this._defaultSourceChangedId = null;
            }
            if (this._mixerStateChangedId) {
                this._mixerControl.disconnect(this._mixerStateChangedId);
                this._mixerStateChangedId = null;
            }
            if (this._mixerStreamAddedId) {
                this._mixerControl.disconnect(this._mixerStreamAddedId);
                this._mixerStreamAddedId = null;
            }
            if (this._mixerStreamRemovedId) {
                this._mixerControl.disconnect(this._mixerStreamRemovedId);
                this._mixerStreamRemovedId = null;
            }
        }
        this._mixerControl = null;

        this._disconnectBrightnessScale();
        if (Main.brightnessManager && this._brightnessManagerId) {
            Main.brightnessManager.disconnect(this._brightnessManagerId);
            this._brightnessManagerId = null;
        }

        if (this._workspaceChangedId && global.workspace_manager) {
            global.workspace_manager.disconnect(this._workspaceChangedId);
            this._workspaceChangedId = null;
        }

        this._onNotification = null;
        this._onPrivacyChanged = null;
    }

    get privacyState() {
        return {
            camera: Boolean(this._lastEmittedCamera),
            microphone: Boolean(this._lastEmittedMic),
        };
    }

    _updatePrivacyState() {
        if (this._destroyed)
            return;

        const camera = Boolean(this._cameraActive);
        const micMuted = Boolean(this._activeSource?.is_muted);
        let microphone = false;

        if (!micMuted) {
            if (this._trackedMicStreams.size > 0) {
                for (const stream of this._trackedMicStreams.keys()) {
                    if (!stream.is_muted) {
                        microphone = true;
                        break;
                    }
                }
            } else {
                microphone = Boolean(this._pwMicActive);
            }
        }

        if (camera === this._lastEmittedCamera && microphone === this._lastEmittedMic)
            return;

        this._lastEmittedCamera = camera;
        this._lastEmittedMic = microphone;

        if (this._onPrivacyChanged)
            this._onPrivacyChanged({camera, microphone});
    }

    _emit(notification) {
        if (this._destroyed || !this._onNotification)
            return;
        this._onNotification(notification);
    }

    _isInAirplaneCascade() {
        return GLib.get_monotonic_time() < this._airplaneTransitionUntil;
    }

    // Override default GNOME Shell OSD popups for volume, brightness, and mic mute
    _installOsdOverride() {
        const osd = Main.osdWindowManager;
        if (!osd)
            return;

        if (typeof osd.showAll === 'function') {
            this._origOsdShowAll = osd.showAll;
            osd.showAll = (icon, label, level, maxLevel) => {
                if (this._handleInterceptedOsd(icon, level, maxLevel))
                    return;
                this._origOsdShowAll.call(osd, icon, label, level, maxLevel);
            };
        }

        if (typeof osd.showOne === 'function') {
            this._origOsdShowOne = osd.showOne;
            osd.showOne = (monitorIndex, icon, label, level, maxLevel) => {
                if (this._handleInterceptedOsd(icon, level, maxLevel))
                    return;
                this._origOsdShowOne.call(osd, monitorIndex, icon, label, level, maxLevel);
            };
        }

        if (typeof osd.show === 'function') {
            this._origOsdShow = osd.show;
            osd.show = (...args) => {
                let icon = null;
                let level;
                let maxLevel;

                if (typeof args[0] === 'number') {
                    [, icon, , level, maxLevel] = args;
                } else if (args.length > 0) {
                    [icon, , level, maxLevel] = args;
                }

                if (icon && this._handleInterceptedOsd(icon, level, maxLevel))
                    return;

                this._origOsdShow.apply(osd, args);
            };
        }
    }

    _restoreOsdOverride() {
        const osd = Main.osdWindowManager;
        if (!osd)
            return;

        if (this._origOsdShowAll) {
            osd.showAll = this._origOsdShowAll;
            this._origOsdShowAll = null;
        }

        if (this._origOsdShowOne) {
            osd.showOne = this._origOsdShowOne;
            this._origOsdShowOne = null;
        }

        if (this._origOsdShow) {
            osd.show = this._origOsdShow;
            this._origOsdShow = null;
        }
    }

    _handleInterceptedOsd(icon, level, _maxLevel) {
        const names = getIconNames(icon);
        if (names.length === 0)
            return false;

        const volumeIcon = names.find(name => name.startsWith('audio-volume-'));
        if (volumeIcon) {
            const isMutedIcon = volumeIcon.includes('muted');
            if (typeof level === 'number') {
                const percent = Math.max(0, Math.round(level * 100));
                this._emitVolume(percent, isMutedIcon);
            } else if (this._lastVolumePercent !== null && this._lastMuted !== null) {
                this._emitVolume(this._lastVolumePercent, this._lastMuted);
            } else {
                this._emitVolume(0, isMutedIcon);
            }
            return true;
        }

        const brightnessIcon = names.find(name => name.startsWith('display-brightness'));
        if (brightnessIcon) {
            if (typeof level === 'number')
                this._emitBrightness(Math.round(level * 100));
            else if (this._lastBrightnessPercent !== null)
                this._emitBrightness(this._lastBrightnessPercent);
            return true;
        }

        const micIcon = names.find(
            name =>
                name.startsWith('microphone-sensitivity-') ||
                name.startsWith('audio-input-microphone')
        );
        if (micIcon) {
            const muted = micIcon.includes('muted');
            this._emitMicMuted(muted);
            return true;
        }

        return false;
    }

    _createDBusProxy(busType, name, objectPath, interfaceName, onReady, onPropsChanged) {
        Gio.DBusProxy.new_for_bus(
            busType,
            Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null,
            name,
            objectPath,
            interfaceName,
            this._cancellable,
            (_source, res) => {
                if (this._destroyed)
                    return;

                let proxy;
                try {
                    proxy = Gio.DBusProxy.new_for_bus_finish(res);
                } catch (_e) {
                    return;
                }

                const signalId = proxy.connect('g-properties-changed', (_p, changed) => {
                    if (!this._destroyed)
                        onPropsChanged(proxy, changed);
                });

                this._proxies.push({proxy, signalId});
                onReady(proxy);
            }
        );
    }

    // 1. WiFi (NetworkManager)
    _setupWifi() {
        this._createDBusProxy(
            Gio.BusType.SYSTEM,
            'org.freedesktop.NetworkManager',
            '/org/freedesktop/NetworkManager',
            'org.freedesktop.NetworkManager',
            proxy => {
                this._wifiProxy = proxy;
                const prop = proxy.get_cached_property('WirelessEnabled');
                if (prop)
                    this._lastWifi = prop.unpack();
            },
            (_proxy, changed) => {
                const variant = changed.lookup_value('WirelessEnabled', null);
                if (!variant)
                    return;

                const enabled = variant.unpack();
                if (enabled === this._lastWifi)
                    return;

                const hadInitial = this._lastWifi !== null;
                this._lastWifi = enabled;

                if (!hadInitial || this._isInAirplaneCascade())
                    return;

                this._emit({
                    iconName: enabled
                        ? 'network-wireless-symbolic'
                        : 'network-wireless-disabled-symbolic',
                    label: 'Wi-Fi',
                    value: enabled ? 'On' : 'Off',
                    color: enabled ? COLORS.WIFI_ON : COLORS.OFF,
                });
            }
        );
    }

    // 2 & 3. Bluetooth & Aeroplane Mode (gnome-settings-daemon Rfkill)
    _setupRfkill() {
        this._createDBusProxy(
            Gio.BusType.SESSION,
            'org.gnome.SettingsDaemon.Rfkill',
            '/org/gnome/SettingsDaemon/Rfkill',
            'org.gnome.SettingsDaemon.Rfkill',
            proxy => {
                this._rfkillProxy = proxy;
                const airplaneProp = proxy.get_cached_property('AirplaneMode');
                if (airplaneProp)
                    this._lastAirplaneMode = airplaneProp.unpack();

                const btAirplaneProp = proxy.get_cached_property('BluetoothAirplaneMode');
                if (btAirplaneProp)
                    this._lastBluetooth = !btAirplaneProp.unpack();
            },
            (_proxy, changed) => {
                let airplaneChanged = false;

                const airplaneVariant = changed.lookup_value('AirplaneMode', null);
                if (airplaneVariant) {
                    const enabled = airplaneVariant.unpack();
                    if (enabled !== this._lastAirplaneMode) {
                        const hadInitial = this._lastAirplaneMode !== null;
                        this._lastAirplaneMode = enabled;
                        airplaneChanged = true;

                        if (hadInitial) {
                            this._airplaneTransitionUntil =
                                GLib.get_monotonic_time() + AIRPLANE_CASCADE_SUPPRESS_US;
                            this._emit({
                                iconName: 'airplane-mode-symbolic',
                                label: 'Aeroplane',
                                value: enabled ? 'On' : 'Off',
                                color: enabled ? COLORS.AEROPLANE_ON : COLORS.OFF,
                            });
                        }
                    }
                }

                const btVariant = changed.lookup_value('BluetoothAirplaneMode', null);
                if (btVariant) {
                    const enabled = !btVariant.unpack();
                    if (enabled !== this._lastBluetooth) {
                        const hadInitial = this._lastBluetooth !== null;
                        this._lastBluetooth = enabled;

                        if (hadInitial && !airplaneChanged && !this._isInAirplaneCascade()) {
                            this._emit({
                                iconName: enabled
                                    ? 'bluetooth-active-symbolic'
                                    : 'bluetooth-disabled-symbolic',
                                label: 'Bluetooth',
                                value: enabled ? 'On' : 'Off',
                                color: enabled ? COLORS.BLUETOOTH_ON : COLORS.OFF,
                            });
                        }
                    }
                }
            }
        );
    }

    // 4. Power Mode (power-profiles-daemon)
    _setupPowerProfiles() {
        const handleReady = (proxy, isFallback) => {
            if (!proxy.g_name_owner) {
                if (!isFallback)
                    this._setupPowerProfilesLegacy();
                return;
            }
            this._powerProfilesProxy = proxy;
            const prop = proxy.get_cached_property('ActiveProfile');
            if (prop)
                this._lastPowerProfile = prop.unpack();
        };

        const handleChanged = (_proxy, changed) => {
            const variant = changed.lookup_value('ActiveProfile', null);
            if (!variant)
                return;

            const profile = variant.unpack();
            if (profile === this._lastPowerProfile)
                return;

            const hadInitial = this._lastPowerProfile !== null;
            this._lastPowerProfile = profile;

            if (!hadInitial)
                return;

            this._emitPowerProfile(profile);
        };

        this._createDBusProxy(
            Gio.BusType.SYSTEM,
            'org.freedesktop.UPower.PowerProfiles',
            '/org/freedesktop/UPower/PowerProfiles',
            'org.freedesktop.UPower.PowerProfiles',
            proxy => handleReady(proxy, false),
            handleChanged
        );
    }

    _setupPowerProfilesLegacy() {
        this._createDBusProxy(
            Gio.BusType.SYSTEM,
            'net.hadess.PowerProfiles',
            '/net/hadess/PowerProfiles',
            'net.hadess.PowerProfiles',
            proxy => {
                this._powerProfilesProxy = proxy;
                const prop = proxy.get_cached_property('ActiveProfile');
                if (prop)
                    this._lastPowerProfile = prop.unpack();
            },
            (_proxy, changed) => {
                const variant = changed.lookup_value('ActiveProfile', null);
                if (!variant)
                    return;

                const profile = variant.unpack();
                if (profile === this._lastPowerProfile)
                    return;

                const hadInitial = this._lastPowerProfile !== null;
                this._lastPowerProfile = profile;

                if (hadInitial)
                    this._emitPowerProfile(profile);
            }
        );
    }

    _emitPowerProfile(profile) {
        const profiles = {
            'power-saver': {
                iconName: 'power-profile-power-saver-symbolic',
                value: 'Saver',
                color: COLORS.POWER_SAVER,
            },
            'balanced': {
                iconName: 'power-profile-balanced-symbolic',
                value: 'Balanced',
                color: COLORS.POWER_BALANCED,
            },
            'performance': {
                iconName: 'power-profile-performance-symbolic',
                value: 'Performance',
                color: COLORS.POWER_PERFORMANCE,
            },
        };

        const info = profiles[profile] ?? {
            iconName: 'power-profile-balanced-symbolic',
            value: profile,
            color: COLORS.POWER_BALANCED,
        };

        this._emit({
            iconName: info.iconName,
            label: 'Power',
            value: info.value,
            color: info.color,
        });
    }

    // 5 & 6. Caps Lock & Num Lock (Clutter Keymap)
    _setupKeymap() {
        try {
            const seat = Clutter.get_default_backend().get_default_seat();
            this._keymap = seat.get_keymap();
        } catch (_e) {
            return;
        }

        if (!this._keymap)
            return;

        this._lastCapsLock = this._keymap.get_caps_lock_state();
        this._lastNumLock = this._keymap.get_num_lock_state();

        this._keymapChangedId = this._keymap.connect('state-changed', map => {
            const caps = map.get_caps_lock_state();
            if (caps !== this._lastCapsLock) {
                this._lastCapsLock = caps;
                this._emit({
                    customIcon: 'caps-lock-symbolic.svg',
                    label: 'Caps Lock',
                    value: caps ? 'On' : 'Off',
                    color: caps ? COLORS.CAPS_LOCK_ON : COLORS.OFF,
                });
            }

            const num = map.get_num_lock_state();
            if (num !== this._lastNumLock) {
                this._lastNumLock = num;
                this._emit({
                    customIcon: 'num-lock-symbolic.svg',
                    label: 'Num Lock',
                    value: num ? 'On' : 'Off',
                    color: num ? COLORS.NUM_LOCK_ON : COLORS.OFF,
                });
            }
        });
    }

    // 7 & 12. Audio Output Volume/Mute & Microphone Mute/Unmute (GNOME Shell Volume Mixer)
    _setupAudio() {
        try {
            this._mixerControl = Volume.getMixerControl();
        } catch (_e) {
            return;
        }

        if (!this._mixerControl)
            return;

        this._defaultSinkChangedId = this._mixerControl.connect(
            'default-sink-changed',
            () => this._attachSink(this._mixerControl.get_default_sink())
        );
        this._attachSink(this._mixerControl.get_default_sink());

        this._defaultSourceChangedId = this._mixerControl.connect(
            'default-source-changed',
            () => this._attachSource(this._mixerControl.get_default_source())
        );
        this._attachSource(this._mixerControl.get_default_source());

        this._mixerStateChangedId = this._mixerControl.connect('state-changed', () => {
            this._attachSource(this._mixerControl.get_default_source());
            this._refreshMixerMicStreams();
        });
        this._mixerStreamAddedId = this._mixerControl.connect(
            'stream-added',
            () => this._refreshMixerMicStreams()
        );
        this._mixerStreamRemovedId = this._mixerControl.connect(
            'stream-removed',
            () => this._onMixerStreamRemoved()
        );
        this._refreshMixerMicStreams();
    }

    _disconnectActiveSink() {
        if (this._activeSink) {
            if (this._sinkVolumeId) {
                this._activeSink.disconnect(this._sinkVolumeId);
                this._sinkVolumeId = null;
            }
            if (this._sinkMuteId) {
                this._activeSink.disconnect(this._sinkMuteId);
                this._sinkMuteId = null;
            }
            this._activeSink = null;
        }
    }

    _attachSink(sink) {
        if (sink === this._activeSink)
            return;

        this._disconnectActiveSink();
        this._activeSink = sink;

        if (!sink) {
            this._lastVolumePercent = null;
            this._lastMuted = null;
            return;
        }

        const maxVol = this._mixerControl.get_vol_max_norm();
        this._lastVolumePercent = maxVol > 0 ? Math.round((sink.volume / maxVol) * 100) : 0;
        this._lastMuted = sink.is_muted;

        this._sinkVolumeId = sink.connect('notify::volume', () => this._onSinkChanged());
        this._sinkMuteId = sink.connect('notify::is-muted', () => this._onSinkChanged());
    }

    _onSinkChanged() {
        if (!this._activeSink || !this._mixerControl)
            return;

        const maxVol = this._mixerControl.get_vol_max_norm();
        const percent = maxVol > 0 ? Math.round((this._activeSink.volume / maxVol) * 100) : 0;
        const muted = this._activeSink.is_muted;

        if (percent === this._lastVolumePercent && muted === this._lastMuted)
            return;

        this._lastVolumePercent = percent;
        this._lastMuted = muted;

        this._emitVolume(percent, muted);
    }

    _emitVolume(percent, muted) {
        let iconName;
        if (muted || percent <= 0)
            iconName = 'audio-volume-muted-symbolic';
        else if (percent < 34)
            iconName = 'audio-volume-low-symbolic';
        else if (percent < 67)
            iconName = 'audio-volume-medium-symbolic';
        else
            iconName = 'audio-volume-high-symbolic';

        const isMutedEffectively = muted || percent <= 0;

        this._emit({
            iconName,
            level: muted ? 0 : Math.min(1, Math.max(0, percent / 100)),
            value: muted ? 'Muted' : `${percent}%`,
            color: isMutedEffectively ? COLORS.VOLUME_MUTED : COLORS.VOLUME_ON,
        });
    }

    _disconnectActiveSource() {
        if (this._activeSource) {
            if (this._sourceMuteId) {
                this._activeSource.disconnect(this._sourceMuteId);
                this._sourceMuteId = null;
            }
            this._activeSource = null;
        }
    }

    _attachSource(source) {
        if (source === this._activeSource)
            return;

        this._disconnectActiveSource();
        this._activeSource = source;

        if (!source) {
            this._lastMicMuted = null;
            this._updatePrivacyState();
            return;
        }

        this._lastMicMuted = source.is_muted;
        this._sourceMuteId = source.connect('notify::is-muted', () => this._onSourceMuteChanged());
        this._updatePrivacyState();
    }

    _onSourceMuteChanged() {
        if (!this._activeSource)
            return;

        const muted = this._activeSource.is_muted;
        this._updatePrivacyState();
        if (muted === this._lastMicMuted)
            return;

        this._lastMicMuted = muted;
        this._emitMicMuted(muted);
    }

    _disconnectTrackedMicStreams() {
        if (!this._trackedMicStreams)
            return;
        for (const [stream, sigId] of this._trackedMicStreams.entries()) {
            if (sigId) {
                try {
                    stream.disconnect(sigId);
                } catch (_e) {
                    // Stream may already be disposed
                }
            }
        }
        this._trackedMicStreams.clear();
    }

    _isIgnoredMicStream(stream) {
        if (!stream || stream.is_event_stream)
            return true;

        const appId = stream.get_application_id?.() ?? '';
        if (IGNORED_MIC_APP_IDS.has(appId))
            return true;

        const name = stream.get_name?.() ?? '';
        if (name === 'Peak detect')
            return true;

        return false;
    }

    _refreshMixerMicStreams() {
        if (this._destroyed)
            return;

        this._disconnectTrackedMicStreams();

        let outputs = [];
        try {
            if (typeof this._mixerControl?.get_source_outputs === 'function')
                outputs = this._mixerControl.get_source_outputs() ?? [];
        } catch (_e) {
            outputs = [];
        }

        for (const stream of outputs) {
            if (this._isIgnoredMicStream(stream))
                continue;

            let sigId = 0;
            try {
                sigId = stream.connect('notify::is-muted', () => this._updatePrivacyState());
            } catch (_e) {
                sigId = 0;
            }
            this._trackedMicStreams.set(stream, sigId);
        }

        this._updatePrivacyState();
    }

    _onMixerStreamRemoved() {
        this._pwMicActive = false;
        this._refreshMixerMicStreams();
        if (this._pwDumpPath && !this._cameraCheckInFlight)
            this._pollCameraState();
    }

    _emitMicMuted(muted) {
        this._emit({
            iconName: muted
                ? 'microphone-sensitivity-muted-symbolic'
                : 'microphone-sensitivity-high-symbolic',
            label: 'Microphone',
            value: muted ? 'Muted' : 'Unmuted',
            color: muted ? COLORS.MIC_MUTED : COLORS.MIC_UNMUTED,
        });
    }

    // 8. Screen Brightness (GNOME 49+ BrightnessManager, GNOME 45–48 gsd-power fallback)
    _setupBrightness() {
        if (Main.brightnessManager) {
            this._brightnessManagerId = Main.brightnessManager.connect('changed', () => {
                this._attachBrightnessScale(Main.brightnessManager.globalScale);
            });
            this._attachBrightnessScale(Main.brightnessManager.globalScale);
            return;
        }

        // Fallback for GNOME Shell 45–48
        this._createDBusProxy(
            Gio.BusType.SESSION,
            'org.gnome.SettingsDaemon.Power',
            '/org/gnome/SettingsDaemon/Power',
            'org.gnome.SettingsDaemon.Power.Screen',
            proxy => {
                this._gsdBrightnessProxy = proxy;
                const prop = proxy.get_cached_property('Brightness');
                if (prop) {
                    const val = prop.unpack();
                    if (val >= 0)
                        this._lastBrightnessPercent = val;
                }
            },
            (_proxy, changed) => {
                const variant = changed.lookup_value('Brightness', null);
                if (!variant)
                    return;

                const percent = variant.unpack();
                if (percent < 0 || percent === this._lastBrightnessPercent)
                    return;

                const hadInitial = this._lastBrightnessPercent !== null;
                this._lastBrightnessPercent = percent;

                if (hadInitial)
                    this._emitBrightness(percent);
            }
        );
    }

    _disconnectBrightnessScale() {
        if (this._brightnessScale && this._brightnessScaleId) {
            this._brightnessScale.disconnect(this._brightnessScaleId);
            this._brightnessScaleId = null;
        }
        this._brightnessScale = null;
    }

    _attachBrightnessScale(scale) {
        if (scale === this._brightnessScale)
            return;

        this._disconnectBrightnessScale();
        this._brightnessScale = scale;

        if (!scale) {
            this._lastBrightnessPercent = null;
            return;
        }

        this._lastBrightnessPercent = Math.round(scale.value * 100);
        this._brightnessScaleId = scale.connect('notify::value', s => {
            const percent = Math.round(s.value * 100);
            if (percent === this._lastBrightnessPercent)
                return;

            this._lastBrightnessPercent = percent;
            this._emitBrightness(percent);
        });
    }

    _emitBrightness(percent) {
        const clamped = Math.min(100, Math.max(0, percent));
        this._emit({
            iconName: 'display-brightness-symbolic',
            level: clamped / 100,
            value: `${clamped}%`,
            color: COLORS.BRIGHTNESS,
        });
    }

    _watchBooleanGSetting(schemaId, key, onChange) {
        const schemaSource = Gio.SettingsSchemaSource.get_default();
        if (!schemaSource?.lookup(schemaId, true))
            return;

        const settings = new Gio.Settings({schema_id: schemaId});
        let lastValue = settings.get_boolean(key);
        const signalId = settings.connect(`changed::${key}`, () => {
            const value = settings.get_boolean(key);
            if (value === lastValue)
                return;
            lastValue = value;
            onChange(value);
        });
        this._settingsMonitors.push({settings, signalId});
    }

    // 9. Night Light (GSettings)
    _setupNightLight() {
        this._watchBooleanGSetting(
            'org.gnome.settings-daemon.plugins.color',
            'night-light-enabled',
            enabled => {
                this._emit({
                    iconName: 'night-light-symbolic',
                    label: 'Night Light',
                    value: enabled ? 'On' : 'Off',
                    color: enabled ? COLORS.NIGHT_LIGHT_ON : COLORS.OFF,
                });
            }
        );
    }

    // 10. Do Not Disturb (GSettings)
    _setupDoNotDisturb() {
        this._watchBooleanGSetting(
            'org.gnome.desktop.notifications',
            'show-banners',
            showBanners => {
                const dndEnabled = !showBanners;
                this._emit({
                    iconName: dndEnabled
                        ? 'notifications-disabled-symbolic'
                        : 'preferences-system-notifications-symbolic',
                    label: 'Do Not Disturb',
                    value: dndEnabled ? 'On' : 'Off',
                    color: dndEnabled ? COLORS.DND_ON : COLORS.OFF,
                });
            }
        );
    }

    // 11. Workspace Switching (Mutter WorkspaceManager)
    _setupWorkspaces() {
        const wm = global.workspace_manager;
        if (!wm)
            return;

        this._lastWorkspaceIndex = wm.get_active_workspace_index();

        this._workspaceChangedId = wm.connect('active-workspace-changed', () => {
            const index = wm.get_active_workspace_index();
            if (index === this._lastWorkspaceIndex)
                return;

            this._lastWorkspaceIndex = index;
            const total = wm.n_workspaces;

            this._emit({
                iconName: 'view-grid-symbolic',
                label: 'Workspace',
                value: `${index + 1} / ${total}`,
                color: COLORS.WORKSPACE,
            });
        });
    }

    // 13. Camera In Use / Not In Use (PipeWire pw-dump + V4L2 fuser fallback)
    _setupCamera() {
        this._pwDumpPath = GLib.find_program_in_path('pw-dump');
        this._fuserPath = GLib.find_program_in_path('fuser');

        if (!this._pwDumpPath && !this._fuserPath)
            return;

        this._pollCameraState();
        this._cameraPollTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_LOW,
            CAMERA_POLL_INTERVAL_MS,
            () => {
                if (this._destroyed)
                    return GLib.SOURCE_REMOVE;
                this._pollCameraState();
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _pollCameraState() {
        if (this._destroyed || this._cameraCheckInFlight)
            return;

        this._cameraCheckInFlight = true;

        if (this._pwDumpPath) {
            this._inspectPipeWire(({cameraActive, micActive}) => {
                if (this._destroyed) {
                    this._cameraCheckInFlight = false;
                    return;
                }

                this._pwMicActive = micActive;

                if (cameraActive) {
                    this._cameraCheckInFlight = false;
                    this._applyCameraState(true);
                    return;
                }

                this._checkCameraV4L2(v4l2Active => {
                    this._cameraCheckInFlight = false;
                    if (!this._destroyed)
                        this._applyCameraState(v4l2Active);
                });
            });
        } else {
            this._checkCameraV4L2(v4l2Active => {
                this._cameraCheckInFlight = false;
                if (!this._destroyed)
                    this._applyCameraState(v4l2Active);
            });
        }
    }

    _inspectPipeWire(callback) {
        let proc;
        try {
            proc = Gio.Subprocess.new(
                [this._pwDumpPath],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
        } catch (_e) {
            callback({cameraActive: false, micActive: false});
            return;
        }

        this._cameraProc = proc;
        proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
            if (this._cameraProc === p)
                this._cameraProc = null;

            if (this._destroyed) {
                callback({cameraActive: false, micActive: false});
                return;
            }

            try {
                const [, stdout] = p.communicate_utf8_finish(res);
                if (!stdout) {
                    callback({cameraActive: false, micActive: false});
                    return;
                }

                const objects = JSON.parse(stdout);
                const isArr = Array.isArray(objects);
                const cameraActive = isArr && objects.some(
                    obj => isCameraPipeWireNode(obj) && obj.info?.state === 'running'
                );
                const micActive = isArr && objects.some(obj => isMicPipeWireNode(obj));
                callback({cameraActive, micActive});
            } catch (_e) {
                callback({cameraActive: false, micActive: false});
            }
        });
    }

    _getVideoDevicePaths() {
        const paths = [];
        const dir = Gio.File.new_for_path('/sys/class/video4linux');
        let enumerator = null;

        try {
            enumerator = dir.enumerate_children(
                'standard::name',
                Gio.FileQueryInfoFlags.NONE,
                null
            );
            let info;
            while ((info = enumerator.next_file(null)) !== null) {
                const name = info.get_name();
                if (name.startsWith('video'))
                    paths.push(`/dev/${name}`);
            }
        } catch (_e) {
            // No video4linux devices present
        } finally {
            try {
                enumerator?.close(null);
            } catch (_e) {
                // Ignore close error
            }
        }

        return paths;
    }

    _isIgnoredCameraPid(pid) {
        try {
            const [ok, bytes] = GLib.file_get_contents(`/proc/${pid}/comm`);
            if (!ok)
                return false;
            const comm = this._textDecoder.decode(bytes).trim();
            return IGNORED_CAMERA_PROCS.has(comm);
        } catch (_e) {
            return false;
        }
    }

    _checkCameraV4L2(callback) {
        if (!this._fuserPath) {
            callback(false);
            return;
        }

        const devices = this._getVideoDevicePaths();
        if (devices.length === 0) {
            callback(false);
            return;
        }

        let proc;
        try {
            proc = Gio.Subprocess.new(
                [this._fuserPath, ...devices],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
        } catch (_e) {
            callback(false);
            return;
        }

        this._cameraProc = proc;
        proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
            if (this._cameraProc === p)
                this._cameraProc = null;

            if (this._destroyed) {
                callback(false);
                return;
            }

            try {
                const [, stdout] = p.communicate_utf8_finish(res);
                const pids = (stdout ?? '').trim().split(/\s+/).filter(token => /^\d+$/.test(token));
                const active = pids.some(pid => !this._isIgnoredCameraPid(pid));
                callback(active);
            } catch (_e) {
                callback(false);
            }
        });
    }

    _applyCameraState(inUse) {
        const prev = this._lastCameraInUse;
        this._lastCameraInUse = inUse;
        this._cameraActive = Boolean(inUse);
        this._updatePrivacyState();

        if (prev === null || inUse === prev)
            return;

        this._emit({
            iconName: 'camera-web-symbolic',
            label: 'Camera',
            value: inUse ? 'In Use' : 'Not in Use',
            color: inUse ? COLORS.CAMERA_IN_USE : COLORS.OFF,
        });
    }

    // --- Interactive system controls (used by voice commands) ---

    setVolumePercent(percent) {
        const sink = this._activeSink ?? this._mixerControl?.get_default_sink?.();
        if (!sink || !this._mixerControl)
            return false;

        const maxVol = this._mixerControl.get_vol_max_norm();
        if (!maxVol || maxVol <= 0)
            return false;

        const clamped = Math.max(0, Math.min(100, Math.round(percent)));
        if (clamped > 0 && sink.is_muted)
            sink.change_is_muted(false);
        sink.volume = Math.round((clamped / 100) * maxVol);
        sink.push_volume();
        return true;
    }

    adjustVolume(deltaPercent) {
        const sink = this._activeSink ?? this._mixerControl?.get_default_sink?.();
        if (!sink || !this._mixerControl)
            return false;

        const maxVol = this._mixerControl.get_vol_max_norm();
        if (!maxVol || maxVol <= 0)
            return false;

        const current = Math.round((sink.volume / maxVol) * 100);
        return this.setVolumePercent(current + deltaPercent);
    }

    setOutputMuted(muted) {
        const sink = this._activeSink ?? this._mixerControl?.get_default_sink?.();
        if (!sink)
            return false;

        sink.change_is_muted(Boolean(muted));
        return true;
    }

    setMicMuted(muted) {
        const source = this._activeSource ?? this._mixerControl?.get_default_source?.();
        if (!source)
            return false;

        source.change_is_muted(Boolean(muted));
        return true;
    }

    setBrightnessPercent(percent) {
        const clamped = Math.max(0, Math.min(100, Math.round(percent)));
        const scale = this._brightnessScale ?? Main.brightnessManager?.globalScale;
        if (scale) {
            scale.value = clamped / 100;
            return true;
        }

        if (this._gsdBrightnessProxy) {
            this._setDBusProperty(
                this._gsdBrightnessProxy,
                'org.gnome.SettingsDaemon.Power.Screen',
                'Brightness',
                new GLib.Variant('i', clamped)
            );
            return true;
        }

        return false;
    }

    adjustBrightness(deltaPercent) {
        const scale = this._brightnessScale ?? Main.brightnessManager?.globalScale;
        let current = this._lastBrightnessPercent;
        if (scale)
            current = Math.round(scale.value * 100);
        if (typeof current !== 'number')
            current = 50;
        return this.setBrightnessPercent(current + deltaPercent);
    }

    setWifiEnabled(enabled) {
        if (!this._wifiProxy)
            return false;
        this._setDBusProperty(
            this._wifiProxy,
            'org.freedesktop.NetworkManager',
            'WirelessEnabled',
            new GLib.Variant('b', Boolean(enabled))
        );
        return true;
    }

    toggleWifi() {
        const current =
            this._wifiProxy?.get_cached_property('WirelessEnabled')?.unpack() ??
            this._lastWifi ??
            true;
        return this.setWifiEnabled(!current);
    }

    setBluetoothEnabled(enabled) {
        if (!this._rfkillProxy)
            return false;
        this._setDBusProperty(
            this._rfkillProxy,
            'org.gnome.SettingsDaemon.Rfkill',
            'BluetoothAirplaneMode',
            new GLib.Variant('b', !enabled)
        );
        return true;
    }

    toggleBluetooth() {
        const btAirplane =
            this._rfkillProxy?.get_cached_property('BluetoothAirplaneMode')?.unpack();
        const current = typeof btAirplane === 'boolean' ? !btAirplane : (this._lastBluetooth ?? true);
        return this.setBluetoothEnabled(!current);
    }

    setNightLightEnabled(enabled) {
        return this._setBooleanGSetting(
            'org.gnome.settings-daemon.plugins.color',
            'night-light-enabled',
            Boolean(enabled)
        );
    }

    toggleNightLight() {
        const current = this._getBooleanGSetting(
            'org.gnome.settings-daemon.plugins.color',
            'night-light-enabled'
        );
        if (current === null)
            return false;
        return this.setNightLightEnabled(!current);
    }

    setDoNotDisturbEnabled(enabled) {
        return this._setBooleanGSetting(
            'org.gnome.desktop.notifications',
            'show-banners',
            !enabled
        );
    }

    toggleDoNotDisturb() {
        const showBanners = this._getBooleanGSetting(
            'org.gnome.desktop.notifications',
            'show-banners'
        );
        if (showBanners === null)
            return false;
        return this.setDoNotDisturbEnabled(showBanners);
    }

    setPowerProfile(profile) {
        if (!this._powerProfilesProxy)
            return false;
        const iface = this._powerProfilesProxy.g_interface_name || 'org.freedesktop.UPower.PowerProfiles';
        this._setDBusProperty(
            this._powerProfilesProxy,
            iface,
            'ActiveProfile',
            new GLib.Variant('s', profile)
        );
        return true;
    }

    _setDBusProperty(proxy, interfaceName, propertyName, valueVariant) {
        try {
            proxy.call(
                'org.freedesktop.DBus.Properties.Set',
                new GLib.Variant('(ssv)', [interfaceName, propertyName, valueVariant]),
                Gio.DBusCallFlags.NONE,
                -1,
                this._cancellable,
                null
            );
        } catch (_e) {
            // Ignore DBus write errors
        }
    }

    _getBooleanGSetting(schemaId, key) {
        const entry = this._settingsMonitors.find(e => e.settings?.schema_id === schemaId);
        if (entry?.settings)
            return entry.settings.get_boolean(key);
        const schemaSource = Gio.SettingsSchemaSource.get_default();
        if (!schemaSource?.lookup(schemaId, true))
            return null;
        return new Gio.Settings({schema_id: schemaId}).get_boolean(key);
    }

    _setBooleanGSetting(schemaId, key, value) {
        const entry = this._settingsMonitors.find(e => e.settings?.schema_id === schemaId);
        if (entry?.settings) {
            entry.settings.set_boolean(key, value);
            return true;
        }
        const schemaSource = Gio.SettingsSchemaSource.get_default();
        if (!schemaSource?.lookup(schemaId, true))
            return false;
        new Gio.Settings({schema_id: schemaId}).set_boolean(key, value);
        return true;
    }
}
