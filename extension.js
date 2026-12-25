import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GnomeDesktop from 'gi://GnomeDesktop';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {ClipboardMonitor} from './clipboardMonitor.js';
import {createBackdropBlur, createGlassEffect, setBlurRadius} from './glassEffect.js';
import {MediaMonitor} from './mediaMonitor.js';
import {NotificationMonitor} from './notificationMonitor.js';
import {PomodoroTimer} from './pomodoroTimer.js';
import {ShelfManager} from './shelfManager.js';
import {StatsMonitor} from './statsMonitor.js';
import {StatusMonitor} from './statusMonitor.js';
import {
    executeVoiceCommand,
    findWakeWordInAlternatives,
    formatTimerDuration,
    parseVoiceCommand,
} from './voiceCommands.js';
import {VoiceMonitor} from './voiceMonitor.js';

// Logical dimensions (1x pixels) for compact and expanded notch states
const COMPACT_WIDTH = 216;
const IDLE_WIDTH_MAP = {
    smaller: Math.round((COMPACT_WIDTH * 2) / 3), // 144
    default: COMPACT_WIDTH,                       // 216
    larger: Math.round((COMPACT_WIDTH * 4) / 3),  // 288
};
const COMPACT_HEIGHT = 34;
const COMPACT_TOP_RADIUS = 10;
const COMPACT_BOTTOM_RADIUS = 12;

const EXPANDED_WIDTH = 380;
const EXPANDED_HEIGHT = 132;
const EXPANDED_TOP_RADIUS = 14;
const EXPANDED_BOTTOM_RADIUS = 22;
const PILL_TOP_MARGIN = 6;

const NOTIF_WIDTH = 380;
const NOTIF_HEIGHT = 86;

const PAGE_CLOCK = 0;
const PAGE_SHELF = 1;
const PAGE_STATS = 2;
const PAGE_CLIPBOARD = 3;
const PAGE_POMODORO = 4;
const PAGE_NOTIFICATIONS = 5;
const PAGE_AUDIO = 6;
const PAGE_COUNT = 7;

const PAGE_HEADERS = {
    [PAGE_CLOCK]: {icon: 'preferences-system-time-symbolic', title: 'Date & Time'},
    [PAGE_SHELF]: {icon: 'folder-symbolic', title: 'File Shelf'},
    [PAGE_STATS]: {icon: 'utilities-system-monitor-symbolic', title: 'System Stats'},
    [PAGE_CLIPBOARD]: {icon: 'edit-paste-symbolic', title: 'Clipboard'},
    [PAGE_POMODORO]: {icon: 'alarm-symbolic', title: 'Pomodoro'},
    [PAGE_NOTIFICATIONS]: {
        icon: 'preferences-system-notifications-symbolic',
        title: 'Notifications',
    },
    [PAGE_AUDIO]: {icon: 'audio-x-generic-symbolic', title: 'Audio Controls'},
};

const STAT_ITEMS = [
    {key: 'cpu', color: '#3b9eff'},
    {key: 'ram', color: '#30d158'},
    {key: 'ssd', color: '#ff9f0a'},
    {key: 'gpu', color: '#bf5af2'},
];

const OPEN_DURATION_MS = 240;
const CLOSE_DURATION_MS = 210;
const HOVER_CLOSE_DELAY_MS = 180;
const TOAST_DISPLAY_MS = 1800;
const APP_NOTIF_DISPLAY_MS = 4500;
const APP_NOTIF_UNHOVER_MS = 1200;
const APP_NOTIF_PENDING_TTL_US = 8_000_000;
const SCROLL_COOLDOWN_US = 260_000;
const EXTERNAL_DRAG_POLL_MS = 90;
const LIQUID_ANIM_INTERVAL_MS = 16;
const MASCOT_TRACK_INTERVAL_MS = 20;
const MASCOT_SPOTLIGHT_KEYBINDING = 'toggle-mascot-shortcut';
const MASCOT_SPOTLIGHT_SCALE = 1.85;
const MASCOT_WINK_DURATION_MS = 340;
const PRIVACY_PULSE_INTERVAL_MS = 50;
const PRIVACY_CAMERA_RGB = [0.188, 0.820, 0.345]; // #30d158 (live green)
const PRIVACY_MIC_RGB = [1.0, 0.624, 0.039];      // #ff9f0a (live orange)

const THEME_SOLID = 'solid';
const THEME_FROSTED = 'frosted';
const THEME_LIQUID = 'liquid';

const SHAPE_MACOS = 'macos';
const SHAPE_PILL = 'pill';

const MASCOT_SHAPES = new Set([
    'rectangle',
    'square',
    'circle',
    'star',
    'hexagon',
    'cloud',
    'tooth',
]);

const MASCOT_COLOR_MAP = {
    white: [1.0, 1.0, 1.0],
    blue: [0.58, 0.82, 1.0],
    purple: [0.80, 0.66, 1.0],
    mint: [0.56, 0.96, 0.78],
    amber: [1.0, 0.85, 0.48],
    rose: [1.0, 0.68, 0.78],
    cyan: [0.54, 0.94, 1.0],
};

const GLOW_COLOR_MAP = {
    blue: {base: [0.24, 0.65, 1.0], voice: [0.74, 0.34, 1.0]},
    purple: {base: [0.70, 0.34, 1.0], voice: [0.24, 0.86, 1.0]},
    emerald: {base: [0.18, 0.82, 0.48], voice: [0.24, 0.78, 1.0]},
    amber: {base: [1.0, 0.64, 0.14], voice: [1.0, 0.34, 0.56]},
    rose: {base: [1.0, 0.34, 0.54], voice: [0.70, 0.34, 1.0]},
    cyan: {base: [0.16, 0.82, 0.96], voice: [0.74, 0.36, 1.0]},
};

function formatOrdinal(day) {
    const mod100 = day % 100;
    if (mod100 >= 11 && mod100 <= 13)
        return `${day}th`;

    switch (day % 10) {
    case 1:
        return `${day}st`;
    case 2:
        return `${day}nd`;
    case 3:
        return `${day}rd`;
    default:
        return `${day}th`;
    }
}

function formatDurationUs(us) {
    if (!us || us < 0)
        return '0:00';
    const totalSec = Math.floor(us / 1_000_000);
    const hours = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    if (hours > 0)
        return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    return `${mins}:${String(secs).padStart(2, '0')}`;
}

function formatRelativeAge(timestampSec) {
    const nowSec = Math.floor(GLib.get_real_time() / 1_000_000);
    const diff = Math.max(0, nowSec - timestampSec);
    if (diff < 60)
        return 'now';
    if (diff < 3600)
        return `${Math.floor(diff / 60)}m`;
    if (diff < 86400)
        return `${Math.floor(diff / 3600)}h`;
    return `${Math.floor(diff / 86400)}d`;
}

function hexToRgb(hex) {
    const clean = hex.replace('#', '');
    const num = parseInt(clean, 16);
    if (Number.isNaN(num))
        return [1, 1, 1];
    return [
        ((num >> 16) & 255) / 255,
        ((num >> 8) & 255) / 255,
        (num & 255) / 255,
    ];
}

function drawRoundedPill(cr, x, y, width, height) {
    if (width <= 0 || height <= 0)
        return;

    const r = Math.min(height / 2, width / 2);
    cr.newPath();
    cr.arc(x + r, y + r, r, Math.PI / 2, (3 * Math.PI) / 2);
    cr.arc(x + width - r, y + r, r, -Math.PI / 2, Math.PI / 2);
    cr.closePath();
}

function drawRoundedRect(cr, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);
    cr.newPath();
    cr.arc(x + width - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + width - r, y + height - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + height - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

function drawRoundedPolygon(cr, points, cornerRadius) {
    const n = points.length;
    if (n < 3)
        return;

    cr.newPath();
    for (let i = 0; i < n; i++) {
        const prev = points[(i - 1 + n) % n];
        const curr = points[i];
        const next = points[(i + 1) % n];

        const v1x = prev[0] - curr[0];
        const v1y = prev[1] - curr[1];
        const d1 = Math.hypot(v1x, v1y);

        const v2x = next[0] - curr[0];
        const v2y = next[1] - curr[1];
        const d2 = Math.hypot(v2x, v2y);

        const trim = Math.min(cornerRadius, d1 * 0.44, d2 * 0.44);
        const ax = curr[0] + (v1x / (d1 || 1)) * trim;
        const ay = curr[1] + (v1y / (d1 || 1)) * trim;
        const bx = curr[0] + (v2x / (d2 || 1)) * trim;
        const by = curr[1] + (v2y / (d2 || 1)) * trim;

        // Exact cubic Bezier equivalent of quadratic curve (A -> curr -> B)
        const cp1x = ax + ((curr[0] - ax) * 2) / 3;
        const cp1y = ay + ((curr[1] - ay) * 2) / 3;
        const cp2x = bx + ((curr[0] - bx) * 2) / 3;
        const cp2y = by + ((curr[1] - by) * 2) / 3;

        if (i === 0)
            cr.moveTo(ax, ay);
        else
            cr.lineTo(ax, ay);
        cr.curveTo(cp1x, cp1y, cp2x, cp2y, bx, by);
    }
    cr.closePath();
}

function drawCpuIcon(cr, cx, cy, s, lineWidth) {
    cr.setLineWidth(lineWidth);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);

    // Outer package
    drawRoundedRect(cr, cx - 0.48 * s, cy - 0.48 * s, 0.96 * s, 0.96 * s, 0.14 * s);
    cr.setSourceRGBA(1, 1, 1, 0.95);
    cr.stroke();

    // Inner die
    drawRoundedRect(cr, cx - 0.21 * s, cy - 0.21 * s, 0.42 * s, 0.42 * s, 0.06 * s);
    cr.setSourceRGBA(1, 1, 1, 0.26);
    cr.fillPreserve();
    cr.setSourceRGBA(1, 1, 1, 0.95);
    cr.stroke();

    // Pins on all 4 sides
    const offsets = [-0.27 * s, 0, 0.27 * s];
    cr.newPath();
    for (const o of offsets) {
        cr.moveTo(cx + o, cy - 0.48 * s);
        cr.lineTo(cx + o, cy - 0.78 * s);
        cr.moveTo(cx + o, cy + 0.48 * s);
        cr.lineTo(cx + o, cy + 0.78 * s);
        cr.moveTo(cx - 0.48 * s, cy + o);
        cr.lineTo(cx - 0.78 * s, cy + o);
        cr.moveTo(cx + 0.48 * s, cy + o);
        cr.lineTo(cx + 0.78 * s, cy + o);
    }
    cr.setSourceRGBA(1, 1, 1, 0.9);
    cr.stroke();
}

function drawRamIcon(cr, cx, cy, s, lineWidth) {
    cr.setLineWidth(lineWidth);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);

    // DIMM PCB body
    drawRoundedRect(cr, cx - 0.82 * s, cy - 0.36 * s, 1.64 * s, 0.70 * s, 0.12 * s);
    cr.setSourceRGBA(1, 1, 1, 0.95);
    cr.stroke();

    // 3 memory IC chips
    const chipXs = [-0.59 * s, -0.15 * s, 0.29 * s];
    for (const x of chipXs) {
        drawRoundedRect(cr, cx + x, cy - 0.18 * s, 0.30 * s, 0.34 * s, 0.05 * s);
        cr.setSourceRGBA(1, 1, 1, 0.28);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, 0.92);
        cr.stroke();
    }

    // Bottom contact pins with center key notch
    const pinXs = [-0.60 * s, -0.36 * s, -0.12 * s, 0.18 * s, 0.42 * s, 0.62 * s];
    cr.newPath();
    for (const x of pinXs) {
        cr.moveTo(cx + x, cy + 0.34 * s);
        cr.lineTo(cx + x, cy + 0.60 * s);
    }
    cr.setSourceRGBA(1, 1, 1, 0.9);
    cr.stroke();
}

function drawSsdIcon(cr, cx, cy, s, lineWidth) {
    cr.setLineWidth(lineWidth);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);

    // Drive enclosure
    drawRoundedRect(cr, cx - 0.80 * s, cy - 0.46 * s, 1.60 * s, 0.92 * s, 0.18 * s);
    cr.setSourceRGBA(1, 1, 1, 0.12);
    cr.fillPreserve();
    cr.setSourceRGBA(1, 1, 1, 0.95);
    cr.stroke();

    // Front bezel divider
    cr.newPath();
    cr.moveTo(cx - 0.78 * s, cy + 0.08 * s);
    cr.lineTo(cx + 0.78 * s, cy + 0.08 * s);
    cr.setSourceRGBA(1, 1, 1, 0.75);
    cr.stroke();

    // Top label accent line
    cr.newPath();
    cr.moveTo(cx - 0.48 * s, cy - 0.18 * s);
    cr.lineTo(cx + 0.48 * s, cy - 0.18 * s);
    cr.setSourceRGBA(1, 1, 1, 0.45);
    cr.stroke();

    // Bottom slot line
    cr.newPath();
    cr.moveTo(cx - 0.54 * s, cy + 0.27 * s);
    cr.lineTo(cx + 0.04 * s, cy + 0.27 * s);
    cr.setSourceRGBA(1, 1, 1, 0.9);
    cr.stroke();

    // Activity LED dot
    cr.newPath();
    cr.arc(cx + 0.46 * s, cy + 0.27 * s, 0.09 * s, 0, 2 * Math.PI);
    cr.setSourceRGBA(1, 1, 1, 0.95);
    cr.fill();
}

function drawGpuIcon(cr, cx, cy, s, lineWidth) {
    cr.setLineWidth(lineWidth);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);

    // Left PCIe I/O bracket
    cr.newPath();
    cr.moveTo(cx - 0.90 * s, cy - 0.52 * s);
    cr.lineTo(cx - 0.74 * s, cy - 0.52 * s);
    cr.lineTo(cx - 0.74 * s, cy + 0.48 * s);
    cr.setSourceRGBA(1, 1, 1, 0.95);
    cr.stroke();

    // Card shroud body
    drawRoundedRect(cr, cx - 0.62 * s, cy - 0.38 * s, 1.48 * s, 0.72 * s, 0.14 * s);
    cr.setSourceRGBA(1, 1, 1, 0.95);
    cr.stroke();

    // Dual cooling fans
    const fanXs = [-0.21 * s, 0.41 * s];
    for (const fx of fanXs) {
        cr.newPath();
        cr.arc(cx + fx, cy - 0.02 * s, 0.21 * s, 0, 2 * Math.PI);
        cr.setSourceRGBA(1, 1, 1, 0.16);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, 0.92);
        cr.stroke();

        cr.newPath();
        cr.arc(cx + fx, cy - 0.02 * s, 0.055 * s, 0, 2 * Math.PI);
        cr.setSourceRGBA(1, 1, 1, 0.95);
        cr.fill();
    }

    // Bottom PCIe edge connector
    cr.newPath();
    cr.moveTo(cx - 0.36 * s, cy + 0.34 * s);
    cr.lineTo(cx - 0.36 * s, cy + 0.50 * s);
    cr.lineTo(cx + 0.30 * s, cy + 0.50 * s);
    cr.lineTo(cx + 0.30 * s, cy + 0.34 * s);
    cr.setSourceRGBA(1, 1, 1, 0.85);
    cr.stroke();
}

class NotchInstance {
    constructor(extension, monitorIndex) {
        this._extension = extension;
        this._monitorIndex = monitorIndex;
        this._themeContext = extension._themeContext;

        this._isExpanded = false;
        this._mascotSpotlightActive = false;
        this._activePage = PAGE_CLOCK;
        this._shelfMapped = false;
        this._shelfPointerInside = false;
        this._shelfDragActive = false;
        this._shelfItemCount = 0;

        this._pomodoroState = null;
        this._notifHistory = [];
        this._notifIndex = 0;
        this._mediaState = null;

        this._closeTimeoutId = null;
        this._toastTimeoutId = null;
        this._toastVisible = false;
        this._toastLevel = 0;
        this._toastColor = '#ffffff';

        this._appNotifActive = false;
        this._appNotifTimeoutId = null;
        this._currentAppNotif = null;
        this._pendingAppNotif = null;
        this._pendingAppNotifUs = 0;

        this._scrollAccum = 0;
        this._lastScrollUs = 0;

        this._theme = extension._notchTheme ?? THEME_SOLID;
        this._shape = extension._notchShape ?? SHAPE_MACOS;
        this._idleWidthKey = extension._idleWidthKey ?? 'default';
        this._mascotShape = extension._mascotShape ?? 'rectangle';
        this._mascotColor = extension._mascotColor ?? 'white';
        this._assistantGlowColor = extension._assistantGlowColor ?? 'blue';
        this._use12HourTime = Boolean(extension._use12HourTime);
        this._glassBackdrop = null;
        this._bgClone = null;
        this._winClone = null;
        this._glassEffect = null;
        this._blurEffect = null;
        this._liquidPhase = 0;
        this._liquidMotion = 0;
        this._liquidPointerX = 0;
        this._liquidPointerY = 0;
        this._liquidPointerActive = 0;
        this._liquidAnimId = null;

        this._mascot = null;
        this._mascotRepaintId = null;
        this._mascotSpotlightView = null;
        this._spotlightMascot = null;
        this._spotlightMascotRepaintId = null;
        this._voiceStatusLabel = null;
        this._voiceStatusVisible = false;
        this._voiceLevel = 0;
        this._voiceLevelTarget = 0;
        this._mascotGlowPhase = 0;
        this._mascotTrackId = null;
        this._mascotEyeX = 0;
        this._mascotEyeY = 0;
        this._mascotBlinkScale = 1;
        this._mascotBlinkState = 0; // 0 = open, 1 = closing, 2 = opening
        this._mascotNextBlinkUs = 0;
        this._mascotWinkActive = false;
        this._mascotWinkStartUs = 0;
        this._mascotWinkAmount = 0;
        this._mascotWinkCallback = null;

        this._cameraActive = false;
        this._micActive = false;
        this._cameraDotAlpha = 0;
        this._micDotAlpha = 0;
        this._privacyPulsePhase = 0;
        this._privacyPulseId = null;
        this._privacyOverlay = null;
        this._privacyOverlayRepaintId = null;

        this._container = new St.Widget({
            style_class: 'linotch-container',
            reactive: true,
            track_hover: true,
            can_focus: false,
            clip_to_allocation: true,
            layout_manager: new Clutter.BinLayout(),
        });

        this._buildGlassBackdrop();
        this._container.add_child(this._glassBackdrop);

        this._background = new St.DrawingArea({
            style_class: 'linotch-notch',
            reactive: false,
            can_focus: false,
            x_expand: true,
            y_expand: true,
        });
        this._repaintId = this._background.connect('repaint', area => this._drawNotch(area));
        this._container.add_child(this._background);

        this._buildPrimaryView();
        this._container.add_child(this._content);

        this._buildStatsView();
        this._container.add_child(this._statsView);

        this._buildClipboardView();
        this._container.add_child(this._clipboardView);

        this._buildPomodoroView();
        this._container.add_child(this._pomodoroView);

        this._buildNotificationsView();
        this._container.add_child(this._notifsView);

        this._buildAudioView();
        this._container.add_child(this._audioView);

        this._buildDotsRow();
        this._container.add_child(this._dotsRow);

        this._buildViewHeader();
        this._container.add_child(this._viewHeader);

        this._buildCompactToast();
        this._container.add_child(this._toast);

        this._buildAppNotifView();
        this._container.add_child(this._appNotifView);

        this._buildMascotSpotlightView();
        this._container.add_child(this._mascotSpotlightView);

        this._buildPrivacyOverlay();
        this._container.add_child(this._privacyOverlay);

        this._hoverChangedId = this._container.connect(
            'notify::hover',
            () => this._onHoverChanged()
        );
        this._scrollEventId = this._container.connect(
            'scroll-event',
            (_actor, event) => this._onScrollEvent(event)
        );
        this._buttonReleaseId = this._container.connect(
            'button-release-event',
            (_actor, event) => this._onButtonReleaseEvent(event)
        );
        this._motionEventId = this._container.connect(
            'motion-event',
            (_actor, event) => this._onMotionEvent(event)
        );
        this._allocationChangedId = this._container.connect(
            'notify::allocation',
            () => {
                this._syncBackdropGeometry();
                if (this._privacyOverlay?.visible)
                    this._privacyOverlay.queue_repaint();
            }
        );

        Main.layoutManager.addTopChrome(this._container, {
            affectsStruts: false,
            trackFullscreen: true,
        });

        this._updateDateTime();
        this.setIdleWidth(this._idleWidthKey, false);
        this.setTheme(this._theme);
    }

    get monitorIndex() {
        return this._monitorIndex;
    }

    get isExpanded() {
        return this._isExpanded;
    }

    get isMascotSpotlight() {
        return this._mascotSpotlightActive;
    }

    get isMascotWinking() {
        return this._mascotWinkActive;
    }

    get activePage() {
        return this._activePage;
    }

    _getMonitor() {
        return Main.layoutManager.monitors?.[this._monitorIndex] ?? null;
    }

    destroy() {
        this._clearCloseTimeout();
        this._clearToastTimeout();
        this._clearAppNotifTimeout();
        this._stopLiquidAnim();
        this._stopMascotTracking();
        this._stopPrivacyPulse();
        this._teardownGlassEffects();

        if (this._currentAppNotif?.notification) {
            this._extension?._notificationMonitor?.dismissNotification(
                this._currentAppNotif.notification
            );
            this._currentAppNotif = null;
        }
        if (this._pendingAppNotif?.notification) {
            this._extension?._notificationMonitor?.dismissNotification(
                this._pendingAppNotif.notification
            );
            this._pendingAppNotif = null;
        }

        if (this._content)
            this._content.remove_all_transitions();

        if (this._dateTimeRow)
            this._dateTimeRow.remove_all_transitions();

        if (this._mascot && this._mascotRepaintId) {
            this._mascot.disconnect(this._mascotRepaintId);
            this._mascotRepaintId = null;
        }

        if (this._mascotSpotlightView)
            this._mascotSpotlightView.remove_all_transitions();

        if (this._voiceStatusLabel)
            this._voiceStatusLabel.remove_all_transitions();

        if (this._spotlightMascot && this._spotlightMascotRepaintId) {
            this._spotlightMascot.disconnect(this._spotlightMascotRepaintId);
            this._spotlightMascotRepaintId = null;
        }

        if (this._privacyOverlay && this._privacyOverlayRepaintId) {
            this._privacyOverlay.disconnect(this._privacyOverlayRepaintId);
            this._privacyOverlayRepaintId = null;
        }

        if (this._statsView)
            this._statsView.remove_all_transitions();

        if (this._statsRow)
            this._statsRow.remove_all_transitions();

        if (this._clipboardView)
            this._clipboardView.remove_all_transitions();

        if (this._clipboardRow)
            this._clipboardRow.remove_all_transitions();

        if (this._pomodoroView)
            this._pomodoroView.remove_all_transitions();

        if (this._pomodoroRow)
            this._pomodoroRow.remove_all_transitions();

        if (this._pomodoroRing && this._pomodoroRingRepaintId) {
            this._pomodoroRing.disconnect(this._pomodoroRingRepaintId);
            this._pomodoroRingRepaintId = null;
        }

        if (this._notifsView)
            this._notifsView.remove_all_transitions();

        if (this._notifsRow)
            this._notifsRow.remove_all_transitions();

        if (this._audioView)
            this._audioView.remove_all_transitions();

        if (this._audioRow)
            this._audioRow.remove_all_transitions();

        if (this._audioBar && this._audioBarRepaintId) {
            this._audioBar.disconnect(this._audioBarRepaintId);
            this._audioBarRepaintId = null;
        }

        if (this._audioBar && this._audioBarClickId) {
            this._audioBar.disconnect(this._audioBarClickId);
            this._audioBarClickId = null;
        }

        if (this._dotsRow)
            this._dotsRow.remove_all_transitions();

        if (this._viewHeader)
            this._viewHeader.remove_all_transitions();

        if (this._statWidgets) {
            for (const entry of Object.values(this._statWidgets)) {
                if (entry.ring && entry.repaintId)
                    entry.ring.disconnect(entry.repaintId);
            }
            this._statWidgets = null;
        }

        if (this._toast)
            this._toast.remove_all_transitions();

        if (this._appNotifView)
            this._appNotifView.remove_all_transitions();

        if (this._toastBar && this._toastBarRepaintId) {
            this._toastBar.disconnect(this._toastBarRepaintId);
            this._toastBarRepaintId = null;
        }

        if (this._container) {
            this._container.remove_all_transitions();

            if (this._hoverChangedId) {
                this._container.disconnect(this._hoverChangedId);
                this._hoverChangedId = null;
            }

            if (this._scrollEventId) {
                this._container.disconnect(this._scrollEventId);
                this._scrollEventId = null;
            }

            if (this._buttonReleaseId) {
                this._container.disconnect(this._buttonReleaseId);
                this._buttonReleaseId = null;
            }

            if (this._motionEventId) {
                this._container.disconnect(this._motionEventId);
                this._motionEventId = null;
            }

            if (this._allocationChangedId) {
                this._container.disconnect(this._allocationChangedId);
                this._allocationChangedId = null;
            }

            if (this._repaintId && this._background) {
                this._background.disconnect(this._repaintId);
                this._repaintId = null;
            }

            Main.layoutManager.removeChrome(this._container);
            this._container.destroy();
            this._container = null;
        }

        this._background = null;
        this._glassBackdrop = null;
        this._bgClone = null;
        this._winClone = null;
        this._glassEffect = null;
        this._blurEffect = null;
        this._content = null;
        this._dateTimeRow = null;
        this._mascot = null;
        this._mascotSpotlightView = null;
        this._spotlightMascot = null;
        this._voiceStatusLabel = null;
        this._voiceStatusVisible = false;
        this._voiceLevel = 0;
        this._voiceLevelTarget = 0;
        this._mascotSpotlightActive = false;
        this._mascotGlowPhase = 0;
        this._mascotWinkActive = false;
        this._mascotWinkStartUs = 0;
        this._mascotWinkAmount = 0;
        this._mascotWinkCallback = null;
        this._privacyOverlay = null;
        this._cameraActive = false;
        this._micActive = false;
        this._cameraDotAlpha = 0;
        this._micDotAlpha = 0;
        this._statsView = null;
        this._statsRow = null;
        this._statWidgets = null;
        this._clipboardView = null;
        this._clipboardRow = null;
        this._pomodoroView = null;
        this._pomodoroRow = null;
        this._pomodoroRing = null;
        this._pomodoroTimeLabel = null;
        this._pomodoroPhaseBtn = null;
        this._pomodoroPhaseLabel = null;
        this._pomodoroPlayBtn = null;
        this._pomodoroPlayIcon = null;
        this._notifsView = null;
        this._notifsRow = null;
        this._notifsDot = null;
        this._audioView = null;
        this._audioRow = null;
        this._audioEmptyBox = null;
        this._audioContentBox = null;
        this._audioAppBtn = null;
        this._audioAppIcon = null;
        this._audioSwitchBadge = null;
        this._audioTitleLabel = null;
        this._audioSubLabel = null;
        this._audioPrevBtn = null;
        this._audioPlayBtn = null;
        this._audioPlayIcon = null;
        this._audioNextBtn = null;
        this._audioBar = null;
        this._audioPosLabel = null;
        this._audioDurLabel = null;
        this._dotsRow = null;
        this._pageDots = null;
        this._timeLabel = null;
        this._periodLabel = null;
        this._dayLabel = null;
        this._dateLabel = null;
        this._shelfDot = null;
        this._viewHeader = null;
        this._viewHeaderIcon = null;
        this._viewHeaderTitle = null;
        this._shelfCountBadge = null;
        this._toast = null;
        this._toastIcon = null;
        this._toastLabel = null;
        this._toastBar = null;
        this._toastValue = null;
        this._toastVisible = false;
        this._appNotifView = null;
        this._appNotifIcon = null;
        this._appNotifName = null;
        this._appNotifText = null;
        this._appNotifActive = false;
        this._currentAppNotif = null;
        this._pendingAppNotif = null;
        this._pendingAppNotifUs = 0;
        this._isExpanded = false;
        this._shelfMapped = false;
        this._shelfPointerInside = false;
        this._shelfDragActive = false;
        this._themeContext = null;
        this._extension = null;
    }

    _buildGlassBackdrop() {
        this._glassBackdrop = new St.Widget({
            style_class: 'linotch-glass-backdrop',
            reactive: false,
            can_focus: false,
            clip_to_allocation: true,
            x_expand: true,
            y_expand: true,
            visible: false,
            layout_manager: new Clutter.FixedLayout(),
        });

        if (Main.layoutManager._backgroundGroup) {
            this._bgClone = new Clutter.Clone({
                source: Main.layoutManager._backgroundGroup,
                reactive: false,
            });
            this._glassBackdrop.add_child(this._bgClone);
        }

        if (global.window_group) {
            this._winClone = new Clutter.Clone({
                source: global.window_group,
                reactive: false,
            });
            this._glassBackdrop.add_child(this._winClone);
        }
    }

    _teardownGlassEffects() {
        if (!this._glassBackdrop)
            return;

        if (this._glassEffect) {
            try {
                this._glassBackdrop.remove_effect(this._glassEffect);
            } catch (_e) {
                // Ignore
            }
            this._glassEffect = null;
        }

        if (this._blurEffect) {
            try {
                this._glassBackdrop.remove_effect(this._blurEffect);
            } catch (_e) {
                // Ignore
            }
            this._blurEffect = null;
        }
    }

    setIdleWidth(widthKey, animate = true) {
        this._idleWidthKey = IDLE_WIDTH_MAP[widthKey] ? widthKey : 'default';

        if (this._toast) {
            if (this._idleWidthKey === 'smaller')
                this._toast.add_style_class_name('linotch-toast-compact');
            else
                this._toast.remove_style_class_name('linotch-toast-compact');
        }

        if (!this._isExpanded && !this._appNotifActive)
            this._updateGeometry(animate);
    }

    setShape(shape, animate = true) {
        this._shape = shape === SHAPE_PILL ? SHAPE_PILL : SHAPE_MACOS;
        this._updateGeometry(animate);
        this._syncBackdropGeometry();
        this._background?.queue_repaint();
        this._privacyOverlay?.queue_repaint();
    }

    setMascotShape(shape) {
        this._mascotShape = MASCOT_SHAPES.has(shape) ? shape : 'rectangle';
        this._mascot?.queue_repaint();
        this._spotlightMascot?.queue_repaint();
    }

    setMascotColor(color) {
        this._mascotColor = MASCOT_COLOR_MAP[color] ? color : 'white';
        this._mascot?.queue_repaint();
        this._spotlightMascot?.queue_repaint();
    }

    setAssistantGlowColor(color) {
        this._assistantGlowColor = GLOW_COLOR_MAP[color] ? color : 'blue';
        this._spotlightMascot?.queue_repaint();
    }

    setUse12HourTime(enabled) {
        this._use12HourTime = Boolean(enabled);
        this._updateDateTime();
    }

    _getTopMarginPx() {
        if (this._shape !== SHAPE_PILL)
            return 0;
        const scaleFactor = this._themeContext?.scale_factor ?? 1;
        return Math.round(PILL_TOP_MARGIN * scaleFactor);
    }

    _getCompactWidth() {
        return IDLE_WIDTH_MAP[this._idleWidthKey] ?? COMPACT_WIDTH;
    }

    setTheme(theme) {
        const normalized =
            theme === THEME_FROSTED || theme === THEME_LIQUID ? theme : THEME_SOLID;
        this._theme = normalized;

        if (!this._glassBackdrop)
            return;

        if (normalized === THEME_SOLID) {
            this._stopLiquidAnim();
            this._teardownGlassEffects();
            this._glassBackdrop.hide();
            this._background?.queue_repaint();
            return;
        }

        const scaleFactor = this._themeContext?.scale_factor ?? 1;
        const blurRadius = Math.round((normalized === THEME_FROSTED ? 28 : 11) * scaleFactor);

        if (!this._glassEffect) {
            this._glassEffect = createGlassEffect();
            if (this._glassEffect)
                this._glassBackdrop.add_effect_with_name('linotch-glass', this._glassEffect);
        }

        if (this._glassEffect) {
            if (!this._blurEffect) {
                this._blurEffect = createBackdropBlur(blurRadius);
                if (this._blurEffect)
                    this._glassBackdrop.add_effect_with_name('linotch-blur', this._blurEffect);
            } else {
                setBlurRadius(this._blurEffect, blurRadius);
            }
            this._glassBackdrop.show();
            this._syncBackdropGeometry();
            if (normalized === THEME_LIQUID)
                this._triggerLiquidPulse(0.75);
        } else {
            this._glassBackdrop.hide();
        }

        this._background?.queue_repaint();
    }

    _computeNotchRadii(width, height) {
        const scaleFactor = this._themeContext?.scale_factor ?? 1;
        const isShelfBridge =
            this._isExpanded &&
            !this._mascotSpotlightActive &&
            this._activePage === PAGE_SHELF &&
            this._shelfMapped;

        if (this._shape === SHAPE_PILL) {
            if (isShelfBridge) {
                return {
                    rTop: Math.min(EXPANDED_BOTTOM_RADIUS * scaleFactor, height, width * 0.5),
                    rBottom: 0,
                };
            }

            const logicalHeight = height / scaleFactor;
            const progress = Math.max(
                0,
                Math.min(1, (logicalHeight - COMPACT_HEIGHT) / (EXPANDED_HEIGHT - COMPACT_HEIGHT))
            );
            const compactPillR = COMPACT_HEIGHT / 2;
            const rLogical = compactPillR + (EXPANDED_BOTTOM_RADIUS - compactPillR) * progress;
            const r = Math.min(rLogical * scaleFactor, height * 0.5, width * 0.5);
            return {rTop: r, rBottom: r};
        }

        if (isShelfBridge) {
            return {
                rTop: Math.min(EXPANDED_TOP_RADIUS * scaleFactor, height * 0.48, width * 0.2),
                rBottom: 0,
            };
        }

        const logicalHeight = height / scaleFactor;
        const progress = Math.max(
            0,
            Math.min(1, (logicalHeight - COMPACT_HEIGHT) / (EXPANDED_HEIGHT - COMPACT_HEIGHT))
        );

        const rTopLogical =
            COMPACT_TOP_RADIUS + (EXPANDED_TOP_RADIUS - COMPACT_TOP_RADIUS) * progress;
        const rBottomLogical =
            COMPACT_BOTTOM_RADIUS + (EXPANDED_BOTTOM_RADIUS - COMPACT_BOTTOM_RADIUS) * progress;

        const rTop = Math.min(rTopLogical * scaleFactor, height * 0.45, width * 0.2);
        const rBottom = Math.min(
            rBottomLogical * scaleFactor,
            height - rTop,
            (width - 2 * rTop) * 0.5
        );
        return {rTop, rBottom};
    }

    _syncBackdropGeometry() {
        if (!this._container || !this._glassBackdrop || !this._glassBackdrop.visible)
            return;

        const cx = this._container.x;
        const cy = this._container.y;
        const width = this._container.width;
        const height = this._container.height;

        if (this._bgClone)
            this._bgClone.set_position(-cx, -cy);
        if (this._winClone)
            this._winClone.set_position(-cx, -cy);

        if (width <= 0 || height <= 0 || !this._glassEffect)
            return;

        const {rTop, rBottom} = this._computeNotchRadii(width, height);
        this._glassEffect.setParams({
            u_w: width,
            u_h: height,
            u_r_top: rTop,
            u_r_bottom: rBottom,
            u_mode: this._theme === THEME_LIQUID ? 2.0 : 1.0,
            u_shape: this._shape === SHAPE_PILL ? 1.0 : 0.0,
            u_phase: this._liquidPhase,
            u_motion: this._liquidMotion,
            u_px: this._liquidPointerX,
            u_py: this._liquidPointerY,
            u_pactive: this._liquidPointerActive,
        });
    }

    _onMotionEvent(event) {
        if (this._theme !== THEME_LIQUID || !this._glassEffect || !this._container)
            return Clutter.EVENT_PROPAGATE;

        const [stageX, stageY] = event.get_coords();
        const [ok, localX, localY] = this._container.transform_stage_point(stageX, stageY);
        if (ok) {
            this._liquidPointerX = localX;
            this._liquidPointerY = localY;
            this._liquidPointerActive = 1.0;
            this._liquidPhase = (this._liquidPhase + 0.045) % 628.318;
            this._syncBackdropGeometry();
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _triggerLiquidPulse(strength = 1.0) {
        if (this._theme !== THEME_LIQUID || !this._glassEffect)
            return;

        if (this._getAnimationDuration(200) === 0) {
            this._syncBackdropGeometry();
            return;
        }

        this._liquidMotion = Math.max(this._liquidMotion, strength);
        this._startLiquidAnim();
    }

    _startLiquidAnim() {
        if (this._liquidAnimId)
            return;

        this._liquidAnimId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            LIQUID_ANIM_INTERVAL_MS,
            () => {
                if (this._theme !== THEME_LIQUID || !this._glassEffect || !this._container) {
                    this._liquidAnimId = null;
                    return GLib.SOURCE_REMOVE;
                }

                this._liquidPhase = (this._liquidPhase + 0.085) % 628.318;
                this._liquidMotion *= 0.91;

                if (!this._container.hover && this._liquidPointerActive > 0)
                    this._liquidPointerActive *= 0.85;

                const done =
                    this._liquidMotion < 0.01 &&
                    (this._container.hover || this._liquidPointerActive < 0.01);

                if (done) {
                    this._liquidMotion = 0;
                    if (!this._container.hover)
                        this._liquidPointerActive = 0;
                    this._syncBackdropGeometry();
                    this._liquidAnimId = null;
                    return GLib.SOURCE_REMOVE;
                }

                this._syncBackdropGeometry();
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _stopLiquidAnim() {
        if (this._liquidAnimId) {
            GLib.Source.remove(this._liquidAnimId);
            this._liquidAnimId = null;
        }
        this._liquidMotion = 0;
        this._liquidPointerActive = 0;
    }

    _buildPrimaryView() {
        this._content = new St.BoxLayout({
            style_class: 'linotch-content',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            visible: false,
            opacity: 0,
        });

        this._dateTimeRow = new St.BoxLayout({
            style_class: 'linotch-datetime-row',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const timeBox = new St.BoxLayout({
            style_class: 'linotch-time-box',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._timeLabel = new St.Label({
            style_class: 'linotch-time',
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._timeLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        this._periodLabel = new St.Label({
            style_class: 'linotch-time-period',
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.END,
            visible: false,
        });
        this._periodLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        timeBox.add_child(this._timeLabel);
        timeBox.add_child(this._periodLabel);

        this._mascot = new St.DrawingArea({
            style_class: 'linotch-mascot',
            reactive: false,
            can_focus: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._mascotRepaintId = this._mascot.connect('repaint', area => this._drawMascot(area));

        const mascotBox = new St.Bin({
            style_class: 'linotch-mascot-box',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: this._mascot,
        });

        const dateBox = new St.BoxLayout({
            style_class: 'linotch-date-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._dayLabel = new St.Label({
            style_class: 'linotch-day',
            x_align: Clutter.ActorAlign.END,
        });
        this._dayLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        this._dateLabel = new St.Label({
            style_class: 'linotch-date',
            x_align: Clutter.ActorAlign.END,
        });
        this._dateLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        dateBox.add_child(this._dayLabel);
        dateBox.add_child(this._dateLabel);

        this._dateTimeRow.add_child(timeBox);
        this._dateTimeRow.add_child(mascotBox);
        this._dateTimeRow.add_child(dateBox);

        this._content.add_child(this._dateTimeRow);
    }

    _buildMascotSpotlightView() {
        this._spotlightMascot = new St.DrawingArea({
            style_class: 'linotch-spotlight-mascot',
            reactive: false,
            can_focus: false,
            x_expand: true,
            y_expand: true,
        });
        this._spotlightMascotRepaintId = this._spotlightMascot.connect('repaint', area =>
            this._drawSpotlightMascot(area)
        );

        this._voiceStatusLabel = new St.Label({
            style_class: 'linotch-voice-status',
            text: '',
            reactive: false,
            can_focus: false,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            visible: false,
            opacity: 0,
        });
        this._voiceStatusLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._mascotSpotlightView = new St.Widget({
            style_class: 'linotch-mascot-spotlight',
            reactive: false,
            can_focus: false,
            x_expand: true,
            y_expand: true,
            visible: false,
            opacity: 0,
            layout_manager: new Clutter.BinLayout(),
        });
        this._mascotSpotlightView.add_child(this._spotlightMascot);
        this._mascotSpotlightView.add_child(this._voiceStatusLabel);
    }

    setVoiceLevel(level) {
        if (!this._mascotSpotlightActive)
            return;
        this._voiceLevelTarget = Math.max(0, Math.min(1, Number(level) || 0));
    }

    setVoiceStatus(text, animate = true) {
        if (!this._voiceStatusLabel)
            return;

        const hasText = Boolean(text && text.length > 0);
        const changed = hasText !== this._voiceStatusVisible;
        this._voiceStatusVisible = hasText;
        this._voiceStatusLabel.remove_all_transitions();

        if (hasText) {
            this._voiceStatusLabel.set_text(text);
            this._voiceStatusLabel.show();
            const duration = animate ? this._getAnimationDuration(140) : 0;
            if (duration > 0) {
                this._voiceStatusLabel.opacity = 0;
                this._voiceStatusLabel.ease({
                    opacity: 255,
                    duration,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            } else {
                this._voiceStatusLabel.opacity = 255;
            }
        } else {
            const duration = animate ? this._getAnimationDuration(110) : 0;
            if (duration > 0 && this._voiceStatusLabel.visible) {
                this._voiceStatusLabel.ease({
                    opacity: 0,
                    duration,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    onComplete: () => {
                        if (!this._voiceStatusVisible && this._voiceStatusLabel)
                            this._voiceStatusLabel.hide();
                    },
                });
            } else {
                this._voiceStatusLabel.opacity = 0;
                this._voiceStatusLabel.hide();
            }
        }

        if (changed)
            this._spotlightMascot?.queue_repaint();
    }

    winkAndCloseSpotlight(onAfterClose = null) {
        if (!this._mascotSpotlightActive) {
            onAfterClose?.();
            return;
        }

        if (this._getAnimationDuration(MASCOT_WINK_DURATION_MS) === 0) {
            this.setMascotSpotlight(false);
            onAfterClose?.();
            return;
        }

        this._mascotWinkActive = true;
        this._mascotWinkStartUs = GLib.get_monotonic_time();
        this._mascotWinkAmount = 0;
        this._mascotWinkCallback = onAfterClose;
        this._mascotBlinkScale = 1;
        this._mascotBlinkState = 0;
        this._voiceLevelTarget = 0;
        this._startMascotTracking();
        this._spotlightMascot?.queue_repaint();
    }

    _cancelMascotWink() {
        this._mascotWinkActive = false;
        this._mascotWinkStartUs = 0;
        this._mascotWinkAmount = 0;
        this._mascotWinkCallback = null;
    }

    _startMascotTracking() {
        if (this._mascotTrackId || (!this._mascot && !this._spotlightMascot))
            return;

        this._mascotBlinkScale = 1;
        this._mascotBlinkState = 0;
        this._mascotNextBlinkUs =
            GLib.get_monotonic_time() + (2800 + Math.round(Math.random() * 3200)) * 1000;

        this._mascotTrackId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            MASCOT_TRACK_INTERVAL_MS,
            () => {
                const activeMascot = this._mascotSpotlightActive
                    ? this._spotlightMascot
                    : this._activePage === PAGE_CLOCK
                        ? this._mascot
                        : null;
                if (!this._isExpanded || !activeMascot) {
                    this._mascotTrackId = null;
                    return GLib.SOURCE_REMOVE;
                }

                const scaleFactor = this._themeContext?.scale_factor ?? 1;
                let targetX = 0;
                let targetY = 0;

                if (!this._mascotWinkActive) {
                    const [mx, my] = activeMascot.get_transformed_position();
                    const mw = activeMascot.get_width();
                    const mh = activeMascot.get_height();

                    if (mw > 0 && mh > 0) {
                        const [px, py] = global.get_pointer();
                        const dx = px - (mx + mw / 2);
                        const dy = py - (my + mh / 2);
                        const dist = Math.hypot(dx, dy);
                        if (dist > 0.5) {
                            const strength = Math.min(1, dist / (110 * scaleFactor));
                            targetX = (dx / dist) * strength;
                            targetY = (dy / dist) * strength;
                        }
                    }
                }

                const prevX = this._mascotEyeX;
                const prevY = this._mascotEyeY;
                const prevBlink = this._mascotBlinkScale;
                const prevWink = this._mascotWinkAmount;

                const eyeLerp = this._mascotWinkActive ? 0.5 : 0.28;
                this._mascotEyeX += (targetX - this._mascotEyeX) * eyeLerp;
                this._mascotEyeY += (targetY - this._mascotEyeY) * eyeLerp;

                const nowUs = GLib.get_monotonic_time();

                if (this._mascotWinkActive) {
                    this._mascotBlinkScale = 1;
                    this._mascotBlinkState = 0;
                    const p = (nowUs - this._mascotWinkStartUs) / (MASCOT_WINK_DURATION_MS * 1000);
                    if (p >= 1.0) {
                        const cb = this._mascotWinkCallback;
                        this._cancelMascotWink();
                        this.setMascotSpotlight(false);
                        cb?.();
                        return GLib.SOURCE_REMOVE;
                    } else if (p < 0.24) {
                        this._mascotWinkAmount = 0;
                    } else if (p < 0.44) {
                        this._mascotWinkAmount = (p - 0.24) / 0.2;
                    } else if (p < 0.76) {
                        this._mascotWinkAmount = 1;
                    } else if (p < 0.96) {
                        this._mascotWinkAmount = 1 - (p - 0.76) / 0.2;
                    } else {
                        this._mascotWinkAmount = 0;
                    }
                } else {
                    // Occasional gentle blink
                    if (this._mascotBlinkState === 0 && nowUs >= this._mascotNextBlinkUs) {
                        this._mascotBlinkState = 1;
                    } else if (this._mascotBlinkState === 1) {
                        this._mascotBlinkScale = Math.max(0.14, this._mascotBlinkScale - 0.32);
                        if (this._mascotBlinkScale <= 0.14)
                            this._mascotBlinkState = 2;
                    } else if (this._mascotBlinkState === 2) {
                        this._mascotBlinkScale = Math.min(1, this._mascotBlinkScale + 0.28);
                        if (this._mascotBlinkScale >= 1) {
                            this._mascotBlinkScale = 1;
                            this._mascotBlinkState = 0;
                            this._mascotNextBlinkUs =
                                nowUs + (3400 + Math.round(Math.random() * 3600)) * 1000;
                        }
                    }
                }

                let glowAnimated = false;
                if (this._mascotSpotlightActive) {
                    const prevVoice = this._voiceLevel;
                    this._voiceLevel += (this._voiceLevelTarget - this._voiceLevel) * 0.32;
                    if (Math.abs(this._voiceLevel - prevVoice) > 0.002)
                        glowAnimated = true;

                    if (this._getAnimationDuration(200) > 0) {
                        this._mascotGlowPhase = (this._mascotGlowPhase + 0.045) % (2 * Math.PI);
                        glowAnimated = true;
                    }
                }

                if (
                    glowAnimated ||
                    Math.abs(this._mascotEyeX - prevX) > 0.002 ||
                    Math.abs(this._mascotEyeY - prevY) > 0.002 ||
                    Math.abs(this._mascotBlinkScale - prevBlink) > 0.002 ||
                    Math.abs(this._mascotWinkAmount - prevWink) > 0.002
                ) {
                    activeMascot.queue_repaint();
                }

                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _stopMascotTracking() {
        if (this._mascotTrackId) {
            GLib.Source.remove(this._mascotTrackId);
            this._mascotTrackId = null;
        }
        this._mascotBlinkScale = 1;
        this._mascotBlinkState = 0;
        this._mascotGlowPhase = 0;
    }

    _drawMascot(area) {
        const cr = area.get_context();

        try {
            const [width, height] = area.get_surface_size();
            if (width <= 0 || height <= 0)
                return;

            this._drawMascotOnContext(cr, width, height, 1.0, {glow: false});
        } finally {
            cr.$dispose();
        }
    }

    _drawSpotlightMascot(area) {
        const cr = area.get_context();

        try {
            const [width, height] = area.get_surface_size();
            if (width <= 0 || height <= 0)
                return;

            const baseScale = this._themeContext?.scale_factor ?? 1;
            const pulse =
                this._getAnimationDuration(200) > 0
                    ? 0.91 + 0.09 * Math.sin(this._mascotGlowPhase)
                    : 1.0;
            const voiceBoost = this._voiceLevel * 0.42;
            const purpleTint =
                this._voiceLevel > 0.005
                    ? Math.min(1, Math.pow(this._voiceLevel, 0.7) * 1.15)
                    : 0;
            const centerYOffset = this._voiceStatusVisible ? -8 * baseScale : 0;

            this._drawMascotOnContext(cr, width, height, MASCOT_SPOTLIGHT_SCALE, {
                glow: true,
                glowIntensity: Math.min(1.45, pulse + voiceBoost),
                purpleTint,
                centerYOffset,
            });
        } finally {
            cr.$dispose();
        }
    }

    _drawMascotOnContext(
        cr,
        width,
        height,
        mascotScale,
        {glow = false, glowIntensity = 1.0, purpleTint = 0, centerYOffset = 0} = {}
    ) {
        const baseScale = this._themeContext?.scale_factor ?? 1;
        if (width <= 4 * baseScale || height <= 4 * baseScale)
            return;

        const s = baseScale * mascotScale;
        const cx = width / 2;
        const cy = height / 2 + centerYOffset;
        const shape = this._mascotShape ?? 'rectangle';

        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        let eyeCenterYOffset = 0;
        let eyeW = 5.0 * s;
        let baseEyeH = 9.5 * s;
        let eyeSpacing = 6.5 * s;
        let maxOffsetX = 5.5 * s;
        let maxOffsetY = 3.8 * s;

        let paintShape;

        if (shape === 'square') {
            const side = Math.min(32 * s, width - 2 * s, height - 2 * s);
            paintShape = op => {
                drawRoundedRect(cr, cx - side / 2, cy - side / 2, side, side, 9 * s);
                op(cr);
            };

            eyeW = 4.8 * s;
            baseEyeH = 9.2 * s;
            eyeSpacing = 5.8 * s;
            maxOffsetX = 4.2 * s;
            maxOffsetY = 4.5 * s;
        } else if (shape === 'circle') {
            const r = Math.min(16 * s, width / 2 - s, height / 2 - s);
            paintShape = op => {
                cr.newPath();
                cr.arc(cx, cy, r, 0, 2 * Math.PI);
                op(cr);
            };

            eyeW = 4.8 * s;
            baseEyeH = 9.0 * s;
            eyeSpacing = 5.6 * s;
            maxOffsetX = 3.8 * s;
            maxOffsetY = 4.0 * s;
        } else if (shape === 'star') {
            const outerR = Math.min(18.0 * s, width / 2 - s, height / 2 - s);
            const innerR = outerR * 0.58;
            const pts = [];
            for (let i = 0; i < 10; i++) {
                const angle = -Math.PI / 2 + (i * Math.PI) / 5;
                const r = i % 2 === 0 ? outerR : innerR;
                pts.push([cx + Math.cos(angle) * r, cy + Math.sin(angle) * r + 1.0 * s]);
            }
            paintShape = op => {
                drawRoundedPolygon(cr, pts, 4.4 * s);
                op(cr);
            };

            eyeCenterYOffset = 1.0 * s;
            eyeW = 4.0 * s;
            baseEyeH = 7.2 * s;
            eyeSpacing = 4.4 * s;
            maxOffsetX = 2.4 * s;
            maxOffsetY = 2.4 * s;
        } else if (shape === 'hexagon') {
            const r = Math.min(16.8 * s, width / 2 - s, height / 2 - s);
            const pts = [];
            for (let i = 0; i < 6; i++) {
                const angle = (i * Math.PI) / 3;
                pts.push([cx + Math.cos(angle) * r, cy + Math.sin(angle) * r]);
            }
            paintShape = op => {
                drawRoundedPolygon(cr, pts, 5.2 * s);
                op(cr);
            };

            eyeW = 4.6 * s;
            baseEyeH = 8.8 * s;
            eyeSpacing = 5.4 * s;
            maxOffsetX = 3.5 * s;
            maxOffsetY = 3.5 * s;
        } else if (shape === 'cloud') {
            // Soft puffy cloud made of smooth circles + rounded base
            const baseW = Math.min(37 * s, width - 2 * s);
            const baseH = 14 * s;
            paintShape = op => {
                drawRoundedRect(cr, cx - baseW / 2, cy - 1 * s, baseW, baseH, 7 * s);
                op(cr);

                cr.newPath();
                cr.arc(cx - 10.5 * s, cy - 1.5 * s, 8.2 * s, 0, 2 * Math.PI);
                op(cr);

                cr.newPath();
                cr.arc(cx - 0.5 * s, cy - 5.5 * s, 10.2 * s, 0, 2 * Math.PI);
                op(cr);

                cr.newPath();
                cr.arc(cx + 10.2 * s, cy - 1.0 * s, 7.8 * s, 0, 2 * Math.PI);
                op(cr);
            };

            eyeCenterYOffset = 1.8 * s;
            eyeW = 4.6 * s;
            baseEyeH = 8.4 * s;
            eyeSpacing = 5.8 * s;
            maxOffsetX = 4.4 * s;
            maxOffsetY = 3.0 * s;
        } else if (shape === 'tooth') {
            // Cute smooth rounded molar tooth (pure cubic Beziers, zero sharp corners)
            const tx = x => cx + x * s;
            const ty = y => cy + y * s;
            paintShape = op => {
                cr.newPath();
                cr.moveTo(tx(0), ty(-11.5));
                // Right crown lobe -> right cheek -> right rounded root
                cr.curveTo(tx(4.5), ty(-16.5), tx(13.5), ty(-16.0), tx(14.2), ty(-7.0));
                cr.curveTo(tx(14.6), ty(0.5), tx(12.2), ty(6.5), tx(11.2), ty(11.8));
                cr.curveTo(tx(10.5), ty(15.8), tx(6.2), ty(16.4), tx(4.4), ty(13.0));
                // Smooth arch between roots
                cr.curveTo(tx(2.4), ty(9.2), tx(1.5), ty(7.6), tx(0), ty(7.6));
                cr.curveTo(tx(-1.5), ty(7.6), tx(-2.4), ty(9.2), tx(-4.4), ty(13.0));
                // Left rounded root -> left cheek -> left crown lobe
                cr.curveTo(tx(-6.2), ty(16.4), tx(-10.5), ty(15.8), tx(-11.2), ty(11.8));
                cr.curveTo(tx(-12.2), ty(6.5), tx(-14.6), ty(0.5), tx(-14.2), ty(-7.0));
                cr.curveTo(tx(-13.5), ty(-16.0), tx(-4.5), ty(-16.5), tx(0), ty(-11.5));
                cr.closePath();
                op(cr);
            };

            eyeCenterYOffset = -3.4 * s;
            eyeW = 4.3 * s;
            baseEyeH = 8.0 * s;
            eyeSpacing = 5.1 * s;
            maxOffsetX = 3.2 * s;
            maxOffsetY = 2.8 * s;
        } else {
            // Default: horizontal rounded rectangle
            const bodyW = Math.min(40 * s, width - 2 * s);
            const bodyH = Math.min(26 * s, height - 2 * s);
            const bodyR = Math.min(9 * s, bodyH * 0.36);
            paintShape = op => {
                drawRoundedRect(cr, cx - bodyW / 2, cy - bodyH / 2, bodyW, bodyH, bodyR);
                op(cr);
            };
        }

        if (glow) {
            const palette = GLOW_COLOR_MAP[this._assistantGlowColor] ?? GLOW_COLOR_MAP.blue;
            const [br, bg, bb] = palette.base;
            const [vr, vg, vb] = palette.voice;
            const t = Math.max(0, Math.min(1, purpleTint));
            const mix = (a, b) => a + (b - a) * t;
            const crR = mix(br, vr);
            const crG = mix(bg, vg);
            const crB = mix(bb, vb);
            const glowRadius = Math.min(width * 0.45, height * 0.47);
            const glowCy = cy + (shape === 'cloud' ? -1.5 * s : 0);

            if (glowRadius > 1) {
                const grad = new Cairo.RadialGradient(
                    cx,
                    glowCy,
                    Math.max(0.5, glowRadius * 0.12),
                    cx,
                    glowCy,
                    glowRadius
                );
                grad.addColorStopRGBA(0.0, crR, crG, crB, 0.48 * glowIntensity);
                grad.addColorStopRGBA(0.38, crR * 0.84, crG * 0.84, crB * 0.96, 0.26 * glowIntensity);
                grad.addColorStopRGBA(0.72, crR * 0.62, crG * 0.62, crB * 0.88, 0.08 * glowIntensity);
                grad.addColorStopRGBA(1.0, crR * 0.48, crG * 0.48, crB * 0.82, 0.0);

                cr.save();
                if (shape === 'rectangle' || shape === 'cloud') {
                    cr.translate(cx, glowCy);
                    cr.scale(1.22, 1.0);
                    cr.translate(-cx, -glowCy);
                }
                cr.setSource(grad);
                cr.newPath();
                cr.arc(cx, glowCy, glowRadius, 0, 2 * Math.PI);
                cr.fill();
                cr.restore();
            }

            // Layered shape-conforming outer halo
            const haloLayers = [
                {width: 28, lift: 0.0, a: 0.055},
                {width: 21, lift: 0.08, a: 0.08},
                {width: 15, lift: 0.16, a: 0.12},
                {width: 10, lift: 0.26, a: 0.18},
                {width: 6, lift: 0.38, a: 0.28},
                {width: 3, lift: 0.54, a: 0.45},
            ];
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setLineJoin(Cairo.LineJoin.ROUND);
            for (const layer of haloLayers) {
                cr.setLineWidth(layer.width * baseScale);
                cr.setSourceRGBA(
                    crR + (1 - crR) * layer.lift,
                    crG + (1 - crG) * layer.lift,
                    crB + (1 - crB) * layer.lift,
                    layer.a * glowIntensity
                );
                paintShape(c => c.stroke());
            }
        }

        // Mascot body on top of glow (uses selected mascot colour)
        const [mr, mg, mb] = MASCOT_COLOR_MAP[this._mascotColor] ?? MASCOT_COLOR_MAP.white;
        cr.setSourceRGBA(mr, mg, mb, glow ? 0.99 : 0.96);
        paintShape(c => c.fill());

        // Two crisp black rectangular eyes that smoothly track the cursor (or wink on command)
        const eyeH = Math.max(1.5 * s, baseEyeH * this._mascotBlinkScale);
        const eyeR = Math.min(1.5 * s, eyeW * 0.3, eyeH * 0.45);
        const ex = cx + this._mascotEyeX * maxOffsetX;
        const ey = cy + eyeCenterYOffset + this._mascotEyeY * maxOffsetY;

        cr.setSourceRGBA(0, 0, 0, 1);
        // Left eye
        drawRoundedRect(cr, ex - eyeSpacing - eyeW / 2, ey - eyeH / 2, eyeW, eyeH, eyeR);
        cr.fill();

        // Right eye (smooth playful wink when confirming a voice command)
        const wink = glow ? Math.max(0, Math.min(1, this._mascotWinkAmount)) : 0;
        const rx = ex + eyeSpacing;
        if (wink <= 0.001) {
            drawRoundedRect(cr, rx - eyeW / 2, ey - eyeH / 2, eyeW, eyeH, eyeR);
            cr.fill();
        } else {
            const barThickness = Math.max(1.9 * s, eyeW * 0.46);
            if (wink <= 0.55) {
                const k = wink / 0.55;
                const wEyeH = baseEyeH + (barThickness - baseEyeH) * k;
                const wEyeW = eyeW * (1 + 0.25 * k);
                const wEyeR = Math.min(1.5 * s, wEyeW * 0.3, wEyeH * 0.5);
                drawRoundedRect(cr, rx - wEyeW / 2, ey - wEyeH / 2, wEyeW, wEyeH, wEyeR);
                cr.fill();
            } else {
                const arch = (wink - 0.55) / 0.45;
                const halfSpan = (eyeW * (1.25 + 0.25 * arch)) / 2;
                const bow = baseEyeH * 0.28 * arch;
                const endY = ey + bow * 0.35;
                const ctrlY = ey - bow;

                cr.newPath();
                cr.moveTo(rx - halfSpan, endY);
                // Cubic equivalent of quadratic curve (left -> (rx, ctrlY) -> right)
                const cp1x = rx - halfSpan + (halfSpan * 2) / 3;
                const cp1y = endY + ((ctrlY - endY) * 2) / 3;
                const cp2x = rx + halfSpan - (halfSpan * 2) / 3;
                const cp2y = endY + ((ctrlY - endY) * 2) / 3;
                cr.curveTo(cp1x, cp1y, cp2x, cp2y, rx + halfSpan, endY);
                cr.setLineCap(Cairo.LineCap.ROUND);
                cr.setLineWidth(barThickness);
                cr.stroke();
            }
        }
    }

    _buildStatsView() {
        this._statsView = new St.BoxLayout({
            style_class: 'linotch-stats-view',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            visible: false,
            opacity: 0,
        });

        this._statsRow = new St.BoxLayout({
            style_class: 'linotch-stats-row',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._statWidgets = {};

        for (const item of STAT_ITEMS) {
            const col = new St.BoxLayout({
                style_class: 'linotch-stat-item',
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });

            const entry = {
                key: item.key,
                color: item.color,
                percent: null,
                ring: null,
                label: null,
                repaintId: null,
            };

            const ring = new St.DrawingArea({
                style_class: 'linotch-stat-ring',
                reactive: false,
                can_focus: false,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            entry.ring = ring;
            entry.repaintId = ring.connect('repaint', area => this._drawStatRing(area, entry));

            const pctLabel = new St.Label({
                style_class: 'linotch-stat-percent',
                text: '--',
                x_align: Clutter.ActorAlign.CENTER,
            });
            pctLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            entry.label = pctLabel;

            col.add_child(ring);
            col.add_child(pctLabel);
            this._statsRow.add_child(col);
            this._statWidgets[item.key] = entry;
        }

        this._statsView.add_child(this._statsRow);
    }

    _buildClipboardView() {
        this._clipboardView = new St.BoxLayout({
            style_class: 'linotch-clipboard-view',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            visible: false,
            opacity: 0,
        });

        this._clipboardRow = new St.BoxLayout({
            style_class: 'linotch-clipboard-row',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._clipboardView.add_child(this._clipboardRow);
        this._onClipboardChanged([]);
    }

    _buildPomodoroView() {
        this._pomodoroView = new St.BoxLayout({
            style_class: 'linotch-pomodoro-view',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            visible: false,
            opacity: 0,
        });

        this._pomodoroRow = new St.BoxLayout({
            style_class: 'linotch-pomodoro-row',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._pomodoroRing = new St.DrawingArea({
            style_class: 'linotch-pomo-ring',
            reactive: false,
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._pomodoroRingRepaintId = this._pomodoroRing.connect('repaint', area =>
            this._drawPomodoroRing(area)
        );

        const timeCol = new St.BoxLayout({
            style_class: 'linotch-pomo-time-col',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._pomodoroTimeLabel = new St.Label({
            style_class: 'linotch-pomo-time',
            text: '25:00',
            x_align: Clutter.ActorAlign.START,
        });
        this._pomodoroTimeLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        this._pomodoroPhaseLabel = new St.Label({
            style_class: 'linotch-pomo-phase-label',
            text: 'Focus',
        });
        this._pomodoroPhaseBtn = new St.Button({
            style_class: 'linotch-pomo-phase-btn',
            reactive: true,
            can_focus: false,
            x_align: Clutter.ActorAlign.START,
            child: this._pomodoroPhaseLabel,
        });
        this._pomodoroPhaseBtn.connect('clicked', () => {
            this._extension?._pomodoroTimer?.cyclePhase();
        });

        timeCol.add_child(this._pomodoroTimeLabel);
        timeCol.add_child(this._pomodoroPhaseBtn);

        const controls = new St.BoxLayout({
            style_class: 'linotch-pomo-controls',
            orientation: Clutter.Orientation.HORIZONTAL,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._pomodoroPlayIcon = new St.Icon({
            icon_name: 'media-playback-start-symbolic',
            icon_size: 14,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._pomodoroPlayBtn = new St.Button({
            style_class: 'linotch-pomo-btn linotch-pomo-play-btn',
            reactive: true,
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
            child: this._pomodoroPlayIcon,
        });
        this._pomodoroPlayBtn.connect('clicked', () => {
            this._extension?._pomodoroTimer?.toggle();
        });

        const resetBtn = new St.Button({
            style_class: 'linotch-pomo-btn',
            reactive: true,
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'view-refresh-symbolic',
                icon_size: 13,
            }),
        });
        resetBtn.connect('clicked', () => {
            this._extension?._pomodoroTimer?.reset();
        });

        const skipBtn = new St.Button({
            style_class: 'linotch-pomo-btn',
            reactive: true,
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'media-skip-forward-symbolic',
                icon_size: 13,
            }),
        });
        skipBtn.connect('clicked', () => {
            this._extension?._pomodoroTimer?.nextPhase();
        });

        controls.add_child(this._pomodoroPlayBtn);
        controls.add_child(resetBtn);
        controls.add_child(skipBtn);

        this._pomodoroRow.add_child(this._pomodoroRing);
        this._pomodoroRow.add_child(timeCol);
        this._pomodoroRow.add_child(controls);
        this._pomodoroView.add_child(this._pomodoroRow);
    }

    _onPomodoroUpdated(state) {
        this._pomodoroState = state;
        if (!this._pomodoroTimeLabel || !state)
            return;

        this._pomodoroTimeLabel.set_text(state.formatted);
        this._pomodoroPhaseLabel.set_text(state.label);
        this._pomodoroPhaseLabel.set_style(`color: ${state.color};`);
        this._pomodoroPlayIcon.icon_name = state.running
            ? 'media-playback-pause-symbolic'
            : 'media-playback-start-symbolic';

        const [r, g, b] = hexToRgb(state.color);
        const rInt = Math.round(r * 255);
        const gInt = Math.round(g * 255);
        const bInt = Math.round(b * 255);
        this._pomodoroPlayBtn.set_style(
            `background-color: rgba(${rInt}, ${gInt}, ${bInt}, ${state.running ? 0.34 : 0.24}); border-color: rgba(${rInt}, ${gInt}, ${bInt}, 0.55);`
        );
        this._pomodoroRing?.queue_repaint();
    }

    _drawPomodoroRing(area) {
        const cr = area.get_context();

        try {
            const [width, height] = area.get_surface_size();
            if (width <= 0 || height <= 0)
                return;

            const state = this._pomodoroState ?? {
                progress: 0,
                color: '#ff453a',
                completedFocus: 0,
                cyclesBeforeLong: 4,
            };

            const scaleFactor = this._themeContext?.scale_factor ?? 1;
            const cx = width / 2;
            const cy = height / 2;
            const ringWidth = Math.max(2, 3.6 * scaleFactor);
            const radius = Math.min(width, height) / 2 - ringWidth / 2 - 2 * scaleFactor;

            cr.setOperator(Cairo.Operator.CLEAR);
            cr.paint();
            cr.setOperator(Cairo.Operator.OVER);

            // Track ring
            cr.newPath();
            cr.arc(cx, cy, radius, 0, 2 * Math.PI);
            cr.setLineWidth(ringWidth);
            cr.setSourceRGBA(1, 1, 1, 0.14);
            cr.stroke();

            // Remaining fraction arc (full when fresh, drains smoothly as timer runs)
            const remainingFrac = Math.max(0, Math.min(1, 1 - state.progress));
            if (remainingFrac > 0) {
                const startAngle = -Math.PI / 2;
                const endAngle = startAngle + 2 * Math.PI * remainingFrac;
                const [r, g, b] = hexToRgb(state.color);

                cr.newPath();
                cr.arc(cx, cy, radius, startAngle, endAngle);
                cr.setLineWidth(ringWidth);
                cr.setLineCap(Cairo.LineCap.ROUND);
                cr.setSourceRGBA(r, g, b, 1);
                cr.stroke();
            }

            // Inner 4-dot cycle progress indicator
            const count = state.cyclesBeforeLong ?? 4;
            const completed = state.completedFocus ?? 0;
            const dotR = 2 * scaleFactor;
            const gap = 6.5 * scaleFactor;
            const totalW = (count - 1) * gap;
            const startX = cx - totalW / 2;
            const [r, g, b] = hexToRgb(state.color);

            for (let i = 0; i < count; i++) {
                cr.newPath();
                cr.arc(startX + i * gap, cy, dotR, 0, 2 * Math.PI);
                if (i < completed)
                    cr.setSourceRGBA(r, g, b, 0.95);
                else
                    cr.setSourceRGBA(1, 1, 1, 0.25);
                cr.fill();
            }
        } finally {
            cr.$dispose();
        }
    }

    _buildNotificationsView() {
        this._notifsView = new St.BoxLayout({
            style_class: 'linotch-notifs-view',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            visible: false,
            opacity: 0,
        });

        this._notifsRow = new St.BoxLayout({
            style_class: 'linotch-notifs-row',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._notifsView.add_child(this._notifsRow);
        this._onNotificationHistoryChanged([]);
    }

    _onNotificationHistoryChanged(items) {
        this._notifHistory = items ?? [];
        if (this._notifIndex >= this._notifHistory.length)
            this._notifIndex = Math.max(0, this._notifHistory.length - 1);

        this._updateHeaderBadge();

        if (this._notifsDot) {
            if (this._notifHistory.length > 0)
                this._notifsDot.add_style_class_name('linotch-dot-has-items');
            else
                this._notifsDot.remove_style_class_name('linotch-dot-has-items');
        }

        this._renderNotificationsView();
    }

    _renderNotificationsView() {
        if (!this._notifsRow)
            return;

        this._notifsRow.destroy_all_children();

        if (this._notifHistory.length === 0) {
            const emptyBox = new St.BoxLayout({
                style_class: 'linotch-view-empty',
                orientation: Clutter.Orientation.HORIZONTAL,
                x_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });

            emptyBox.add_child(
                new St.Icon({
                    style_class: 'linotch-view-empty-icon',
                    icon_name: 'preferences-system-notifications-symbolic',
                    icon_size: 16,
                    y_align: Clutter.ActorAlign.CENTER,
                })
            );
            emptyBox.add_child(
                new St.Label({
                    style_class: 'linotch-view-empty-label',
                    text: 'No notifications',
                    y_align: Clutter.ActorAlign.CENTER,
                })
            );

            this._notifsRow.add_child(emptyBox);
            return;
        }

        const item = this._notifHistory[this._notifIndex] ?? this._notifHistory[0];

        // Clickable notification card (opens app)
        const cardInner = new St.BoxLayout({
            style_class: 'linotch-notif-card-inner',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const iconWidget = new St.Icon({
            style_class: 'linotch-notif-card-icon',
            icon_size: 30,
            y_align: Clutter.ActorAlign.CENTER,
        });
        if (item.gicon)
            iconWidget.gicon = item.gicon;
        else
            iconWidget.icon_name = item.iconName ?? 'preferences-system-notifications-symbolic';

        const textCol = new St.BoxLayout({
            style_class: 'linotch-notif-card-text-col',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const topLine = new St.BoxLayout({
            style_class: 'linotch-notif-card-top',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
        });

        const nameLabel = new St.Label({
            style_class: 'linotch-notif-card-name',
            text: item.appName ?? 'Notification',
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
        });
        nameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        const ageLabel = new St.Label({
            style_class: 'linotch-notif-card-age',
            text: formatRelativeAge(item.timestampSec),
            x_align: Clutter.ActorAlign.END,
        });

        topLine.add_child(nameLabel);
        topLine.add_child(ageLabel);
        textCol.add_child(topLine);

        if (item.text) {
            const bodyLabel = new St.Label({
                style_class: 'linotch-notif-card-body',
                text: item.text,
                x_align: Clutter.ActorAlign.START,
            });
            bodyLabel.clutter_text.single_line_mode = false;
            bodyLabel.clutter_text.line_wrap = true;
            bodyLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            bodyLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            textCol.add_child(bodyLabel);
        }

        cardInner.add_child(iconWidget);
        cardInner.add_child(textCol);

        const cardBtn = new St.Button({
            style_class: 'linotch-notif-card',
            reactive: true,
            can_focus: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: cardInner,
        });
        const itemId = item.id;
        cardBtn.connect('clicked', () => {
            this._extension?._notificationMonitor?.activateHistoryItem(itemId);
        });

        // Right-side controls: dismiss, clear, and pager if multiple notifications
        const sideCol = new St.BoxLayout({
            style_class: 'linotch-notif-side-col',
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const topActions = new St.BoxLayout({
            style_class: 'linotch-notif-actions',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_align: Clutter.ActorAlign.END,
        });

        if (this._notifHistory.length > 1) {
            const clearBtn = new St.Button({
                style_class: 'linotch-notif-clear-btn',
                reactive: true,
                can_focus: false,
                label: 'Clear',
            });
            clearBtn.connect('clicked', () => {
                this._extension?._notificationMonitor?.clearHistory();
            });
            topActions.add_child(clearBtn);
        }

        const dismissBtn = new St.Button({
            style_class: 'linotch-notif-icon-btn',
            reactive: true,
            can_focus: false,
            child: new St.Icon({
                icon_name: 'window-close-symbolic',
                icon_size: 11,
            }),
        });
        dismissBtn.connect('clicked', () => {
            this._extension?._notificationMonitor?.removeHistoryItem(itemId);
        });
        topActions.add_child(dismissBtn);
        sideCol.add_child(topActions);

        if (this._notifHistory.length > 1) {
            const pager = new St.BoxLayout({
                style_class: 'linotch-notif-pager',
                orientation: Clutter.Orientation.HORIZONTAL,
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.CENTER,
            });

            const prevBtn = new St.Button({
                style_class: 'linotch-notif-icon-btn',
                reactive: true,
                can_focus: false,
                child: new St.Icon({
                    icon_name: 'go-previous-symbolic',
                    icon_size: 11,
                }),
            });
            prevBtn.connect('clicked', () => {
                const len = this._notifHistory.length;
                if (len > 1) {
                    this._notifIndex = (this._notifIndex - 1 + len) % len;
                    this._renderNotificationsView();
                }
            });

            const countLabel = new St.Label({
                style_class: 'linotch-notif-pager-label',
                text: `${this._notifIndex + 1}/${this._notifHistory.length}`,
                y_align: Clutter.ActorAlign.CENTER,
            });

            const nextBtn = new St.Button({
                style_class: 'linotch-notif-icon-btn',
                reactive: true,
                can_focus: false,
                child: new St.Icon({
                    icon_name: 'go-next-symbolic',
                    icon_size: 11,
                }),
            });
            nextBtn.connect('clicked', () => {
                const len = this._notifHistory.length;
                if (len > 1) {
                    this._notifIndex = (this._notifIndex + 1) % len;
                    this._renderNotificationsView();
                }
            });

            pager.add_child(prevBtn);
            pager.add_child(countLabel);
            pager.add_child(nextBtn);
            sideCol.add_child(pager);
        }

        this._notifsRow.add_child(cardBtn);
        this._notifsRow.add_child(sideCol);
    }

    _buildAudioView() {
        this._audioView = new St.BoxLayout({
            style_class: 'linotch-audio-view',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            visible: false,
            opacity: 0,
        });

        this._audioRow = new St.BoxLayout({
            style_class: 'linotch-audio-row',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._audioEmptyBox = new St.BoxLayout({
            style_class: 'linotch-view-empty',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._audioEmptyBox.add_child(
            new St.Icon({
                style_class: 'linotch-view-empty-icon',
                icon_name: 'audio-x-generic-symbolic',
                icon_size: 16,
                y_align: Clutter.ActorAlign.CENTER,
            })
        );
        this._audioEmptyBox.add_child(
            new St.Label({
                style_class: 'linotch-view-empty-label',
                text: 'No audio playing',
                y_align: Clutter.ActorAlign.CENTER,
            })
        );

        this._audioContentBox = new St.BoxLayout({
            style_class: 'linotch-audio-content',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });

        // Top row: app icon (+ multi-app switch badge), track/tab name, transport buttons
        const topRow = new St.BoxLayout({
            style_class: 'linotch-audio-top',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const appBtnInner = new St.BoxLayout({
            style_class: 'linotch-audio-app-inner',
            orientation: Clutter.Orientation.HORIZONTAL,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._audioAppIcon = new St.Icon({
            style_class: 'linotch-audio-app-icon',
            icon_size: 30,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._audioSwitchBadge = new St.Label({
            style_class: 'linotch-audio-switch-badge',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });

        appBtnInner.add_child(this._audioAppIcon);
        appBtnInner.add_child(this._audioSwitchBadge);

        this._audioAppBtn = new St.Button({
            style_class: 'linotch-audio-app-btn',
            reactive: true,
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
            child: appBtnInner,
        });
        this._audioAppBtn.connect('clicked', () => {
            this._extension?._mediaMonitor?.switchPlayer(1);
        });

        const trackCol = new St.BoxLayout({
            style_class: 'linotch-audio-track-col',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._audioTitleLabel = new St.Label({
            style_class: 'linotch-audio-title',
            x_align: Clutter.ActorAlign.START,
        });
        this._audioTitleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._audioSubLabel = new St.Label({
            style_class: 'linotch-audio-subtitle',
            x_align: Clutter.ActorAlign.START,
        });
        this._audioSubLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        trackCol.add_child(this._audioTitleLabel);
        trackCol.add_child(this._audioSubLabel);

        const transport = new St.BoxLayout({
            style_class: 'linotch-audio-transport',
            orientation: Clutter.Orientation.HORIZONTAL,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._audioPrevBtn = new St.Button({
            style_class: 'linotch-audio-btn',
            reactive: true,
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'media-skip-backward-symbolic',
                icon_size: 13,
            }),
        });
        this._audioPrevBtn.connect('clicked', () => {
            this._extension?._mediaMonitor?.previous();
        });

        this._audioPlayIcon = new St.Icon({
            icon_name: 'media-playback-start-symbolic',
            icon_size: 14,
        });
        this._audioPlayBtn = new St.Button({
            style_class: 'linotch-audio-btn linotch-audio-play-btn',
            reactive: true,
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
            child: this._audioPlayIcon,
        });
        this._audioPlayBtn.connect('clicked', () => {
            this._extension?._mediaMonitor?.playPause();
        });

        this._audioNextBtn = new St.Button({
            style_class: 'linotch-audio-btn',
            reactive: true,
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'media-skip-forward-symbolic',
                icon_size: 13,
            }),
        });
        this._audioNextBtn.connect('clicked', () => {
            this._extension?._mediaMonitor?.next();
        });

        transport.add_child(this._audioPrevBtn);
        transport.add_child(this._audioPlayBtn);
        transport.add_child(this._audioNextBtn);

        topRow.add_child(this._audioAppBtn);
        topRow.add_child(trackCol);
        topRow.add_child(transport);

        // Bottom row: audio track progress / seek bar
        const barRow = new St.BoxLayout({
            style_class: 'linotch-audio-bar-row',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._audioPosLabel = new St.Label({
            style_class: 'linotch-audio-time',
            text: '0:00',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._audioPosLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        this._audioBar = new St.DrawingArea({
            style_class: 'linotch-audio-bar',
            reactive: true,
            can_focus: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._audioBarRepaintId = this._audioBar.connect('repaint', area =>
            this._drawAudioTrackBar(area)
        );
        this._audioBarClickId = this._audioBar.connect('button-release-event', (actor, event) => {
            if (!this._mediaState?.active?.canSeek)
                return Clutter.EVENT_PROPAGATE;
            const [stageX, stageY] = event.get_coords();
            const [ok, localX] = actor.transform_stage_point(stageX, stageY);
            const width = actor.get_width();
            if (ok && width > 0) {
                const ratio = Math.max(0, Math.min(1, localX / width));
                this._extension?._mediaMonitor?.seekToFraction(ratio);
            }
            return Clutter.EVENT_STOP;
        });

        this._audioDurLabel = new St.Label({
            style_class: 'linotch-audio-time',
            text: '0:00',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._audioDurLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        barRow.add_child(this._audioPosLabel);
        barRow.add_child(this._audioBar);
        barRow.add_child(this._audioDurLabel);

        this._audioContentBox.add_child(topRow);
        this._audioContentBox.add_child(barRow);

        this._audioRow.add_child(this._audioEmptyBox);
        this._audioRow.add_child(this._audioContentBox);
        this._audioView.add_child(this._audioRow);
    }

    _onMediaUpdated(state) {
        this._mediaState = state;
        if (!this._audioContentBox || !this._audioEmptyBox)
            return;

        if (!state || !state.hasPlayers || !state.active) {
            this._audioContentBox.hide();
            this._audioEmptyBox.show();
            return;
        }

        const p = state.active;
        this._audioEmptyBox.hide();
        this._audioContentBox.show();

        if (p.gicon) {
            this._audioAppIcon.icon_name = null;
            this._audioAppIcon.gicon = p.gicon;
        } else {
            this._audioAppIcon.gicon = null;
            this._audioAppIcon.icon_name = p.iconName ?? 'audio-x-generic-symbolic';
        }

        if (state.playerCount > 1) {
            this._audioSwitchBadge.set_text(`${state.activeIndex + 1}/${state.playerCount}`);
            this._audioSwitchBadge.show();
            this._audioAppBtn.add_style_class_name('linotch-audio-app-switchable');
        } else {
            this._audioSwitchBadge.hide();
            this._audioAppBtn.remove_style_class_name('linotch-audio-app-switchable');
        }

        const displayTitle = p.title || p.appName || 'Playing';
        this._audioTitleLabel.set_text(displayTitle);

        const subtitle = p.artist
            ? `${p.artist} · ${p.appName}`
            : p.appName;
        this._audioSubLabel.set_text(subtitle);
        this._audioSubLabel.visible = Boolean(subtitle && subtitle !== displayTitle);

        this._audioPlayIcon.icon_name = p.isPlaying
            ? 'media-playback-pause-symbolic'
            : 'media-playback-start-symbolic';

        const hasLength = p.lengthUs > 0;
        this._audioPosLabel.visible = hasLength;
        this._audioDurLabel.visible = hasLength;
        if (hasLength) {
            this._audioPosLabel.set_text(formatDurationUs(p.positionUs));
            this._audioDurLabel.set_text(formatDurationUs(p.lengthUs));
        }

        this._audioBar?.queue_repaint();
    }

    _drawAudioTrackBar(area) {
        const cr = area.get_context();

        try {
            const [width, height] = area.get_surface_size();
            if (width <= 0 || height <= 0)
                return;

            const scaleFactor = this._themeContext?.scale_factor ?? 1;
            const barHeight = Math.min(height, Math.max(2, Math.round(4 * scaleFactor)));
            const barY = (height - barHeight) / 2;
            const p = this._mediaState?.active;
            const progress = p?.lengthUs > 0 ? Math.max(0, Math.min(1, p.progress)) : 0;

            cr.setOperator(Cairo.Operator.CLEAR);
            cr.paint();
            cr.setOperator(Cairo.Operator.OVER);

            // Track background
            drawRoundedPill(cr, 0, barY, width, barHeight);
            cr.setSourceRGBA(1, 1, 1, 0.2);
            cr.fill();

            // Active progress fill
            const fillWidth = Math.round(width * progress);
            if (fillWidth > 0) {
                drawRoundedPill(
                    cr,
                    0,
                    barY,
                    Math.min(width, Math.max(barHeight, fillWidth)),
                    barHeight
                );
                cr.setSourceRGBA(1, 1, 1, 0.92);
                cr.fill();
            }

            // Subtle playhead knob when track length is known
            if (p?.lengthUs > 0) {
                const knobR = Math.min(height / 2, 4.2 * scaleFactor);
                const knobX = Math.max(knobR, Math.min(width - knobR, width * progress));
                cr.newPath();
                cr.arc(knobX, height / 2, knobR, 0, 2 * Math.PI);
                cr.setSourceRGBA(1, 1, 1, 1);
                cr.fill();
            }
        } finally {
            cr.$dispose();
        }
    }

    _onClipboardChanged(items) {
        if (!this._clipboardRow)
            return;

        this._clipboardRow.destroy_all_children();

        if (!items || items.length === 0) {
            const emptyBox = new St.BoxLayout({
                style_class: 'linotch-clip-empty',
                orientation: Clutter.Orientation.HORIZONTAL,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });

            const emptyIcon = new St.Icon({
                style_class: 'linotch-clip-empty-icon',
                icon_name: 'edit-paste-symbolic',
                icon_size: 16,
                y_align: Clutter.ActorAlign.CENTER,
            });

            const emptyLabel = new St.Label({
                style_class: 'linotch-clip-empty-label',
                text: 'Copy text or images to see recent items',
                y_align: Clutter.ActorAlign.CENTER,
            });

            emptyBox.add_child(emptyIcon);
            emptyBox.add_child(emptyLabel);
            this._clipboardRow.add_child(emptyBox);
            return;
        }

        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            const isFirst = i === 0;
            const cardClass = isFirst
                ? 'linotch-clip-card linotch-clip-card-active'
                : 'linotch-clip-card';

            const btn = new St.Button({
                style_class: cardClass,
                reactive: true,
                can_focus: false,
                y_align: Clutter.ActorAlign.CENTER,
            });

            if (item.type === 'image') {
                btn.add_style_class_name('linotch-clip-card-image');
                if (item.thumbPath) {
                    const thumb = new St.Widget({
                        style_class: 'linotch-clip-image-thumb',
                        x_expand: true,
                        y_expand: true,
                    });
                    const escapedPath = encodeURI(item.thumbPath).replace(/"/g, '%22');
                    thumb.set_style(
                        `background-image: url("file://${escapedPath}"); background-size: cover; background-position: center;`
                    );
                    btn.set_child(thumb);
                } else {
                    const fallbackIcon = new St.Icon({
                        style_class: 'linotch-clip-image-fallback',
                        icon_name: 'image-x-generic-symbolic',
                        icon_size: 22,
                        x_align: Clutter.ActorAlign.CENTER,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    btn.set_child(fallbackIcon);
                }
            } else {
                const textLabel = new St.Label({
                    style_class: 'linotch-clip-text',
                    text: item.preview ?? item.text ?? '',
                    x_align: Clutter.ActorAlign.START,
                    y_align: Clutter.ActorAlign.START,
                });
                textLabel.clutter_text.single_line_mode = false;
                textLabel.clutter_text.line_wrap = true;
                textLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                textLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                btn.set_child(textLabel);
            }

            const itemKey = item.key;
            btn.connect('clicked', () => {
                this._extension?._clipboardMonitor?.selectItem(itemKey);
            });

            this._clipboardRow.add_child(btn);
        }
    }

    _buildDotsRow() {
        this._dotsRow = new St.BoxLayout({
            style_class: 'linotch-dots-row',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            visible: false,
            opacity: 0,
        });

        const clockDotBtn = this._createDotButton(true, () => this._setPage(PAGE_CLOCK));
        const shelfDotBtn = this._createDotButton(false, () => this._setPage(PAGE_SHELF));
        const statsDotBtn = this._createDotButton(false, () => this._setPage(PAGE_STATS));
        const clipDotBtn = this._createDotButton(false, () => this._setPage(PAGE_CLIPBOARD));
        const pomoDotBtn = this._createDotButton(false, () => this._setPage(PAGE_POMODORO));
        const notifsDotBtn = this._createDotButton(false, () => this._setPage(PAGE_NOTIFICATIONS));
        const audioDotBtn = this._createDotButton(false, () => this._setPage(PAGE_AUDIO));

        this._shelfDot = shelfDotBtn.child;
        this._notifsDot = notifsDotBtn.child;
        this._pageDots = [
            clockDotBtn.child,
            shelfDotBtn.child,
            statsDotBtn.child,
            clipDotBtn.child,
            pomoDotBtn.child,
            notifsDotBtn.child,
            audioDotBtn.child,
        ];

        this._dotsRow.add_child(clockDotBtn);
        this._dotsRow.add_child(shelfDotBtn);
        this._dotsRow.add_child(statsDotBtn);
        this._dotsRow.add_child(clipDotBtn);
        this._dotsRow.add_child(pomoDotBtn);
        this._dotsRow.add_child(notifsDotBtn);
        this._dotsRow.add_child(audioDotBtn);
    }

    _updateDots() {
        if (!this._pageDots)
            return;

        for (let i = 0; i < this._pageDots.length; i++) {
            const dot = this._pageDots[i];
            if (i === this._activePage)
                dot.add_style_class_name('linotch-dot-active');
            else
                dot.remove_style_class_name('linotch-dot-active');
        }
    }

    _onStatsUpdated(stats) {
        if (!this._statWidgets)
            return;

        for (const item of STAT_ITEMS) {
            const entry = this._statWidgets[item.key];
            if (!entry)
                continue;

            const pct = stats[item.key];
            entry.percent = typeof pct === 'number' ? pct : null;
            entry.label.set_text(entry.percent !== null ? `${entry.percent}%` : '--');
            entry.ring.queue_repaint();
        }
    }

    _drawStatRing(area, entry) {
        const cr = area.get_context();

        try {
            const [width, height] = area.get_surface_size();
            if (width <= 0 || height <= 0)
                return;

            const scaleFactor = this._themeContext?.scale_factor ?? 1;
            const cx = width / 2;
            const cy = height / 2;
            const ringWidth = Math.max(2, 3.6 * scaleFactor);
            const radius = Math.min(width, height) / 2 - ringWidth / 2 - 2 * scaleFactor;

            cr.setOperator(Cairo.Operator.CLEAR);
            cr.paint();
            cr.setOperator(Cairo.Operator.OVER);

            // Background capacity ring track
            cr.newPath();
            cr.arc(cx, cy, radius, 0, 2 * Math.PI);
            cr.setLineWidth(ringWidth);
            cr.setSourceRGBA(1, 1, 1, 0.14);
            cr.stroke();

            // Active capacity ring arc
            const pct = entry.percent ?? 0;
            if (pct > 0) {
                const fraction = Math.max(0.015, Math.min(1, pct / 100));
                const startAngle = -Math.PI / 2;
                const endAngle = startAngle + 2 * Math.PI * fraction;
                const [r, g, b] = hexToRgb(entry.color);

                cr.newPath();
                cr.arc(cx, cy, radius, startAngle, endAngle);
                cr.setLineWidth(ringWidth);
                cr.setLineCap(Cairo.LineCap.ROUND);
                cr.setSourceRGBA(r, g, b, 1);
                cr.stroke();
            }

            // Centered vector hardware icon
            const iconScale = Math.min(width, height) * 0.21;
            const iconStroke = Math.max(1.2, 1.55 * scaleFactor);

            switch (entry.key) {
            case 'cpu':
                drawCpuIcon(cr, cx, cy, iconScale, iconStroke);
                break;
            case 'ram':
                drawRamIcon(cr, cx, cy, iconScale, iconStroke);
                break;
            case 'ssd':
                drawSsdIcon(cr, cx, cy, iconScale, iconStroke);
                break;
            case 'gpu':
                drawGpuIcon(cr, cx, cy, iconScale, iconStroke);
                break;
            }
        } finally {
            cr.$dispose();
        }
    }

    _createDotButton(active, onClick) {
        const dot = new St.Widget({
            style_class: active ? 'linotch-dot linotch-dot-active' : 'linotch-dot',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const btn = new St.Button({
            style_class: 'linotch-dot-btn',
            reactive: true,
            can_focus: false,
            child: dot,
        });
        btn.connect('clicked', onClick);
        return btn;
    }

    _buildViewHeader() {
        this._viewHeader = new St.BoxLayout({
            style_class: 'linotch-view-header',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            visible: false,
            opacity: 0,
        });

        this._viewHeaderIcon = new St.Icon({
            style_class: 'linotch-view-header-icon',
            icon_name: PAGE_HEADERS[PAGE_CLOCK].icon,
            icon_size: 13,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._viewHeaderTitle = new St.Label({
            style_class: 'linotch-view-header-title',
            text: PAGE_HEADERS[PAGE_CLOCK].title,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._shelfCountBadge = new St.Label({
            style_class: 'linotch-shelf-count-badge',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });

        this._viewHeader.add_child(this._viewHeaderIcon);
        this._viewHeader.add_child(this._viewHeaderTitle);
        this._viewHeader.add_child(this._shelfCountBadge);
    }

    _buildPrivacyOverlay() {
        this._privacyOverlay = new St.DrawingArea({
            style_class: 'linotch-privacy-overlay',
            reactive: false,
            can_focus: false,
            x_expand: true,
            y_expand: false,
            y_align: Clutter.ActorAlign.START,
            visible: false,
        });
        this._privacyOverlay.set_height(this._getSeamHeightPx());
        this._privacyOverlayRepaintId = this._privacyOverlay.connect(
            'repaint',
            area => this._drawPrivacyDots(area)
        );
    }

    setPrivacyState(state) {
        const nextCamera = Boolean(state?.camera);
        const nextMic = Boolean(state?.microphone);
        if (nextCamera === this._cameraActive && nextMic === this._micActive)
            return;

        this._cameraActive = nextCamera;
        this._micActive = nextMic;
        this._syncPrivacyOverlay();
    }

    _isPrivacyOverlayAllowed() {
        return (
            !this._isExpanded &&
            !this._mascotSpotlightActive &&
            !this._appNotifActive &&
            !this._toastVisible
        );
    }

    _syncPrivacyOverlay() {
        if (!this._privacyOverlay)
            return;

        if (this._isExpanded || this._mascotSpotlightActive || this._appNotifActive) {
            this._stopPrivacyPulse();
            this._cameraDotAlpha = 0;
            this._micDotAlpha = 0;
            this._privacyOverlay.hide();
            return;
        }

        const allowed = this._isPrivacyOverlayAllowed();
        const camTarget = allowed && this._cameraActive ? 1 : 0;
        const micTarget = allowed && this._micActive ? 1 : 0;
        const hasAnyActive = camTarget > 0 || micTarget > 0;
        const hasAnyVisible = this._cameraDotAlpha > 0 || this._micDotAlpha > 0;

        if (!hasAnyActive && !hasAnyVisible) {
            this._stopPrivacyPulse();
            this._privacyOverlay.hide();
            return;
        }

        this._privacyOverlay.set_height(this._getSeamHeightPx());
        this._privacyOverlay.show();

        const animate = this._getAnimationDuration(200) > 0;
        if (!animate) {
            this._stopPrivacyPulse();
            this._cameraDotAlpha = camTarget;
            this._micDotAlpha = micTarget;
            this._privacyPulsePhase = 0;
            if (camTarget === 0 && micTarget === 0)
                this._privacyOverlay.hide();
            else
                this._privacyOverlay.queue_repaint();
            return;
        }

        this._privacyOverlay.queue_repaint();
        this._startPrivacyPulse();
    }

    _startPrivacyPulse() {
        if (this._privacyPulseId)
            return;

        this._privacyPulseId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            PRIVACY_PULSE_INTERVAL_MS,
            () => {
                if (!this._privacyOverlay) {
                    this._privacyPulseId = null;
                    return GLib.SOURCE_REMOVE;
                }

                if (this._isExpanded || this._mascotSpotlightActive || this._appNotifActive) {
                    this._cameraDotAlpha = 0;
                    this._micDotAlpha = 0;
                    this._privacyOverlay.hide();
                    this._privacyPulseId = null;
                    return GLib.SOURCE_REMOVE;
                }

                const allowed = this._isPrivacyOverlayAllowed();
                const camTarget = allowed && this._cameraActive ? 1 : 0;
                const micTarget = allowed && this._micActive ? 1 : 0;
                const step = 0.25;

                if (this._cameraDotAlpha < camTarget)
                    this._cameraDotAlpha = Math.min(camTarget, this._cameraDotAlpha + step);
                else if (this._cameraDotAlpha > camTarget)
                    this._cameraDotAlpha = Math.max(camTarget, this._cameraDotAlpha - step);

                if (this._micDotAlpha < micTarget)
                    this._micDotAlpha = Math.min(micTarget, this._micDotAlpha + step);
                else if (this._micDotAlpha > micTarget)
                    this._micDotAlpha = Math.max(micTarget, this._micDotAlpha - step);

                this._privacyPulsePhase = (this._privacyPulsePhase + 0.13) % (Math.PI * 2);

                if (
                    camTarget === 0 &&
                    micTarget === 0 &&
                    this._cameraDotAlpha <= 0 &&
                    this._micDotAlpha <= 0
                ) {
                    this._cameraDotAlpha = 0;
                    this._micDotAlpha = 0;
                    this._privacyOverlay.hide();
                    this._privacyPulseId = null;
                    return GLib.SOURCE_REMOVE;
                }

                this._privacyOverlay.queue_repaint();
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _stopPrivacyPulse() {
        if (this._privacyPulseId) {
            GLib.Source.remove(this._privacyPulseId);
            this._privacyPulseId = null;
        }
    }

    _drawPrivacyDots(area) {
        const cr = area.get_context();

        try {
            const [width, height] = area.get_surface_size();
            if (width <= 0 || height <= 0)
                return;

            cr.setOperator(Cairo.Operator.CLEAR);
            cr.paint();
            cr.setOperator(Cairo.Operator.OVER);

            if (this._cameraDotAlpha <= 0 && this._micDotAlpha <= 0)
                return;

            const scaleFactor = this._themeContext?.scale_factor ?? 1;
            const containerW = this._container?.width > 0 ? this._container.width : width;
            const containerH = this._container?.height > 0 ? this._container.height : height;
            const {rTop} = this._computeNotchRadii(containerW, containerH);

            const dotR = 3.5 * scaleFactor;
            const cy = height / 2;

            let edgeInset;
            if (this._shape === SHAPE_PILL)
                edgeInset = Math.max(height / 2, Math.min(rTop, 20 * scaleFactor));
            else
                edgeInset = rTop + 14 * scaleFactor;

            edgeInset = Math.min(edgeInset, width * 0.25);

            const pulse = 0.5 + 0.5 * Math.sin(this._privacyPulsePhase);

            const drawLiveDot = (cx, rgb, alpha) => {
                if (alpha <= 0)
                    return;

                const [r, g, b] = rgb;
                const haloR = dotR * (2.25 + 0.55 * pulse);

                const grad = new Cairo.RadialGradient(cx, cy, dotR * 0.35, cx, cy, haloR);
                grad.addColorStopRGBA(0.0, r, g, b, (0.44 + 0.22 * pulse) * alpha);
                grad.addColorStopRGBA(0.55, r, g, b, (0.16 + 0.08 * pulse) * alpha);
                grad.addColorStopRGBA(1.0, r, g, b, 0);
                cr.newPath();
                cr.arc(cx, cy, haloR, 0, Math.PI * 2);
                cr.setSource(grad);
                cr.fill();

                cr.newPath();
                cr.arc(cx, cy, dotR, 0, Math.PI * 2);
                cr.setSourceRGBA(r, g, b, alpha);
                cr.fill();

                cr.newPath();
                cr.arc(cx - dotR * 0.26, cy - dotR * 0.26, dotR * 0.34, 0, Math.PI * 2);
                cr.setSourceRGBA(1, 1, 1, 0.32 * alpha);
                cr.fill();
            };

            // Left side: green camera live indicator
            drawLiveDot(edgeInset, PRIVACY_CAMERA_RGB, this._cameraDotAlpha);

            // Right side: orange microphone live indicator
            drawLiveDot(width - edgeInset, PRIVACY_MIC_RGB, this._micDotAlpha);
        } finally {
            cr.$dispose();
        }
    }

    _buildCompactToast() {
        this._toast = new St.BoxLayout({
            style_class: 'linotch-toast',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
            opacity: 0,
        });

        this._toastIcon = new St.Icon({
            style_class: 'linotch-toast-icon',
            icon_size: 15,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._toastLabel = new St.Label({
            style_class: 'linotch-toast-label',
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._toastLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._toastBar = new St.DrawingArea({
            style_class: 'linotch-toast-bar',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._toastBarRepaintId = this._toastBar.connect(
            'repaint',
            area => this._drawToastBar(area)
        );

        this._toastValue = new St.Label({
            style_class: 'linotch-toast-value',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._toastValue.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        this._toast.add_child(this._toastIcon);
        this._toast.add_child(this._toastLabel);
        this._toast.add_child(this._toastBar);
        this._toast.add_child(this._toastValue);
    }

    _showCompactNotification(notification) {
        if (!this._toast || this._isExpanded || this._appNotifActive)
            return;

        const color = notification.color ?? '#ffffff';
        this._toastColor = color;

        if (notification.customIcon) {
            const iconFile = this._extension.dir.get_child('icons').get_child(notification.customIcon);
            this._toastIcon.icon_name = null;
            this._toastIcon.gicon = Gio.FileIcon.new(iconFile);
        } else {
            this._toastIcon.gicon = null;
            this._toastIcon.icon_name = notification.iconName ?? 'dialog-information-symbolic';
        }
        this._toastIcon.set_style(`color: ${color};`);

        const hasLevel = typeof notification.level === 'number';
        if (hasLevel) {
            this._toastLevel = Math.min(1, Math.max(0, notification.level));
            this._toastLabel.hide();
            this._toastBar.show();
            this._toastBar.queue_repaint();
        } else {
            this._toastBar.hide();
            this._toastLabel.set_text(notification.label ?? '');
            this._toastLabel.show();
        }

        this._toastValue.set_text(notification.value ?? '');
        this._toastValue.set_style(`color: ${color};`);

        this._clearToastTimeout();
        this._toast.remove_all_transitions();

        const wasVisible = this._toastVisible;
        this._toastVisible = true;
        this._syncPrivacyOverlay();
        this._toast.show();

        const duration = this._getAnimationDuration(140);
        if (!wasVisible && duration > 0) {
            this._toast.opacity = 0;
            this._toast.ease({
                opacity: 255,
                duration,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            this._toast.opacity = 255;
        }

        this._toastTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            TOAST_DISPLAY_MS,
            () => {
                this._toastTimeoutId = null;
                this._hideCompactToast(true);
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _hideCompactToast(animate) {
        this._clearToastTimeout();

        if (!this._toast || !this._toastVisible)
            return;

        this._toastVisible = false;
        this._syncPrivacyOverlay();
        this._toast.remove_all_transitions();

        const duration = animate ? this._getAnimationDuration(160) : 0;
        if (duration > 0) {
            this._toast.ease({
                opacity: 0,
                duration,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => {
                    if (!this._toastVisible && this._toast)
                        this._toast.hide();
                },
            });
        } else {
            this._toast.opacity = 0;
            this._toast.hide();
        }
    }

    _clearToastTimeout() {
        if (this._toastTimeoutId) {
            GLib.Source.remove(this._toastTimeoutId);
            this._toastTimeoutId = null;
        }
    }

    _buildAppNotifView() {
        this._appNotifView = new St.BoxLayout({
            style_class: 'linotch-app-notif',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
            opacity: 0,
        });

        const iconBox = new St.Bin({
            style_class: 'linotch-app-notif-icon-box',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._appNotifIcon = new St.Icon({
            style_class: 'linotch-app-notif-icon',
            icon_size: 40,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        iconBox.set_child(this._appNotifIcon);

        const textCol = new St.BoxLayout({
            style_class: 'linotch-app-notif-text-col',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._appNotifName = new St.Label({
            style_class: 'linotch-app-notif-name',
            x_align: Clutter.ActorAlign.START,
        });
        this._appNotifName.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._appNotifText = new St.Label({
            style_class: 'linotch-app-notif-body',
            x_align: Clutter.ActorAlign.START,
        });
        this._appNotifText.clutter_text.single_line_mode = false;
        this._appNotifText.clutter_text.line_wrap = true;
        this._appNotifText.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._appNotifText.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        textCol.add_child(this._appNotifName);
        textCol.add_child(this._appNotifText);

        this._appNotifView.add_child(iconBox);
        this._appNotifView.add_child(textCol);
    }

    _onAppNotification(payload) {
        if (!this._appNotifView || !payload)
            return;

        if (this._isExpanded) {
            if (this._pendingAppNotif?.notification) {
                this._extension?._notificationMonitor?.dismissNotification(
                    this._pendingAppNotif.notification
                );
            }
            this._pendingAppNotif = payload;
            this._pendingAppNotifUs = GLib.get_monotonic_time();
            return;
        }

        this._showAppNotification(payload);
    }

    _showAppNotification(payload) {
        if (!this._appNotifView || !payload)
            return;

        if (
            this._currentAppNotif?.notification &&
            this._currentAppNotif.notification !== payload.notification
        ) {
            this._extension?._notificationMonitor?.dismissNotification(
                this._currentAppNotif.notification
            );
        }

        this._currentAppNotif = payload;
        this._hideCompactToast(false);

        if (payload.gicon) {
            this._appNotifIcon.icon_name = null;
            this._appNotifIcon.gicon = payload.gicon;
        } else {
            this._appNotifIcon.gicon = null;
            this._appNotifIcon.icon_name =
                payload.iconName ?? 'preferences-system-notifications-symbolic';
        }

        this._appNotifName.set_text(payload.appName ?? 'Notification');
        const bodyText = payload.text ?? '';
        this._appNotifText.set_text(bodyText);
        this._appNotifText.visible = bodyText.length > 0;

        const wasActive = this._appNotifActive;
        this._appNotifActive = true;
        this._syncPrivacyOverlay();

        if (!wasActive)
            this._updateGeometry(true);

        const scaleFactor = this._themeContext?.scale_factor ?? 1;
        this._appNotifView.remove_all_transitions();
        this._appNotifView.show();

        const duration = this._getAnimationDuration(wasActive ? 140 : 180);
        const delay = wasActive ? 0 : this._getAnimationDuration(50);

        if (duration === 0) {
            this._appNotifView.opacity = 255;
            this._appNotifView.translation_y = 0;
        } else {
            this._appNotifView.opacity = 0;
            this._appNotifView.translation_y = wasActive ? 0 : -6 * scaleFactor;
            this._appNotifView.ease({
                opacity: 255,
                translation_y: 0,
                duration,
                delay,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }

        if (this._container?.hover)
            this._clearAppNotifTimeout();
        else
            this._scheduleAppNotifDismiss(APP_NOTIF_DISPLAY_MS);
    }

    _hideAppNotification(animate, {activate = false, collapse = true} = {}) {
        this._clearAppNotifTimeout();

        const current = this._currentAppNotif;
        this._currentAppNotif = null;

        if (current?.notification) {
            if (activate)
                this._extension?._notificationMonitor?.activateNotification(current.notification);
            else
                this._extension?._notificationMonitor?.dismissNotification(current.notification);
        }

        if (!this._appNotifActive)
            return;

        this._appNotifActive = false;
        this._syncPrivacyOverlay();

        if (this._appNotifView) {
            const scaleFactor = this._themeContext?.scale_factor ?? 1;
            this._appNotifView.remove_all_transitions();
            const duration = animate ? this._getAnimationDuration(110) : 0;

            if (duration > 0) {
                this._appNotifView.ease({
                    opacity: 0,
                    translation_y: -6 * scaleFactor,
                    duration,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    onComplete: () => {
                        if (!this._appNotifActive && this._appNotifView) {
                            this._appNotifView.translation_y = 0;
                            this._appNotifView.hide();
                        }
                    },
                });
            } else {
                this._appNotifView.opacity = 0;
                this._appNotifView.translation_y = 0;
                this._appNotifView.hide();
            }
        }

        if (collapse && !this._isExpanded)
            this._updateGeometry(animate);
    }

    _scheduleAppNotifDismiss(delayMs) {
        this._clearAppNotifTimeout();
        this._appNotifTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            delayMs,
            () => {
                this._appNotifTimeoutId = null;
                if (this._appNotifActive && !this._container?.hover)
                    this._hideAppNotification(true);
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _clearAppNotifTimeout() {
        if (this._appNotifTimeoutId) {
            GLib.Source.remove(this._appNotifTimeoutId);
            this._appNotifTimeoutId = null;
        }
    }

    _onButtonReleaseEvent(event) {
        if (!this._appNotifActive)
            return Clutter.EVENT_PROPAGATE;

        const button = event.get_button();
        if (button === Clutter.BUTTON_PRIMARY)
            this._hideAppNotification(true, {activate: true});
        else
            this._hideAppNotification(true, {activate: false});

        return Clutter.EVENT_STOP;
    }

    _drawToastBar(area) {
        const cr = area.get_context();

        try {
            const [width, height] = area.get_surface_size();
            if (width <= 0 || height <= 0)
                return;

            const scaleFactor = this._themeContext?.scale_factor ?? 1;
            const barHeight = Math.min(height, Math.max(2, Math.round(4 * scaleFactor)));
            const barY = (height - barHeight) / 2;

            cr.setOperator(Cairo.Operator.CLEAR);
            cr.paint();
            cr.setOperator(Cairo.Operator.OVER);

            // Background track
            drawRoundedPill(cr, 0, barY, width, barHeight);
            cr.setSourceRGBA(1, 1, 1, 0.22);
            cr.fill();

            // Active fill
            const fillWidth = Math.round(width * this._toastLevel);
            if (fillWidth > 0) {
                const [r, g, b] = hexToRgb(this._toastColor);
                drawRoundedPill(
                    cr,
                    0,
                    barY,
                    Math.min(width, Math.max(barHeight, fillWidth)),
                    barHeight
                );
                cr.setSourceRGBA(r, g, b, 1);
                cr.fill();
            }
        } finally {
            cr.$dispose();
        }
    }

    _updateDateTime() {
        if (!this._timeLabel || !this._dayLabel || !this._dateLabel)
            return;

        const now = GLib.DateTime.new_now_local();
        let timeText;
        if (this._use12HourTime) {
            const hour24 = now.get_hour();
            const hour12 = hour24 % 12 || 12;
            const minute = String(now.get_minute()).padStart(2, '0');
            timeText = `${hour12}:${minute}`;
            if (this._periodLabel) {
                this._periodLabel.set_text(hour24 >= 12 ? 'PM' : 'AM');
                this._periodLabel.show();
            }
        } else {
            timeText = now.format('%H:%M') ?? '';
            this._periodLabel?.hide();
        }

        const dayText = now.format('%A') ?? '';
        const monthText = now.format('%B') ?? '';
        const dayOfMonth = formatOrdinal(now.get_day_of_month());

        this._timeLabel.set_text(timeText);
        this._dayLabel.set_text(dayText);
        this._dateLabel.set_text(`${dayOfMonth} of ${monthText}`);
    }

    _isInteractionActive() {
        return Boolean(
            this._mascotSpotlightActive ||
            this._container?.hover ||
            this._shelfPointerInside ||
            this._shelfDragActive
        );
    }

    _onHoverChanged() {
        if (!this._container)
            return;

        if (this._mascotSpotlightActive) {
            if (!this._container.hover && this._theme === THEME_LIQUID && this._liquidPointerActive > 0)
                this._startLiquidAnim();
            return;
        }

        if (this._appNotifActive) {
            if (this._container.hover)
                this._clearAppNotifTimeout();
            else
                this._scheduleAppNotifDismiss(APP_NOTIF_UNHOVER_MS);
            return;
        }

        if (this._container.hover) {
            this._clearCloseTimeout();
            if (!this._isExpanded)
                this._setExpanded(true, PAGE_CLOCK);
        } else {
            if (this._theme === THEME_LIQUID && this._liquidPointerActive > 0)
                this._startLiquidAnim();
            this._evaluateClose();
        }
    }

    _onShelfPointerChanged(inside) {
        this._shelfPointerInside = inside;
        if (inside)
            this._clearCloseTimeout();
        else
            this._evaluateClose();
    }

    _onShelfDraggingChanged(active) {
        this._shelfDragActive = active;
        if (active)
            this._clearCloseTimeout();
        else
            this._evaluateClose();
    }

    _onShelfItemsChanged(count) {
        this._shelfItemCount = count;
        this._updateHeaderBadge();

        if (this._shelfDot) {
            if (count > 0)
                this._shelfDot.add_style_class_name('linotch-dot-has-items');
            else
                this._shelfDot.remove_style_class_name('linotch-dot-has-items');
        }
    }

    _updateHeaderBadge(page = this._activePage) {
        if (!this._shelfCountBadge)
            return;

        if (page === PAGE_SHELF && this._shelfItemCount > 0) {
            this._shelfCountBadge.set_text(`${this._shelfItemCount}`);
            this._shelfCountBadge.show();
        } else if (page === PAGE_NOTIFICATIONS && this._notifHistory.length > 0) {
            this._shelfCountBadge.set_text(`${this._notifHistory.length}`);
            this._shelfCountBadge.show();
        } else {
            this._shelfCountBadge.hide();
        }
    }

    _onShelfWindowMapped() {
        if (!this._isExpanded || this._activePage !== PAGE_SHELF)
            return;

        this._shelfMapped = true;
        this._hideInlineViewsImmediate();
        this._hideDotsRow();
        this._updateGeometry(false);

        const monitor = this._getMonitor();
        if (monitor) {
            const {bodyX, shelfY, bodyWidthPx, shelfHeightPx} = this._getShelfGeometry(monitor);
            const [px, py] = global.get_pointer();

            if (
                px >= bodyX &&
                px <= bodyX + bodyWidthPx &&
                py >= shelfY &&
                py <= shelfY + shelfHeightPx
            ) {
                this._shelfPointerInside = true;
                this._clearCloseTimeout();
            }
        }
    }

    _onShelfWindowHidden() {
        this._shelfMapped = false;
        this._shelfPointerInside = false;
        this._shelfDragActive = false;

        if (this._isExpanded && this._activePage === PAGE_SHELF)
            this._evaluateClose();
    }

    _onShelfScroll(direction) {
        if (!this._isExpanded || this._activePage !== PAGE_SHELF)
            return;

        if (direction === 'prev') {
            this._lastScrollUs = GLib.get_monotonic_time();
            this._setPage(PAGE_CLOCK);
        } else if (direction === 'next') {
            this._lastScrollUs = GLib.get_monotonic_time();
            this._setPage(PAGE_STATS);
        }
    }

    _stepPage(step, now) {
        const target = Math.max(0, Math.min(PAGE_COUNT - 1, this._activePage + step));
        if (target !== this._activePage) {
            this._lastScrollUs = now;
            this._setPage(target);
        }
    }

    _onScrollEvent(event) {
        if (!this._isExpanded)
            return Clutter.EVENT_PROPAGATE;
        if (this._mascotSpotlightActive)
            return Clutter.EVENT_STOP;

        const now = GLib.get_monotonic_time();
        if (now - this._lastScrollUs < SCROLL_COOLDOWN_US)
            return Clutter.EVENT_STOP;

        const direction = event.get_scroll_direction();

        if (direction === Clutter.ScrollDirection.DOWN || direction === Clutter.ScrollDirection.RIGHT) {
            this._scrollAccum = 0;
            this._stepPage(1, now);
            return Clutter.EVENT_STOP;
        }

        if (direction === Clutter.ScrollDirection.UP || direction === Clutter.ScrollDirection.LEFT) {
            this._scrollAccum = 0;
            this._stepPage(-1, now);
            return Clutter.EVENT_STOP;
        }

        if (direction === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            if (dx === 0 && dy === 0) {
                this._scrollAccum = 0;
                return Clutter.EVENT_PROPAGATE;
            }

            const delta = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
            this._scrollAccum += delta;

            if (this._scrollAccum >= 0.6) {
                this._scrollAccum = 0;
                this._stepPage(1, now);
            } else if (this._scrollAccum <= -0.6) {
                this._scrollAccum = 0;
                this._stepPage(-1, now);
            }

            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _evaluateClose() {
        if (this._isInteractionActive()) {
            this._clearCloseTimeout();
            return;
        }
        this._scheduleClose();
    }

    _scheduleClose() {
        this._clearCloseTimeout();
        this._closeTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            HOVER_CLOSE_DELAY_MS,
            () => {
                this._closeTimeoutId = null;
                if (!this._isInteractionActive())
                    this._setExpanded(false);
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _clearCloseTimeout() {
        if (this._closeTimeoutId) {
            GLib.Source.remove(this._closeTimeoutId);
            this._closeTimeoutId = null;
        }
    }

    _getAnimationDuration(baseMs) {
        const settings = St.Settings.get();
        if (!settings.enable_animations)
            return 0;
        if (St.ReducedMotion && settings.reduced_motion === St.ReducedMotion.REDUCE)
            return 0;
        return baseMs;
    }

    _getSeamHeightPx() {
        const monitor = this._getMonitor();
        const scaleFactor = this._themeContext?.scale_factor ?? 1;
        const minSeam = Math.round(COMPACT_HEIGHT * scaleFactor);

        if (this._shape === SHAPE_PILL)
            return minSeam;

        if (
            Main.panel?.visible &&
            monitor &&
            Main.panel.y <= monitor.y + 4 &&
            Main.panel.x >= monitor.x - 4 &&
            Main.panel.x < monitor.x + monitor.width
        ) {
            return Math.max(minSeam, Math.round(Main.panel.height));
        }

        return minSeam;
    }

    _getShelfGeometry(monitor) {
        const scaleFactor = this._themeContext?.scale_factor ?? 1;
        const expandedHeightPx = Math.round(EXPANDED_HEIGHT * scaleFactor);
        const topMarginPx = this._getTopMarginPx();
        const seamPx = this._getSeamHeightPx();
        const bodyWidthPx = Math.round(EXPANDED_WIDTH * scaleFactor);
        const shelfHeightPx = Math.max(Math.round(72 * scaleFactor), expandedHeightPx - seamPx);
        const logicalHeight = Math.round(shelfHeightPx / scaleFactor);
        const bodyX = monitor.x + Math.round((monitor.width - bodyWidthPx) / 2);
        const shelfY = monitor.y + topMarginPx + seamPx;

        return {
            bodyX,
            shelfY,
            logicalWidth: EXPANDED_WIDTH,
            logicalHeight,
            bodyWidthPx,
            shelfHeightPx,
            seamPx,
        };
    }

    _getInlineView(page) {
        switch (page) {
        case PAGE_CLOCK:
            return [this._content, this._dateTimeRow];
        case PAGE_STATS:
            return [this._statsView, this._statsRow];
        case PAGE_CLIPBOARD:
            return [this._clipboardView, this._clipboardRow];
        case PAGE_POMODORO:
            return [this._pomodoroView, this._pomodoroRow];
        case PAGE_NOTIFICATIONS:
            return [this._notifsView, this._notifsRow];
        case PAGE_AUDIO:
            return [this._audioView, this._audioRow];
        default:
            return [null, null];
        }
    }

    _hideInlineViewImmediate(page) {
        const [container, innerRow] = this._getInlineView(page);
        if (container) {
            container.remove_all_transitions();
            container.translation_x = 0;
            container.translation_y = 0;
            container.opacity = 0;
            container.hide();
        }
        if (innerRow) {
            innerRow.remove_all_transitions();
            innerRow.translation_x = 0;
            innerRow.opacity = 255;
        }
    }

    _hideInlineViewsImmediate(exceptPage = -1) {
        for (let p = 0; p < PAGE_COUNT; p++) {
            if (p !== PAGE_SHELF && p !== exceptPage)
                this._hideInlineViewImmediate(p);
        }
    }

    setMascotSpotlight(active) {
        const next = Boolean(active);
        if (this._mascotSpotlightActive === next)
            return;

        if (next) {
            this._clearCloseTimeout();
            this._extension?._onInstanceExpanding(this);

            this._hideCompactToast(false);
            this._hideAppNotification(false, {collapse: false});

            const wasFullExpanded =
                this._isExpanded && !(this._activePage === PAGE_SHELF && this._shelfMapped);

            if (this._shelfMapped || this._activePage === PAGE_SHELF) {
                this._shelfMapped = false;
                this._shelfPointerInside = false;
                this._shelfDragActive = false;
                this._extension?._releaseShelf(this);
            }

            this._hideViewHeader();
            this._hideDotsRow();
            this._hideInlineViewsImmediate();

            this._cancelMascotWink();
            this._mascotSpotlightActive = true;
            this._isExpanded = true;
            this._syncPrivacyOverlay();
            this._scrollAccum = 0;
            this._mascotGlowPhase = 0;
            this._voiceLevel = 0;
            this._voiceLevelTarget = 0;
            this.setVoiceStatus(null, false);

            this._updateGeometry(true);
            this._startMascotTracking();
            this._spotlightMascot?.queue_repaint();
            this._extension?._playAssistantSound('assistant-open.wav');

            if (this._mascotSpotlightView) {
                const scaleFactor = this._themeContext?.scale_factor ?? 1;
                this._mascotSpotlightView.remove_all_transitions();
                this._mascotSpotlightView.show();

                const duration = this._getAnimationDuration(180);
                const delay = wasFullExpanded ? 0 : this._getAnimationDuration(50);

                if (duration === 0) {
                    this._mascotSpotlightView.opacity = 255;
                    this._mascotSpotlightView.translation_y = 0;
                } else {
                    this._mascotSpotlightView.opacity = 0;
                    this._mascotSpotlightView.translation_y = wasFullExpanded ? 0 : -6 * scaleFactor;
                    this._mascotSpotlightView.ease({
                        opacity: 255,
                        translation_y: 0,
                        duration,
                        delay,
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    });
                }
            }

            this._extension?._syncActiveMonitors();
        } else {
            this._cancelMascotWink();
            this._mascotSpotlightActive = false;
            this._isExpanded = false;
            this._activePage = PAGE_CLOCK;
            this._scrollAccum = 0;
            this._voiceLevel = 0;
            this._voiceLevelTarget = 0;
            this.setVoiceStatus(null, false);
            this._clearCloseTimeout();
            this._stopMascotTracking();
            this._extension?._playAssistantSound('assistant-close.wav');

            if (this._mascotSpotlightView) {
                const scaleFactor = this._themeContext?.scale_factor ?? 1;
                this._mascotSpotlightView.remove_all_transitions();
                const duration = this._getAnimationDuration(100);

                if (duration === 0) {
                    this._mascotSpotlightView.opacity = 0;
                    this._mascotSpotlightView.translation_y = 0;
                    this._mascotSpotlightView.hide();
                } else {
                    this._mascotSpotlightView.ease({
                        opacity: 0,
                        translation_y: -6 * scaleFactor,
                        duration,
                        mode: Clutter.AnimationMode.EASE_IN_QUAD,
                        onComplete: () => {
                            if (!this._mascotSpotlightActive && this._mascotSpotlightView) {
                                this._mascotSpotlightView.translation_y = 0;
                                this._mascotSpotlightView.hide();
                            }
                        },
                    });
                }
            }

            this._extension?._syncActiveMonitors();

            const pending = this._pendingAppNotif;
            const pendingAge = GLib.get_monotonic_time() - this._pendingAppNotifUs;
            this._pendingAppNotif = null;
            this._pendingAppNotifUs = 0;

            if (pending && pendingAge <= APP_NOTIF_PENDING_TTL_US) {
                this._showAppNotification(pending);
            } else {
                if (pending?.notification)
                    this._extension?._notificationMonitor?.dismissNotification(pending.notification);
                this._updateGeometry(true);
                this._syncPrivacyOverlay();
            }
        }
    }

    _setExpanded(expanded, initialPage = PAGE_CLOCK) {
        if (!expanded && this._mascotSpotlightActive) {
            this.setMascotSpotlight(false);
            return;
        }

        if (this._isExpanded === expanded)
            return;

        if (expanded)
            this._extension?._onInstanceExpanding(this);

        this._isExpanded = expanded;
        this._scrollAccum = 0;

        if (expanded) {
            this._syncPrivacyOverlay();
            this._hideCompactToast(false);
            this._hideAppNotification(false, {collapse: false});
            this._activePage = initialPage;
            this._extension?._statsMonitor?.primeBaseline();

            if (initialPage === PAGE_SHELF) {
                this._stopMascotTracking();
                this._hideInlineViewsImmediate();
                this._hideDotsRow();
                this._showViewHeader(PAGE_SHELF, null);
                this._updateGeometry(true);
                this._extension?._claimShelf(this);
                this._openShelfWindow(null);
            } else {
                this._shelfMapped = false;
                if (initialPage === PAGE_CLOCK) {
                    this._updateDateTime();
                    this._startMascotTracking();
                } else {
                    this._stopMascotTracking();
                    if (initialPage === PAGE_NOTIFICATIONS)
                        this._renderNotificationsView();
                }
                this._hideInlineViewsImmediate(initialPage);
                this._updateDots();
                this._updateGeometry(true);
                this._showViewHeader(initialPage, null);
                this._showDotsRow(true);
                const [container, innerRow] = this._getInlineView(initialPage);
                this._animateInlineView(container, innerRow, true, null, initialPage);
            }

            this._extension?._syncActiveMonitors();
        } else {
            const closingPage = this._activePage;
            this._activePage = PAGE_CLOCK;
            this._shelfMapped = false;
            this._shelfPointerInside = false;
            this._shelfDragActive = false;
            this._stopMascotTracking();
            this._extension?._releaseShelf(this);
            this._hideViewHeader();
            this._hideDotsRow();

            if (closingPage === PAGE_SHELF) {
                this._hideInlineViewsImmediate();
            } else {
                this._hideInlineViewsImmediate(closingPage);
                const [container, innerRow] = this._getInlineView(closingPage);
                this._animateInlineView(container, innerRow, false, null, closingPage);
            }

            this._extension?._syncActiveMonitors();

            const pending = this._pendingAppNotif;
            const pendingAge = GLib.get_monotonic_time() - this._pendingAppNotifUs;
            this._pendingAppNotif = null;
            this._pendingAppNotifUs = 0;

            if (pending && pendingAge <= APP_NOTIF_PENDING_TTL_US) {
                this._showAppNotification(pending);
            } else {
                if (pending?.notification)
                    this._extension?._notificationMonitor?.dismissNotification(pending.notification);
                this._updateGeometry(true);
                this._syncPrivacyOverlay();
            }
        }
    }

    _setPage(page) {
        if (!this._isExpanded || this._activePage === page)
            return;
        if (page < 0 || page >= PAGE_COUNT)
            return;

        const prevPage = this._activePage;
        const movingForward = page > prevPage;
        this._activePage = page;
        this._scrollAccum = 0;

        const enterDir = movingForward ? 'from-right' : 'from-left';
        const exitDir = movingForward ? 'to-left' : 'to-right';

        if (page === PAGE_SHELF) {
            this._stopMascotTracking();
            this._updateDots();
            const [prevContainer, prevRow] = this._getInlineView(prevPage);
            if (prevContainer)
                this._animateInlineView(prevContainer, prevRow, false, exitDir, prevPage);

            this._extension?._syncActiveMonitors();
            this._extension?._claimShelf(this);
            this._showViewHeader(PAGE_SHELF, enterDir);
            this._openShelfWindow(enterDir);
            return;
        }

        if (prevPage === PAGE_SHELF) {
            this._shelfMapped = false;
            this._shelfPointerInside = false;
            this._extension?._releaseShelf(this);
            this._updateGeometry(false);
        } else {
            const [prevContainer, prevRow] = this._getInlineView(prevPage);
            if (prevContainer)
                this._animateInlineView(prevContainer, prevRow, false, exitDir, prevPage);
        }

        this._updateDots();
        this._showDotsRow(false);
        this._showViewHeader(page, enterDir);

        if (page === PAGE_CLOCK) {
            this._updateDateTime();
            this._startMascotTracking();
        } else {
            this._stopMascotTracking();
            if (page === PAGE_NOTIFICATIONS)
                this._renderNotificationsView();
        }

        const [nextContainer, nextRow] = this._getInlineView(page);
        this._animateInlineView(nextContainer, nextRow, true, enterDir, page);
        this._triggerLiquidPulse(0.85);

        this._extension?._syncActiveMonitors();
    }

    _openShelfWindow(slideDir = null) {
        const monitor = this._getMonitor();
        const shelfManager = this._extension?._shelfManager;
        if (!monitor || !shelfManager)
            return;

        const {
            bodyX,
            shelfY,
            logicalWidth,
            logicalHeight,
            bodyWidthPx,
            shelfHeightPx,
        } = this._getShelfGeometry(monitor);

        const effectiveSlideDir =
            slideDir && this._getAnimationDuration(200) > 0 ? slideDir : null;

        shelfManager.show(
            bodyX,
            shelfY,
            logicalWidth,
            logicalHeight,
            bodyWidthPx,
            shelfHeightPx,
            effectiveSlideDir
        );
    }

    _showViewHeader(page, slideDir = null) {
        if (!this._viewHeader)
            return;

        const meta = PAGE_HEADERS[page] ?? PAGE_HEADERS[PAGE_CLOCK];
        if (this._viewHeaderIcon)
            this._viewHeaderIcon.icon_name = meta.icon;
        if (this._viewHeaderTitle)
            this._viewHeaderTitle.set_text(meta.title);
        this._updateHeaderBadge(page);

        const scaleFactor = this._themeContext?.scale_factor ?? 1;
        this._viewHeader.set_height(this._getSeamHeightPx());
        this._viewHeader.remove_all_transitions();
        this._viewHeader.show();

        const duration = this._getAnimationDuration(slideDir ? 200 : 180);
        const delay = slideDir ? 0 : this._getAnimationDuration(50);
        if (duration === 0) {
            this._viewHeader.opacity = 255;
            this._viewHeader.translation_x = 0;
            return;
        }

        const startX =
            slideDir === 'from-right'
                ? 48 * scaleFactor
                : slideDir === 'from-left'
                    ? -48 * scaleFactor
                    : 0;

        this._viewHeader.opacity = 0;
        this._viewHeader.translation_x = startX;
        this._viewHeader.ease({
            opacity: 255,
            translation_x: 0,
            duration,
            delay,
            mode: slideDir
                ? Clutter.AnimationMode.EASE_OUT_CUBIC
                : Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _hideViewHeader() {
        if (!this._viewHeader)
            return;

        this._viewHeader.remove_all_transitions();
        this._viewHeader.opacity = 0;
        this._viewHeader.translation_x = 0;
        this._viewHeader.hide();
    }

    _showDotsRow(animate) {
        if (!this._dotsRow)
            return;

        this._dotsRow.remove_all_transitions();
        this._dotsRow.show();

        const duration = animate ? this._getAnimationDuration(180) : 0;
        if (duration === 0) {
            this._dotsRow.opacity = 255;
            return;
        }

        const delay = this._getAnimationDuration(50);
        this._dotsRow.opacity = 0;
        this._dotsRow.ease({
            opacity: 255,
            duration,
            delay,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _hideDotsRow() {
        if (!this._dotsRow)
            return;

        this._dotsRow.remove_all_transitions();
        this._dotsRow.opacity = 0;
        this._dotsRow.hide();
    }

    _animateInlineView(container, innerRow, visible, slideDir, pageId) {
        if (!container)
            return;

        const scaleFactor = this._themeContext?.scale_factor ?? 1;
        container.remove_all_transitions();
        innerRow?.remove_all_transitions();

        if (slideDir && innerRow) {
            if (visible) {
                const duration = this._getAnimationDuration(200);
                container.show();
                container.opacity = 255;
                container.translation_x = 0;
                container.translation_y = 0;

                if (duration === 0) {
                    innerRow.opacity = 255;
                    innerRow.translation_x = 0;
                    return;
                }

                const startX = slideDir === 'from-right' ? 48 * scaleFactor : -48 * scaleFactor;
                innerRow.opacity = 0;
                innerRow.translation_x = startX;
                innerRow.ease({
                    opacity: 255,
                    translation_x: 0,
                    duration,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            } else {
                const duration = this._getAnimationDuration(140);
                if (duration === 0) {
                    innerRow.opacity = 255;
                    innerRow.translation_x = 0;
                    container.opacity = 0;
                    container.hide();
                    return;
                }

                const endX = slideDir === 'to-left' ? -48 * scaleFactor : 48 * scaleFactor;
                innerRow.ease({
                    opacity: 0,
                    translation_x: endX,
                    duration,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    onComplete: () => {
                        if ((!this._isExpanded || this._activePage !== pageId) && container) {
                            innerRow.translation_x = 0;
                            innerRow.opacity = 255;
                            container.hide();
                        }
                    },
                });
            }
            return;
        }

        if (innerRow) {
            innerRow.translation_x = 0;
            innerRow.opacity = 255;
        }

        if (visible) {
            const duration = this._getAnimationDuration(180);
            const delay = this._getAnimationDuration(50);

            container.show();
            if (duration === 0) {
                container.opacity = 255;
                container.translation_x = 0;
                container.translation_y = 0;
                return;
            }

            container.opacity = 0;
            container.translation_x = 0;
            container.translation_y = -6 * scaleFactor;
            container.ease({
                opacity: 255,
                translation_y: 0,
                duration,
                delay,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            const duration = this._getAnimationDuration(100);
            if (duration === 0) {
                container.opacity = 0;
                container.translation_x = 0;
                container.translation_y = 0;
                container.hide();
                return;
            }

            container.ease({
                opacity: 0,
                translation_y: -6 * scaleFactor,
                duration,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => {
                    if ((!this._isExpanded || this._activePage !== pageId) && container) {
                        container.translation_x = 0;
                        container.translation_y = 0;
                        container.hide();
                    }
                },
            });
        }
    }

    _updateGeometry(animate) {
        if (!this._container)
            return;

        const monitor = this._getMonitor();
        if (!monitor) {
            this._container.hide();
            return;
        }

        const scaleFactor = this._themeContext?.scale_factor ?? 1;
        const isShelfBridge =
            this._isExpanded &&
            !this._mascotSpotlightActive &&
            this._activePage === PAGE_SHELF &&
            this._shelfMapped;
        const isNotifExpanded = !this._isExpanded && this._appNotifActive;
        const isAnyExpanded = this._isExpanded || isNotifExpanded;

        const bodyWidth = this._isExpanded
            ? EXPANDED_WIDTH
            : isNotifExpanded
                ? NOTIF_WIDTH
                : this._getCompactWidth();
        const isPill = this._shape === SHAPE_PILL;
        const topRadius = isPill
            ? 0
            : isAnyExpanded
                ? EXPANDED_TOP_RADIUS
                : COMPACT_TOP_RADIUS;
        const totalWidth = Math.round((bodyWidth + 2 * topRadius) * scaleFactor);

        const height = isShelfBridge
            ? this._getSeamHeightPx()
            : Math.round(
                (this._isExpanded
                    ? EXPANDED_HEIGHT
                    : isNotifExpanded
                        ? NOTIF_HEIGHT
                        : COMPACT_HEIGHT) * scaleFactor
            );

        const x = monitor.x + Math.round((monitor.width - totalWidth) / 2);
        const y = monitor.y + this._getTopMarginPx();

        this._container.show();
        this._container.remove_all_transitions();

        const duration = animate && !isShelfBridge
            ? this._getAnimationDuration(isAnyExpanded ? OPEN_DURATION_MS : CLOSE_DURATION_MS)
            : 0;

        if (duration > 0) {
            this._triggerLiquidPulse(1.0);
            this._container.ease({
                x,
                y,
                width: totalWidth,
                height,
                duration,
                mode: isAnyExpanded
                    ? Clutter.AnimationMode.EASE_OUT_EXPO
                    : Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } else {
            this._container.set_size(totalWidth, height);
            this._container.set_position(x, y);
            this._syncBackdropGeometry();
            this._background?.queue_repaint();
        }

        if (this._viewHeader)
            this._viewHeader.set_height(this._getSeamHeightPx());

        if (this._privacyOverlay) {
            this._privacyOverlay.set_height(this._getSeamHeightPx());
            if (this._privacyOverlay.visible)
                this._privacyOverlay.queue_repaint();
        }

        const shelfManager = this._extension?._shelfManager;
        if (
            this._isExpanded &&
            this._activePage === PAGE_SHELF &&
            this._extension?._shelfOwner === this &&
            shelfManager
        ) {
            const {
                bodyX,
                shelfY,
                logicalWidth,
                logicalHeight,
                bodyWidthPx,
                shelfHeightPx,
            } = this._getShelfGeometry(monitor);
            shelfManager.updatePosition(
                bodyX,
                shelfY,
                logicalWidth,
                logicalHeight,
                bodyWidthPx,
                shelfHeightPx
            );
        }
    }

    _drawNotch(area) {
        const cr = area.get_context();

        try {
            const [width, height] = area.get_surface_size();
            if (width <= 0 || height <= 0)
                return;

            cr.setOperator(Cairo.Operator.CLEAR);
            cr.paint();
            cr.setOperator(Cairo.Operator.OVER);

            // When GPU Frosted/Liquid Glass shader is active, _glassBackdrop renders the full shaped glass
            if (this._theme !== THEME_SOLID && this._glassEffect && this._glassBackdrop?.visible)
                return;

            const {rTop, rBottom} = this._computeNotchRadii(width, height);

            cr.newPath();
            if (this._shape === SHAPE_PILL) {
                const rT = Math.min(rTop, width * 0.5, height - rBottom);
                const rB = Math.min(rBottom, width * 0.5, height - rT);

                cr.moveTo(rT, 0);
                cr.lineTo(width - rT, 0);
                if (rT > 0)
                    cr.arc(width - rT, rT, rT, -Math.PI / 2, 0);
                cr.lineTo(width, height - rB);
                if (rB > 0)
                    cr.arc(width - rB, height - rB, rB, 0, Math.PI / 2);
                cr.lineTo(rB, height);
                if (rB > 0)
                    cr.arc(rB, height - rB, rB, Math.PI / 2, Math.PI);
                cr.lineTo(0, rT);
                if (rT > 0)
                    cr.arc(rT, rT, rT, Math.PI, (3 * Math.PI) / 2);
                cr.closePath();
            } else {
                cr.moveTo(0, 0);

                // Top-left concave shoulder curving down from the top bezel edge
                cr.arc(0, rTop, rTop, -Math.PI / 2, 0);

                // Left side down to bottom-left corner
                if (rBottom > 0) {
                    cr.lineTo(rTop, height - rBottom);
                    cr.arcNegative(rTop + rBottom, height - rBottom, rBottom, Math.PI, Math.PI / 2);

                    // Bottom edge across to bottom-right corner
                    cr.lineTo(width - rTop - rBottom, height);
                    cr.arcNegative(width - rTop - rBottom, height - rBottom, rBottom, Math.PI / 2, 0);
                } else {
                    cr.lineTo(rTop, height);
                    cr.lineTo(width - rTop, height);
                }

                // Right side up to top-right concave shoulder
                cr.lineTo(width - rTop, rTop);
                cr.arc(width, rTop, rTop, Math.PI, (3 * Math.PI) / 2);

                cr.closePath();
            }

            if (this._theme === THEME_FROSTED) {
                cr.setSourceRGBA(0.05, 0.055, 0.07, 0.78);
                cr.fillPreserve();
                cr.setSourceRGBA(1, 1, 1, 0.16);
                cr.setLineWidth(1.2);
                cr.stroke();
            } else if (this._theme === THEME_LIQUID) {
                const grad = new Cairo.LinearGradient(0, 0, 0, height);
                grad.addColorStopRGBA(0, 0.06, 0.075, 0.11, 0.74);
                grad.addColorStopRGBA(1, 0.02, 0.025, 0.04, 0.82);
                cr.setSource(grad);
                cr.fillPreserve();
                cr.setSourceRGBA(0.8, 0.9, 1.0, 0.28);
                cr.setLineWidth(1.4);
                cr.stroke();
            } else {
                cr.setSourceRGBA(0, 0, 0, 1);
                cr.fill();
            }
        } finally {
            cr.$dispose();
        }
    }
}

export default class LinotchExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._notchTheme = this._settings.get_string('notch-theme') || THEME_SOLID;
        this._notchShape = this._settings.get_string('notch-shape') || SHAPE_MACOS;
        this._idleWidthKey = this._settings.get_string('idle-width') || 'default';
        this._mascotShape = this._settings.get_string('mascot-shape') || 'rectangle';
        this._mascotColor = this._settings.get_string('mascot-color') || 'white';
        this._assistantGlowColor = this._settings.get_string('assistant-glow-color') || 'blue';
        this._use12HourTime = this._settings.get_boolean('use-12-hour-time');
        this._wakeWordEnabled = this._settings.get_boolean('wake-word-enabled');
        this._wakeWord = this._settings.get_string('wake-word') || 'assistant';
        this._assistantSoundsEnabled = this._settings.get_boolean('assistant-sounds-enabled');
        this._themeContext = St.ThemeContext.get_for_stage(global.stage);
        this._instances = new Map();
        this._shelfOwner = null;
        this._shelfItemCount = 0;

        this._externalDragActive = false;
        this._externalDragPollId = null;
        this._voiceTimerId = null;
        this._voiceDelayedIds = new Set();

        this._settingsChangedId = this._settings.connect(
            'changed::show-on-all-displays',
            () => this._syncMonitors()
        );
        this._themeChangedId = this._settings.connect(
            'changed::notch-theme',
            () => this._applyTheme()
        );
        this._shapeChangedId = this._settings.connect(
            'changed::notch-shape',
            () => this._applyShape()
        );
        this._idleWidthChangedId = this._settings.connect(
            'changed::idle-width',
            () => this._applyIdleWidth()
        );
        this._mascotShapeChangedId = this._settings.connect(
            'changed::mascot-shape',
            () => this._applyMascotShape()
        );
        this._mascotColorChangedId = this._settings.connect(
            'changed::mascot-color',
            () => this._applyMascotColor()
        );
        this._assistantGlowColorChangedId = this._settings.connect(
            'changed::assistant-glow-color',
            () => this._applyAssistantGlowColor()
        );
        this._timeFormatChangedId = this._settings.connect(
            'changed::use-12-hour-time',
            () => this._applyTimeFormat()
        );
        this._wakeWordChangedId = this._settings.connect(
            'changed::wake-word-enabled',
            () => this._applyWakeWordEnabled()
        );
        this._wakeWordTextChangedId = this._settings.connect(
            'changed::wake-word',
            () => {
                this._wakeWord = this._settings?.get_string('wake-word') || 'assistant';
            }
        );
        this._assistantSoundsChangedId = this._settings.connect(
            'changed::assistant-sounds-enabled',
            () => {
                this._assistantSoundsEnabled = Boolean(
                    this._settings?.get_boolean('assistant-sounds-enabled')
                );
            }
        );

        this._monitorsChangedId = Main.layoutManager.connect(
            'monitors-changed',
            () => this._syncMonitors()
        );

        this._scaleFactorChangedId = this._themeContext.connect(
            'notify::scale-factor',
            () => {
                for (const instance of this._instances.values()) {
                    instance._updateGeometry(false);
                    instance.setTheme(this._notchTheme);
                }
            }
        );

        this._wallClock = new GnomeDesktop.WallClock();
        this._clockChangedId = this._wallClock.connect(
            'notify::clock',
            () => {
                for (const instance of this._instances.values())
                    instance._updateDateTime();
            }
        );

        this._statusMonitor = new StatusMonitor(
            notification => {
                for (const instance of this._instances.values())
                    instance._showCompactNotification(notification);
            },
            privacyState => {
                for (const instance of this._instances.values())
                    instance.setPrivacyState(privacyState);
            }
        );

        this._notificationMonitor = new NotificationMonitor(
            payload => {
                const target = this._getActiveAppNotifInstance();
                if (target)
                    target._onAppNotification(payload);
                else if (payload?.notification)
                    this._notificationMonitor?.dismissNotification(payload.notification);
            },
            history => {
                for (const instance of this._instances.values())
                    instance._onNotificationHistoryChanged(history);
            }
        );

        this._statsMonitor = new StatsMonitor(stats => {
            for (const instance of this._instances.values())
                instance._onStatsUpdated(stats);
        });

        this._clipboardMonitor = new ClipboardMonitor(items => {
            for (const instance of this._instances.values())
                instance._onClipboardChanged(items);
        });

        this._pomodoroTimer = new PomodoroTimer(
            state => {
                for (const instance of this._instances.values())
                    instance._onPomodoroUpdated(state);
            },
            done => {
                for (const instance of this._instances.values()) {
                    instance._showCompactNotification({
                        iconName: 'alarm-symbolic',
                        label: `${done.finishedLabel} Done`,
                        value: done.nextLabel,
                        color: done.color,
                    });
                }
            }
        );

        this._mediaMonitor = new MediaMonitor(state => {
            for (const instance of this._instances.values())
                instance._onMediaUpdated(state);
        });

        this._voiceMonitor = new VoiceMonitor(this.dir, {
            onLevel: level => {
                const active = this._getMascotSpotlightInstance();
                active?.setVoiceLevel(level);
            },
            onSpeechStart: () => {
                const active = this._getMascotSpotlightInstance();
                active?.setVoiceStatus(null);
            },
            onTranscript: (text, mode, alternatives) => {
                this._handleVoiceTranscript(text, mode, alternatives);
            },
            onError: message => {
                console.warn(`Linotch voice: ${message}`);
            },
        });

        this._shelfManager = new ShelfManager(this.dir, {
            onWindowMapped: () => this._shelfOwner?._onShelfWindowMapped(),
            onWindowHidden: () => this._shelfOwner?._onShelfWindowHidden(),
            onPointerChanged: inside => this._shelfOwner?._onShelfPointerChanged(inside),
            onDraggingChanged: active => this._shelfOwner?._onShelfDraggingChanged(active),
            onScroll: direction => this._shelfOwner?._onShelfScroll(direction),
            onPageRequested: page => {
                if (this._shelfOwner?.isExpanded)
                    this._shelfOwner._setPage(page);
            },
            onItemsChanged: count => {
                this._shelfItemCount = count;
                for (const instance of this._instances.values())
                    instance._onShelfItemsChanged(count);
            },
            onExternalDragBegin: () => this._onExternalDragBegin(),
            onExternalDragEnd: () => this._onExternalDragEnd(),
        });

        this._shelfManager.setTheme(this._notchTheme);
        this._setupSystemDateMenuSuppression();
        this._syncMonitors();

        Main.wm.addKeybinding(
            MASCOT_SPOTLIGHT_KEYBINDING,
            this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT ?? Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._toggleMascotSpotlight()
        );
        this._keybindingRegistered = true;
    }

    _getMascotSpotlightInstance() {
        if (!this._instances)
            return null;
        for (const instance of this._instances.values()) {
            if (instance.isMascotSpotlight)
                return instance;
        }
        return null;
    }

    _handleVoiceTranscript(text, mode = 'command', alternatives = null) {
        const active = this._getMascotSpotlightInstance();
        if (active?.isMascotWinking)
            return;

        const candidates =
            Array.isArray(alternatives) && alternatives.length > 0 ? alternatives : [text];

        if (!active) {
            if (!this._wakeWordEnabled)
                return;

            const wake = findWakeWordInAlternatives(candidates, this._wakeWord);
            if (!wake)
                return;

            const target = this._getActiveAppNotifInstance();
            if (!target)
                return;

            target.setMascotSpotlight(true);
            if (wake.remainder)
                this._executeVoiceText(wake.remainder);
            return;
        }

        // Ignore a bare wake-word utterance if spotlight is already open
        if (mode === 'wake') {
            const wake = findWakeWordInAlternatives(candidates, this._wakeWord);
            if (wake) {
                if (wake.remainder)
                    this._executeVoiceText(wake.remainder);
                return;
            }
        }

        for (const candidate of candidates) {
            if (this._executeVoiceText(candidate))
                return;
        }
    }

    _executeVoiceText(text) {
        const cmd = parseVoiceCommand(text, this._wakeWord);
        if (!cmd)
            return false;

        executeVoiceCommand(cmd, {
            statusMonitor: this._statusMonitor,
            mediaMonitor: this._mediaMonitor,
            pomodoroTimer: this._pomodoroTimer,
            notificationMonitor: this._notificationMonitor,
            closeSpotlight: onClosed => {
                const active = this._getMascotSpotlightInstance();
                const runWithChime = () => {
                    this._scheduleVoiceDelayed(115, () =>
                        this._playAssistantSound('assistant-chime.wav')
                    );
                    onClosed?.();
                };
                if (active) {
                    if (this._wakeWordEnabled)
                        this._voiceMonitor?.setMode('wake');
                    else
                        this._voiceMonitor?.stop();
                    active.winkAndCloseSpotlight(runWithChime);
                } else {
                    this._playAssistantSound('assistant-chime.wav');
                    onClosed?.();
                }
            },
            playCommandChime: () => {
                this._playAssistantSound('assistant-chime.wav');
            },
            dismissSpotlight: () => {
                const active = this._getMascotSpotlightInstance();
                if (active)
                    active.setMascotSpotlight(false);
            },
            showSpotlightStatus: message => {
                const active = this._getMascotSpotlightInstance();
                active?.setVoiceStatus(message);
            },
            showToast: notification => {
                if (!this._instances)
                    return;
                for (const instance of this._instances.values())
                    instance._showCompactNotification(notification);
            },
            resolveSite: (query, allowLucky, cb) => {
                if (!this._voiceMonitor) {
                    cb(null);
                    return;
                }
                this._voiceMonitor.resolveSite(query, allowLucky, cb);
            },
            resolveSong: (query, platform, cb) => {
                if (!this._voiceMonitor) {
                    cb(null);
                    return;
                }
                this._voiceMonitor.resolveSong(query, platform, cb);
            },
            resolveFile: (query, folderHint, cb) => {
                if (!this._voiceMonitor) {
                    cb(null);
                    return;
                }
                this._voiceMonitor.resolveFile(query, folderHint, cb);
            },
            resolveFolder: (query, cb) => {
                if (!this._voiceMonitor) {
                    cb(null);
                    return;
                }
                this._voiceMonitor.resolveFolder(query, cb);
            },
            resolvePath: (query, kind, cb) => {
                if (!this._voiceMonitor) {
                    cb(null);
                    return;
                }
                this._voiceMonitor.resolvePath(query, kind, cb);
            },
            convertImage: (query, targetType, folderHint, cb) => {
                if (!this._voiceMonitor) {
                    cb(null);
                    return;
                }
                this._voiceMonitor.convertImage(query, targetType, folderHint, cb);
            },
            isSpotlightActive: () => Boolean(this._getMascotSpotlightInstance()),
            startVoiceTimer: seconds => this._startVoiceTimer(seconds),
            cancelVoiceTimer: () => this._cancelVoiceTimer(),
            hasActiveVoiceTimer: () => Boolean(this._voiceTimerId),
            scheduleDelayed: (delayMs, fn) => this._scheduleVoiceDelayed(delayMs, fn),
        });
        return true;
    }

    _playAssistantSound(filename) {
        if (!this._assistantSoundsEnabled || !filename || !this.dir)
            return;

        try {
            const soundFile = this.dir.get_child('sounds').get_child(filename);
            if (!soundFile.query_exists(null))
                return;
            const player = global.display?.get_sound_player?.();
            player?.play_from_file(soundFile, `Linotch ${filename}`, null);
        } catch (_e) {
            // Ignore audio playback errors
        }
    }

    _scheduleVoiceDelayed(delayMs, fn) {
        if (!this._voiceDelayedIds)
            return;
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._voiceDelayedIds?.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._voiceDelayedIds.add(id);
    }

    _clearVoiceDelayed() {
        if (!this._voiceDelayedIds)
            return;
        for (const id of this._voiceDelayedIds)
            GLib.Source.remove(id);
        this._voiceDelayedIds.clear();
    }

    _startVoiceTimer(seconds) {
        this._clearVoiceTimer();
        const label = formatTimerDuration(seconds);

        if (this._instances) {
            for (const instance of this._instances.values()) {
                instance._showCompactNotification({
                    iconName: 'alarm-symbolic',
                    label: 'Timer',
                    value: label,
                    color: '#ff9f0a',
                });
            }
        }

        this._voiceTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._voiceTimerId = null;

            if (this._instances) {
                for (const instance of this._instances.values()) {
                    instance._showCompactNotification({
                        iconName: 'alarm-symbolic',
                        label: 'Timer Done',
                        value: label,
                        color: '#30d158',
                    });
                }
            }

            try {
                const player = global.display?.get_sound_player?.();
                player?.play_from_theme('alarm-clock-elapsed', 'Timer finished', null);
            } catch (_e) {
                // Ignore sound playback errors
            }

            try {
                Main.notify('Timer Done', `Your ${label} timer has finished.`);
            } catch (_e) {
                // Ignore notification errors
            }

            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelVoiceTimer() {
        const hadTimer = Boolean(this._voiceTimerId);
        this._clearVoiceTimer();
        if (hadTimer && this._instances) {
            for (const instance of this._instances.values()) {
                instance._showCompactNotification({
                    iconName: 'alarm-symbolic',
                    label: 'Timer',
                    value: 'Cancelled',
                    color: '#8e8e93',
                });
            }
        }
    }

    _clearVoiceTimer() {
        if (this._voiceTimerId) {
            GLib.Source.remove(this._voiceTimerId);
            this._voiceTimerId = null;
        }
    }

    _toggleMascotSpotlight() {
        if (!this._instances || this._instances.size === 0)
            return;

        let closedAny = false;
        for (const instance of this._instances.values()) {
            if (instance.isMascotSpotlight) {
                instance.setMascotSpotlight(false);
                closedAny = true;
            }
        }
        if (closedAny)
            return;

        const target = this._getActiveAppNotifInstance();
        target?.setMascotSpotlight(true);
    }

    _setupSystemDateMenuSuppression() {
        this._hiddenDateMenus = new Map();
        this._restoringDateMenus = false;
        this._dateMenuScanId = null;

        this._scanAndHideDateMenus();

        // Catch secondary-monitor panels added dynamically (e.g. Dash to Panel, Multi Monitors)
        this._uiGroupChildAddedId = Main.layoutManager.uiGroup.connect('child-added', () => {
            if (!this._restoringDateMenus)
                this._scheduleDateMenuScan(120);
        });

        // One-shot follow-up scan in case a multi-monitor panel extension enables after Linotch
        this._scheduleDateMenuScan(1200);
    }

    _scheduleDateMenuScan(delayMs) {
        if (this._dateMenuScanId) {
            GLib.Source.remove(this._dateMenuScanId);
            this._dateMenuScanId = null;
        }
        this._dateMenuScanId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._dateMenuScanId = null;
            if (!this._restoringDateMenus && this._hiddenDateMenus)
                this._scanAndHideDateMenus();
            return GLib.SOURCE_REMOVE;
        });
    }

    _isOwnActor(actor) {
        if (!this._instances)
            return false;
        for (const instance of this._instances.values()) {
            if (instance._container === actor)
                return true;
        }
        return false;
    }

    _hideDateMenuActor(actor) {
        if (!actor || !this._hiddenDateMenus || this._hiddenDateMenus.has(actor))
            return;

        const record = {
            wasVisible: actor.visible,
            visibleId: null,
            destroyId: null,
        };

        record.visibleId = actor.connect('notify::visible', () => {
            if (!this._restoringDateMenus && actor.visible)
                actor.hide();
        });

        record.destroyId = actor.connect('destroy', () => {
            this._hiddenDateMenus?.delete(actor);
        });

        this._hiddenDateMenus.set(actor, record);
        actor.hide();
    }

    _findDateMenuTargetFromClock(clockActor) {
        let cur = clockActor;
        let button = null;
        while (cur && cur !== Main.layoutManager.uiGroup) {
            const name = cur.constructor?.name ?? '';
            if (
                name.includes('DateMenuButton') ||
                (typeof cur.has_style_class_name === 'function' &&
                    cur.has_style_class_name('panel-button'))
            ) {
                button = cur;
                break;
            }
            cur = cur.get_parent();
        }

        if (!button)
            return null;

        if (button.container && button.container !== button)
            return button.container;

        const parent = button.get_parent();
        if (parent instanceof St.Bin && parent.get_n_children() === 1)
            return parent;

        return button;
    }

    _walkUiForDateMenus(actor, depth = 0) {
        if (!actor || depth > 8)
            return;
        if (
            actor === global.window_group ||
            actor === Main.layoutManager._backgroundGroup ||
            this._isOwnActor(actor)
        ) {
            return;
        }

        const ctorName = actor.constructor?.name ?? '';
        if (ctorName.includes('DateMenuButton')) {
            this._hideDateMenuActor(actor.container ?? actor);
            return;
        }

        if (
            typeof actor.has_style_class_name === 'function' &&
            actor.has_style_class_name('clock-display')
        ) {
            const target = this._findDateMenuTargetFromClock(actor);
            if (target)
                this._hideDateMenuActor(target);
            return;
        }

        if (typeof actor.get_children === 'function') {
            for (const child of actor.get_children())
                this._walkUiForDateMenus(child, depth + 1);
        }
    }

    _scanAndHideDateMenus() {
        if (this._restoringDateMenus || !this._hiddenDateMenus)
            return;

        // 1. Primary GNOME Shell top bar dateMenu
        const primaryDateMenu = Main.panel?.statusArea?.dateMenu;
        if (primaryDateMenu)
            this._hideDateMenuActor(primaryDateMenu.container ?? primaryDateMenu);

        // 2. Dash to Panel multi-monitor panels (if installed)
        if (Array.isArray(global.dashToPanel?.panels)) {
            for (const dtp of global.dashToPanel.panels) {
                const dm = dtp?.panel?.statusArea?.dateMenu ?? dtp?.statusArea?.dateMenu;
                if (dm)
                    this._hideDateMenuActor(dm.container ?? dm);
            }
        }

        // 3. Multi Monitors Add-On panels (if installed)
        if (Array.isArray(Main.mmPanel)) {
            for (const mp of Main.mmPanel) {
                const dm = mp?.statusArea?.dateMenu;
                if (dm)
                    this._hideDateMenuActor(dm.container ?? dm);
            }
        }

        // 4. Universal scan of uiGroup for any other multi-monitor panel clock buttons
        this._walkUiForDateMenus(Main.layoutManager.uiGroup, 0);
    }

    _restoreSystemDateMenu() {
        this._restoringDateMenus = true;

        if (this._dateMenuScanId) {
            GLib.Source.remove(this._dateMenuScanId);
            this._dateMenuScanId = null;
        }

        if (this._uiGroupChildAddedId) {
            try {
                Main.layoutManager.uiGroup.disconnect(this._uiGroupChildAddedId);
            } catch (_e) {
                // Ignore
            }
            this._uiGroupChildAddedId = null;
        }

        if (this._hiddenDateMenus) {
            for (const [actor, record] of this._hiddenDateMenus.entries()) {
                try {
                    if (record.visibleId)
                        actor.disconnect(record.visibleId);
                    if (record.destroyId)
                        actor.disconnect(record.destroyId);
                    if (record.wasVisible !== false)
                        actor.show();
                } catch (_e) {
                    // Actor may already be disposed
                }
            }
            this._hiddenDateMenus.clear();
            this._hiddenDateMenus = null;
        }

        this._restoringDateMenus = false;
    }

    _applyTheme() {
        if (!this._settings)
            return;

        this._notchTheme = this._settings.get_string('notch-theme') || THEME_SOLID;
        this._shelfManager?.setTheme(this._notchTheme);
        if (this._instances) {
            for (const instance of this._instances.values())
                instance.setTheme(this._notchTheme);
        }
    }

    _applyShape() {
        if (!this._settings)
            return;

        this._notchShape = this._settings.get_string('notch-shape') || SHAPE_MACOS;
        if (this._instances) {
            for (const instance of this._instances.values())
                instance.setShape(this._notchShape, true);
        }
    }

    _applyIdleWidth() {
        if (!this._settings)
            return;

        this._idleWidthKey = this._settings.get_string('idle-width') || 'default';
        if (this._instances) {
            for (const instance of this._instances.values())
                instance.setIdleWidth(this._idleWidthKey, true);
        }
    }

    _applyMascotShape() {
        if (!this._settings)
            return;

        this._mascotShape = this._settings.get_string('mascot-shape') || 'rectangle';
        if (this._instances) {
            for (const instance of this._instances.values())
                instance.setMascotShape(this._mascotShape);
        }
    }

    _applyMascotColor() {
        if (!this._settings)
            return;

        this._mascotColor = this._settings.get_string('mascot-color') || 'white';
        if (this._instances) {
            for (const instance of this._instances.values())
                instance.setMascotColor(this._mascotColor);
        }
    }

    _applyAssistantGlowColor() {
        if (!this._settings)
            return;

        this._assistantGlowColor = this._settings.get_string('assistant-glow-color') || 'blue';
        if (this._instances) {
            for (const instance of this._instances.values())
                instance.setAssistantGlowColor(this._assistantGlowColor);
        }
    }

    _applyTimeFormat() {
        if (!this._settings)
            return;

        this._use12HourTime = this._settings.get_boolean('use-12-hour-time');
        if (this._instances) {
            for (const instance of this._instances.values())
                instance.setUse12HourTime(this._use12HourTime);
        }
    }

    _applyWakeWordEnabled() {
        if (!this._settings)
            return;

        this._wakeWordEnabled = this._settings.get_boolean('wake-word-enabled');
        this._syncActiveMonitors();
    }

    disable() {
        if (this._keybindingRegistered) {
            Main.wm.removeKeybinding(MASCOT_SPOTLIGHT_KEYBINDING);
            this._keybindingRegistered = false;
        }
        this._clearVoiceTimer();
        this._clearVoiceDelayed();
        this._voiceDelayedIds = null;
        this._restoreSystemDateMenu();
        this._stopExternalDragPoll();
        this._externalDragActive = false;

        if (this._settings) {
            if (this._settingsChangedId) {
                this._settings.disconnect(this._settingsChangedId);
                this._settingsChangedId = null;
            }
            if (this._themeChangedId) {
                this._settings.disconnect(this._themeChangedId);
                this._themeChangedId = null;
            }
            if (this._shapeChangedId) {
                this._settings.disconnect(this._shapeChangedId);
                this._shapeChangedId = null;
            }
            if (this._idleWidthChangedId) {
                this._settings.disconnect(this._idleWidthChangedId);
                this._idleWidthChangedId = null;
            }
            if (this._mascotShapeChangedId) {
                this._settings.disconnect(this._mascotShapeChangedId);
                this._mascotShapeChangedId = null;
            }
            if (this._mascotColorChangedId) {
                this._settings.disconnect(this._mascotColorChangedId);
                this._mascotColorChangedId = null;
            }
            if (this._assistantGlowColorChangedId) {
                this._settings.disconnect(this._assistantGlowColorChangedId);
                this._assistantGlowColorChangedId = null;
            }
            if (this._timeFormatChangedId) {
                this._settings.disconnect(this._timeFormatChangedId);
                this._timeFormatChangedId = null;
            }
            if (this._wakeWordChangedId) {
                this._settings.disconnect(this._wakeWordChangedId);
                this._wakeWordChangedId = null;
            }
            if (this._wakeWordTextChangedId) {
                this._settings.disconnect(this._wakeWordTextChangedId);
                this._wakeWordTextChangedId = null;
            }
            if (this._assistantSoundsChangedId) {
                this._settings.disconnect(this._assistantSoundsChangedId);
                this._assistantSoundsChangedId = null;
            }
        }
        this._settings = null;

        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = null;
        }

        if (this._scaleFactorChangedId && this._themeContext) {
            this._themeContext.disconnect(this._scaleFactorChangedId);
            this._scaleFactorChangedId = null;
        }

        if (this._clockChangedId && this._wallClock) {
            this._wallClock.disconnect(this._clockChangedId);
            this._clockChangedId = null;
        }
        this._wallClock = null;

        this._shelfOwner = null;
        if (this._instances) {
            for (const instance of this._instances.values())
                instance.destroy();
            this._instances.clear();
            this._instances = null;
        }

        if (this._notificationMonitor) {
            this._notificationMonitor.destroy();
            this._notificationMonitor = null;
        }

        if (this._shelfManager) {
            this._shelfManager.destroy();
            this._shelfManager = null;
        }

        if (this._statusMonitor) {
            this._statusMonitor.destroy();
            this._statusMonitor = null;
        }

        if (this._statsMonitor) {
            this._statsMonitor.destroy();
            this._statsMonitor = null;
        }

        if (this._clipboardMonitor) {
            this._clipboardMonitor.destroy();
            this._clipboardMonitor = null;
        }

        if (this._pomodoroTimer) {
            this._pomodoroTimer.destroy();
            this._pomodoroTimer = null;
        }

        if (this._mediaMonitor) {
            this._mediaMonitor.destroy();
            this._mediaMonitor = null;
        }

        if (this._voiceMonitor) {
            this._voiceMonitor.destroy();
            this._voiceMonitor = null;
        }

        this._themeContext = null;
    }

    _getTargetMonitorIndices() {
        const monitors = Main.layoutManager.monitors ?? [];
        if (monitors.length === 0)
            return [];

        if (this._settings?.get_boolean('show-on-all-displays'))
            return monitors.map((_, i) => i);

        const primaryIdx = Main.layoutManager.primaryIndex;
        return primaryIdx >= 0 && primaryIdx < monitors.length ? [primaryIdx] : [0];
    }

    _syncMonitors() {
        if (!this._instances)
            return;

        const targetIndices = this._getTargetMonitorIndices();
        const targetSet = new Set(targetIndices);

        // Remove instances for monitors that are no longer enabled/connected
        for (const [idx, instance] of this._instances.entries()) {
            if (!targetSet.has(idx)) {
                if (this._shelfOwner === instance) {
                    this._shelfOwner = null;
                    this._shelfManager?.hide();
                }
                instance.destroy();
                this._instances.delete(idx);
            }
        }

        const currentStats = this._statsMonitor?.stats;
        const currentClipboard = this._clipboardMonitor?.items ?? [];
        const currentPomodoro = this._pomodoroTimer?.state;
        const currentNotifs = this._notificationMonitor?.history ?? [];
        const currentMedia = this._mediaMonitor?.getState();
        const currentPrivacy = this._statusMonitor?.privacyState;

        // Create instances for newly enabled monitors and refresh geometry on existing ones
        for (const idx of targetIndices) {
            let instance = this._instances.get(idx);
            if (!instance) {
                instance = new NotchInstance(this, idx);
                instance._onShelfItemsChanged(this._shelfItemCount);
                if (currentStats)
                    instance._onStatsUpdated(currentStats);
                instance._onClipboardChanged(currentClipboard);
                if (currentPomodoro)
                    instance._onPomodoroUpdated(currentPomodoro);
                instance._onNotificationHistoryChanged(currentNotifs);
                if (currentMedia)
                    instance._onMediaUpdated(currentMedia);
                if (currentPrivacy)
                    instance.setPrivacyState(currentPrivacy);
                this._instances.set(idx, instance);
            } else {
                instance._updateGeometry(false);
            }
        }

        this._syncActiveMonitors();
        this._scanAndHideDateMenus();
    }

    _getActiveAppNotifInstance() {
        if (!this._instances || this._instances.size === 0)
            return null;

        if (this._settings?.get_boolean('show-on-all-displays')) {
            try {
                const currentIdx = global.display.get_current_monitor();
                if (this._instances.has(currentIdx))
                    return this._instances.get(currentIdx);
            } catch (_e) {
                // Fall back to primary monitor
            }
        }

        const primaryIdx = Main.layoutManager.primaryIndex;
        if (this._instances.has(primaryIdx))
            return this._instances.get(primaryIdx);

        return this._instances.values().next().value ?? null;
    }

    _onInstanceExpanding(activeInstance) {
        if (!this._instances)
            return;

        for (const instance of this._instances.values()) {
            if (instance !== activeInstance && instance.isExpanded)
                instance._setExpanded(false);
        }
    }

    _claimShelf(instance) {
        this._shelfOwner = instance;
    }

    _releaseShelf(instance) {
        if (this._shelfOwner === instance) {
            this._shelfOwner = null;
            this._shelfManager?.hide();
        }
    }

    _syncActiveMonitors() {
        if (!this._instances)
            return;

        let needsStats = false;
        let needsMediaPos = false;
        let needsVoice = false;
        for (const instance of this._instances.values()) {
            if (instance.isMascotSpotlight) {
                needsVoice = true;
                continue;
            }
            if (!instance.isExpanded)
                continue;
            if (instance.activePage === PAGE_STATS)
                needsStats = true;
            else if (instance.activePage === PAGE_AUDIO)
                needsMediaPos = true;
        }

        if (this._statsMonitor) {
            if (needsStats)
                this._statsMonitor.start();
            else
                this._statsMonitor.stop();
        }

        if (this._mediaMonitor)
            this._mediaMonitor.setPositionTracking(needsMediaPos);

        if (this._voiceMonitor) {
            if (needsVoice)
                this._voiceMonitor.start('command');
            else if (this._wakeWordEnabled)
                this._voiceMonitor.start('wake');
            else
                this._voiceMonitor.stop();
        }
    }

    _onExternalDragBegin() {
        this._externalDragActive = true;
        this._startExternalDragPoll();
    }

    _onExternalDragEnd() {
        this._externalDragActive = false;
        this._stopExternalDragPoll();
        if (this._instances) {
            for (const instance of this._instances.values()) {
                if (instance.isExpanded)
                    instance._evaluateClose();
            }
        }
    }

    _startExternalDragPoll() {
        this._stopExternalDragPoll();
        this._externalDragPollId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            EXTERNAL_DRAG_POLL_MS,
            () => {
                if (!this._externalDragActive || !this._instances)
                    return GLib.SOURCE_REMOVE;

                const scaleFactor = this._themeContext?.scale_factor ?? 1;
                const [px, py] = global.get_pointer();
                const halfZone = ((EXPANDED_WIDTH / 2) + 40) * scaleFactor;
                const topDepth = 72 * scaleFactor;

                for (const instance of this._instances.values()) {
                    if (instance.isMascotSpotlight)
                        continue;

                    const monitor = instance._getMonitor();
                    if (!monitor)
                        continue;

                    const centerX = monitor.x + monitor.width / 2;
                    if (
                        py >= monitor.y &&
                        py <= monitor.y + topDepth &&
                        Math.abs(px - centerX) <= halfZone
                    ) {
                        instance._clearCloseTimeout();
                        if (!instance.isExpanded)
                            instance._setExpanded(true, PAGE_SHELF);
                        else if (instance.activePage !== PAGE_SHELF)
                            instance._setPage(PAGE_SHELF);
                        break;
                    }
                }

                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _stopExternalDragPoll() {
        if (this._externalDragPollId) {
            GLib.Source.remove(this._externalDragPollId);
            this._externalDragPollId = null;
        }
    }
}
