import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const POLL_INTERVAL_MS = 1500;
const FAST_CPU_SAMPLE_MS = 350;

function clampPercent(value) {
    if (typeof value !== 'number' || Number.isNaN(value))
        return null;
    return Math.max(0, Math.min(100, Math.round(value)));
}

function readSmallFileSync(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        if (!ok || !bytes)
            return null;
        return new TextDecoder().decode(bytes).trim();
    } catch (_e) {
        return null;
    }
}

function parseIntFile(path) {
    const raw = readSmallFileSync(path);
    if (raw === null || raw === '')
        return null;
    const val = parseInt(raw, 10);
    return Number.isNaN(val) ? null : val;
}

export class StatsMonitor {
    constructor(onUpdate) {
        this._onUpdate = onUpdate;
        this._destroyed = false;
        this._active = false;
        this._cancellable = new Gio.Cancellable();
        this._decoder = new TextDecoder();

        this._pollId = null;
        this._fastCpuId = null;

        this._prevCpu = null;
        this._nvidiaSmiPath = GLib.find_program_in_path('nvidia-smi');
        this._nvidiaInFlight = false;

        this._stats = {
            cpu: null,
            ram: null,
            ssd: null,
            gpu: null,
        };
    }

    get stats() {
        return {...this._stats};
    }

    primeBaseline() {
        if (this._destroyed || this._prevCpu)
            return;
        this._sampleCpu(false);
    }

    start() {
        if (this._destroyed || this._active)
            return;

        this._active = true;
        const hadBaseline = Boolean(this._prevCpu);

        this._sampleAll();

        if (!hadBaseline) {
            this._clearFastCpuTimer();
            this._fastCpuId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                FAST_CPU_SAMPLE_MS,
                () => {
                    this._fastCpuId = null;
                    if (this._active && !this._destroyed)
                        this._sampleCpu(true);
                    return GLib.SOURCE_REMOVE;
                }
            );
        }

        this._clearPollTimer();
        this._pollId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            POLL_INTERVAL_MS,
            () => {
                if (!this._active || this._destroyed) {
                    this._pollId = null;
                    return GLib.SOURCE_REMOVE;
                }
                this._sampleAll();
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    stop() {
        this._active = false;
        this._clearPollTimer();
        this._clearFastCpuTimer();
    }

    destroy() {
        this._destroyed = true;
        this.stop();

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        this._onUpdate = null;
    }

    _clearPollTimer() {
        if (this._pollId) {
            GLib.Source.remove(this._pollId);
            this._pollId = null;
        }
    }

    _clearFastCpuTimer() {
        if (this._fastCpuId) {
            GLib.Source.remove(this._fastCpuId);
            this._fastCpuId = null;
        }
    }

    _emit() {
        if (!this._destroyed && this._onUpdate)
            this._onUpdate({...this._stats});
    }

    _sampleAll() {
        this._sampleCpu(true);
        this._sampleRam();
        this._sampleSsd();
        this._sampleGpu();
    }

    _sampleCpu(notify) {
        const file = Gio.File.new_for_path('/proc/stat');
        file.load_contents_async(this._cancellable, (f, res) => {
            if (this._destroyed)
                return;

            let contents;
            try {
                const [ok, bytes] = f.load_contents_finish(res);
                if (!ok || !bytes)
                    return;
                contents = this._decoder.decode(bytes);
            } catch (_e) {
                return;
            }

            const firstLine = contents.split('\n', 1)[0];
            if (!firstLine || !firstLine.startsWith('cpu '))
                return;

            const parts = firstLine.trim().split(/\s+/).slice(1).map(v => parseInt(v, 10));
            if (parts.length < 4 || parts.some(Number.isNaN))
                return;

            const user = parts[0] ?? 0;
            const nice = parts[1] ?? 0;
            const system = parts[2] ?? 0;
            const idle = parts[3] ?? 0;
            const iowait = parts[4] ?? 0;
            const irq = parts[5] ?? 0;
            const softirq = parts[6] ?? 0;
            const steal = parts[7] ?? 0;

            const idleAll = idle + iowait;
            const nonIdle = user + nice + system + irq + softirq + steal;
            const total = idleAll + nonIdle;

            if (this._prevCpu && total > this._prevCpu.total) {
                const deltaTotal = total - this._prevCpu.total;
                const deltaIdle = idleAll - this._prevCpu.idle;
                const pct = clampPercent(((deltaTotal - deltaIdle) / deltaTotal) * 100);
                if (pct !== null) {
                    this._stats.cpu = pct;
                    if (notify && this._active)
                        this._emit();
                }
            }

            this._prevCpu = {total, idle: idleAll};
        });
    }

    _sampleRam() {
        const file = Gio.File.new_for_path('/proc/meminfo');
        file.load_contents_async(this._cancellable, (f, res) => {
            if (this._destroyed)
                return;

            let contents;
            try {
                const [ok, bytes] = f.load_contents_finish(res);
                if (!ok || !bytes)
                    return;
                contents = this._decoder.decode(bytes);
            } catch (_e) {
                return;
            }

            let memTotal = null;
            let memAvailable = null;
            let memFree = 0;
            let buffers = 0;
            let cached = 0;

            for (const line of contents.split('\n')) {
                if (line.startsWith('MemTotal:'))
                    memTotal = parseInt(line.slice(9).trim(), 10);
                else if (line.startsWith('MemAvailable:'))
                    memAvailable = parseInt(line.slice(13).trim(), 10);
                else if (line.startsWith('MemFree:'))
                    memFree = parseInt(line.slice(8).trim(), 10) || 0;
                else if (line.startsWith('Buffers:'))
                    buffers = parseInt(line.slice(8).trim(), 10) || 0;
                else if (line.startsWith('Cached:'))
                    cached = parseInt(line.slice(7).trim(), 10) || 0;
            }

            if (!memTotal || memTotal <= 0)
                return;

            const avail = memAvailable !== null && !Number.isNaN(memAvailable)
                ? memAvailable
                : memFree + buffers + cached;
            const used = Math.max(0, memTotal - avail);
            const pct = clampPercent((used / memTotal) * 100);

            if (pct !== null) {
                this._stats.ram = pct;
                if (this._active)
                    this._emit();
            }
        });
    }

    _sampleSsd() {
        const root = Gio.File.new_for_path('/');
        root.query_filesystem_info_async(
            'filesystem::size,filesystem::used,filesystem::free',
            GLib.PRIORITY_DEFAULT,
            this._cancellable,
            (file, res) => {
                if (this._destroyed)
                    return;

                let info;
                try {
                    info = file.query_filesystem_info_finish(res);
                } catch (_e) {
                    return;
                }

                if (!info)
                    return;

                const size = info.has_attribute('filesystem::size')
                    ? info.get_attribute_uint64('filesystem::size')
                    : 0;
                if (size <= 0)
                    return;

                let used = null;
                if (info.has_attribute('filesystem::used')) {
                    used = info.get_attribute_uint64('filesystem::used');
                } else if (info.has_attribute('filesystem::free')) {
                    used = Math.max(0, size - info.get_attribute_uint64('filesystem::free'));
                }

                if (used === null)
                    return;

                const pct = clampPercent((used / size) * 100);
                if (pct !== null) {
                    this._stats.ssd = pct;
                    if (this._active)
                        this._emit();
                }
            }
        );
    }

    _sampleGpu() {
        const drmDir = Gio.File.new_for_path('/sys/class/drm');
        const readings = [];
        let hasActiveNvidia = false;
        let sawAnyCard = false;

        try {
            const enumerator = drmDir.enumerate_children(
                'standard::name',
                Gio.FileQueryInfoFlags.NONE,
                null
            );

            let info;
            while ((info = enumerator.next_file(null)) !== null) {
                const name = info.get_name();
                if (!/^card\d+$/.test(name))
                    continue;

                sawAnyCard = true;
                const cardPath = `/sys/class/drm/${name}`;
                const devPath = `${cardPath}/device`;

                const runtimeStatus = readSmallFileSync(`${devPath}/power/runtime_status`);
                if (runtimeStatus === 'suspended') {
                    readings.push(0);
                    continue;
                }

                // 1. Direct DRM busy percent (AMD amdgpu & drivers exposing gpu_busy_percent)
                const busy = parseIntFile(`${devPath}/gpu_busy_percent`);
                if (busy !== null) {
                    readings.push(clampPercent(busy));
                    continue;
                }

                // 2. Intel i915 modern sysfs (gt/gt0/rps_*)
                const intelModern = this._readFreqUtilization(
                    `${cardPath}/gt/gt0/rps_act_freq_mhz`,
                    `${cardPath}/gt/gt0/rps_cur_freq_mhz`,
                    `${cardPath}/gt/gt0/rps_min_freq_mhz`,
                    `${cardPath}/gt/gt0/rps_max_freq_mhz`
                );
                if (intelModern !== null) {
                    readings.push(intelModern);
                    continue;
                }

                // 3. Intel i915 legacy sysfs (gt_*_freq_mhz)
                const intelLegacy = this._readFreqUtilization(
                    `${cardPath}/gt_act_freq_mhz`,
                    `${cardPath}/gt_cur_freq_mhz`,
                    `${cardPath}/gt_min_freq_mhz`,
                    `${cardPath}/gt_max_freq_mhz`
                );
                if (intelLegacy !== null) {
                    readings.push(intelLegacy);
                    continue;
                }

                // 4. Intel xe sysfs (device/tile0/gt0/freq0/*)
                const intelXe = this._readFreqUtilization(
                    `${devPath}/tile0/gt0/freq0/act_freq`,
                    `${devPath}/tile0/gt0/freq0/cur_freq`,
                    `${devPath}/tile0/gt0/freq0/min_freq`,
                    `${devPath}/tile0/gt0/freq0/max_freq`
                );
                if (intelXe !== null) {
                    readings.push(intelXe);
                    continue;
                }

                const vendor = readSmallFileSync(`${devPath}/vendor`)?.toLowerCase();
                if (vendor === '0x10de')
                    hasActiveNvidia = true;
            }
            enumerator.close(null);
        } catch (_e) {
            // /sys/class/drm unavailable
        }

        if (hasActiveNvidia && this._nvidiaSmiPath) {
            this._sampleNvidiaSmi(readings);
            return;
        }

        if (readings.length > 0) {
            this._stats.gpu = Math.max(...readings);
            if (this._active)
                this._emit();
        } else if (!sawAnyCard && this._nvidiaSmiPath) {
            this._sampleNvidiaSmi([]);
        } else if (this._stats.gpu !== null) {
            this._stats.gpu = null;
            if (this._active)
                this._emit();
        }
    }

    _readFreqUtilization(actPath, curPath, minPath, maxPath) {
        const maxFreq = parseIntFile(maxPath);
        if (!maxFreq || maxFreq <= 0)
            return null;

        const actFreq = parseIntFile(actPath);
        if (actFreq !== null)
            return clampPercent((actFreq / maxFreq) * 100);

        const curFreq = parseIntFile(curPath);
        if (curFreq === null)
            return null;

        const minFreq = parseIntFile(minPath) ?? 0;
        if (maxFreq > minFreq)
            return clampPercent(((curFreq - minFreq) / (maxFreq - minFreq)) * 100);

        return clampPercent((curFreq / maxFreq) * 100);
    }

    _sampleNvidiaSmi(existingReadings) {
        if (this._nvidiaInFlight || !this._nvidiaSmiPath || this._destroyed)
            return;

        this._nvidiaInFlight = true;
        try {
            const proc = Gio.Subprocess.new(
                [
                    this._nvidiaSmiPath,
                    '--query-gpu=utilization.gpu',
                    '--format=csv,noheader,nounits',
                ],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );

            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                this._nvidiaInFlight = false;
                if (this._destroyed)
                    return;

                let stdout = '';
                try {
                    const [ok, out] = p.communicate_utf8_finish(res);
                    if (ok && out)
                        stdout = out;
                } catch (_e) {
                    return;
                }

                const readings = [...existingReadings];
                for (const line of stdout.split('\n')) {
                    const val = parseInt(line.trim(), 10);
                    if (!Number.isNaN(val))
                        readings.push(clampPercent(val));
                }

                if (readings.length > 0) {
                    this._stats.gpu = Math.max(...readings);
                    if (this._active)
                        this._emit();
                }
            });
        } catch (_e) {
            this._nvidiaInFlight = false;
        }
    }
}
