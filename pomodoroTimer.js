import GLib from 'gi://GLib';

const PHASES = {
    focus: {
        id: 'focus',
        label: 'Focus',
        durationSec: 25 * 60,
        color: '#ff453a',
    },
    short: {
        id: 'short',
        label: 'Short Break',
        durationSec: 5 * 60,
        color: '#30d158',
    },
    long: {
        id: 'long',
        label: 'Long Break',
        durationSec: 15 * 60,
        color: '#3b9eff',
    },
};

const PHASE_ORDER = ['focus', 'short', 'long'];
const CYCLES_BEFORE_LONG = 4;

export class PomodoroTimer {
    constructor(onUpdate, onComplete) {
        this._onUpdate = onUpdate;
        this._onComplete = onComplete;
        this._destroyed = false;

        this._phaseId = 'focus';
        this._completedFocus = 0;
        this._running = false;
        this._remainingSec = PHASES.focus.durationSec;
        this._endTimeUs = 0;
        this._tickId = null;
    }

    get state() {
        const phase = PHASES[this._phaseId];
        const remaining = Math.max(0, Math.ceil(this._getRemainingSec()));
        const total = phase.durationSec;
        const progress = total > 0 ? Math.max(0, Math.min(1, 1 - remaining / total)) : 0;

        return {
            phaseId: phase.id,
            label: phase.label,
            color: phase.color,
            running: this._running,
            remainingSec: remaining,
            totalSec: total,
            progress,
            formatted: this._formatTime(remaining),
            completedFocus: this._completedFocus,
            cyclesBeforeLong: CYCLES_BEFORE_LONG,
        };
    }

    toggle() {
        if (this._destroyed)
            return;

        if (this._running)
            this.pause();
        else
            this.start();
    }

    start() {
        if (this._destroyed || this._running)
            return;

        if (this._remainingSec <= 0)
            this._remainingSec = PHASES[this._phaseId].durationSec;

        this._running = true;
        this._endTimeUs = GLib.get_monotonic_time() + Math.round(this._remainingSec * 1_000_000);
        this._startTicker();
        this._emit();
    }

    pause() {
        if (this._destroyed || !this._running)
            return;

        this._remainingSec = Math.max(0, this._getRemainingSec());
        this._running = false;
        this._stopTicker();
        this._emit();
    }

    reset() {
        if (this._destroyed)
            return;

        this._running = false;
        this._stopTicker();
        this._remainingSec = PHASES[this._phaseId].durationSec;
        this._emit();
    }

    cyclePhase() {
        if (this._destroyed)
            return;

        const idx = PHASE_ORDER.indexOf(this._phaseId);
        const nextPhase = PHASE_ORDER[(idx + 1) % PHASE_ORDER.length];
        this._setPhase(nextPhase);
    }

    nextPhase() {
        if (this._destroyed)
            return;

        let next;
        if (this._phaseId === 'focus') {
            this._completedFocus = (this._completedFocus + 1) % CYCLES_BEFORE_LONG;
            next = this._completedFocus === 0 ? 'long' : 'short';
        } else {
            next = 'focus';
        }
        this._setPhase(next);
    }

    destroy() {
        this._destroyed = true;
        this._stopTicker();
        this._onUpdate = null;
        this._onComplete = null;
    }

    _setPhase(phaseId) {
        this._running = false;
        this._stopTicker();
        this._phaseId = PHASES[phaseId] ? phaseId : 'focus';
        this._remainingSec = PHASES[this._phaseId].durationSec;
        this._emit();
    }

    _getRemainingSec() {
        if (!this._running)
            return this._remainingSec;

        const diffUs = this._endTimeUs - GLib.get_monotonic_time();
        return Math.max(0, diffUs / 1_000_000);
    }

    _startTicker() {
        this._stopTicker();
        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            if (this._destroyed || !this._running) {
                this._tickId = null;
                return GLib.SOURCE_REMOVE;
            }

            const rem = this._getRemainingSec();
            if (rem <= 0) {
                this._handlePhaseFinished();
                return GLib.SOURCE_REMOVE;
            }

            this._emit();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopTicker() {
        if (this._tickId) {
            GLib.Source.remove(this._tickId);
            this._tickId = null;
        }
    }

    _handlePhaseFinished() {
        const finishedPhase = PHASES[this._phaseId];
        this._running = false;
        this._stopTicker();

        let nextId;
        if (this._phaseId === 'focus') {
            this._completedFocus = (this._completedFocus + 1) % CYCLES_BEFORE_LONG;
            nextId = this._completedFocus === 0 ? 'long' : 'short';
        } else {
            nextId = 'focus';
        }

        this._phaseId = nextId;
        this._remainingSec = PHASES[nextId].durationSec;
        this._emit();

        if (!this._destroyed && this._onComplete) {
            this._onComplete({
                finishedLabel: finishedPhase.label,
                nextLabel: PHASES[nextId].label,
                color: finishedPhase.color,
            });
        }
    }

    _formatTime(totalSec) {
        const mins = Math.floor(totalSec / 60);
        const secs = totalSec % 60;
        return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }

    _emit() {
        if (!this._destroyed && this._onUpdate)
            this._onUpdate(this.state);
    }
}
