import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const GENERIC_EXECUTABLES = new Set([
    'bash',
    'dash',
    'electron',
    'env',
    'flatpak',
    'gio',
    'java',
    'node',
    'python',
    'python3',
    'sh',
    'snap',
    'xdg-open',
]);

const GENERIC_ID_SEGMENTS = new Set([
    'app',
    'application',
    'bin',
    'client',
    'default',
    'desktop',
    'gui',
    'launcher',
    'main',
    'ui',
]);

const SPOKEN_APP_ALIASES = {
    'vs code': ['visual studio code', 'code'],
    'vscode': ['visual studio code', 'code'],
    'v s code': ['visual studio code', 'code'],
    'file manager': ['files', 'nautilus'],
    'file explorer': ['files', 'nautilus'],
    'explorer': ['files', 'nautilus'],
    'system settings': ['settings'],
    'control center': ['settings'],
    'gnome settings': ['settings'],
    'text editor': ['text editor', 'gedit'],
    'note pad': ['text editor', 'notepad'],
    'notepad': ['text editor', 'notepad'],
    'terminal': ['terminal', 'ptyxis', 'console', 'gnome terminal'],
    'command prompt': ['terminal', 'ptyxis', 'console'],
    'store': ['software'],
    'app store': ['software'],
    'software center': ['software'],
};

const SPECIAL_FOLDERS = {
    'downloads': GLib.UserDirectory.DIRECTORY_DOWNLOAD,
    'download': GLib.UserDirectory.DIRECTORY_DOWNLOAD,
    'documents': GLib.UserDirectory.DIRECTORY_DOCUMENTS,
    'document': GLib.UserDirectory.DIRECTORY_DOCUMENTS,
    'pictures': GLib.UserDirectory.DIRECTORY_PICTURES,
    'picture': GLib.UserDirectory.DIRECTORY_PICTURES,
    'desktop': GLib.UserDirectory.DIRECTORY_DESKTOP,
    'music': GLib.UserDirectory.DIRECTORY_MUSIC,
    'videos': GLib.UserDirectory.DIRECTORY_VIDEOS,
    'video': GLib.UserDirectory.DIRECTORY_VIDEOS,
    'home': 'HOME',
};

const LOCAL_FILE_EXTENSIONS = new Set([
    'pdf', 'txt', 'md', 'markdown', 'rtf', 'log', 'doc', 'docx', 'odt',
    'xls', 'xlsx', 'ods', 'csv', 'tsv', 'ppt', 'pptx', 'odp',
    'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'heic',
    'mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v',
    'mp3', 'flac', 'ogg', 'opus', 'm4a', 'wav', 'aac',
    'zip', 'tar', 'gz', 'bz2', 'xz', '7z', 'rar',
    'py', 'js', 'ts', 'jsx', 'tsx', 'json', 'yaml', 'yml', 'toml',
    'xml', 'html', 'css', 'c', 'cpp', 'h', 'rs', 'go', 'java', 'sh', 'sql',
]);

const IMAGE_CONVERT_TYPES = {
    'png': 'png',
    'p n g': 'png',
    'ping': 'png',
    'jpg': 'jpg',
    'j p g': 'jpg',
    'jpeg': 'jpeg',
    'j peg': 'jpeg',
    'jay peg': 'jpeg',
    'webp': 'webp',
    'web p': 'webp',
    'ico': 'ico',
    'i c o': 'ico',
    'icon': 'ico',
    'bmp': 'bmp',
    'b m p': 'bmp',
    'bitmap': 'bmp',
    'gif': 'gif',
    'jif': 'gif',
    'tiff': 'tiff',
    'tif': 'tif',
    'avif': 'avif',
    'tga': 'tga',
    'ppm': 'ppm',
};

function parseSpokenImageType(rawType) {
    if (!rawType)
        return null;
    const cleaned = rawType
        .toLowerCase()
        .replace(/^(?:a|an)\s+/i, '')
        .replace(/^(?:dot\s+|\.)+/i, '')
        .replace(/\s+(?:file|image|format)$/i, '')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned)
        return null;
    return IMAGE_CONVERT_TYPES[cleaned] ?? IMAGE_CONVERT_TYPES[cleaned.replace(/\s+/g, '')] ?? null;
}

const TERMINAL_CANDIDATES = [
    {
        bin: 'ptyxis',
        desktopIds: ['org.gnome.Ptyxis.desktop', 'app.devsuite.Ptyxis.desktop'],
        args: dir => ['--new-window', '-d', dir],
    },
    {
        bin: 'kgx',
        desktopIds: ['org.gnome.Console.desktop'],
        args: dir => [`--working-directory=${dir}`],
    },
    {
        bin: 'gnome-terminal',
        desktopIds: ['org.gnome.Terminal.desktop'],
        args: dir => [`--working-directory=${dir}`],
    },
    {
        bin: 'ghostty',
        desktopIds: ['com.mitchellh.ghostty.desktop'],
        args: dir => [`--working-directory=${dir}`],
    },
    {
        bin: 'kitty',
        desktopIds: ['kitty.desktop'],
        args: dir => ['--directory', dir],
    },
    {
        bin: 'alacritty',
        desktopIds: ['Alacritty.desktop', 'org.alacritty.Alacritty.desktop'],
        args: dir => ['--working-directory', dir],
    },
    {
        bin: 'wezterm',
        desktopIds: ['org.wezfurlong.wezterm.desktop'],
        args: dir => ['start', '--cwd', dir],
    },
    {
        bin: 'blackbox',
        desktopIds: ['com.raggesilver.BlackBox.desktop'],
        args: dir => ['--working-directory', dir],
    },
    {
        bin: 'tilix',
        desktopIds: ['com.gexperts.Tilix.desktop'],
        args: dir => [`--working-directory=${dir}`],
    },
    {
        bin: 'foot',
        desktopIds: ['foot.desktop'],
        args: dir => ['-D', dir],
    },
    {
        bin: 'konsole',
        desktopIds: ['org.kde.konsole.desktop'],
        args: dir => ['--workdir', dir],
    },
    {
        bin: 'xfce4-terminal',
        desktopIds: ['xfce4-terminal.desktop'],
        args: dir => [`--working-directory=${dir}`],
    },
    {
        bin: 'terminator',
        desktopIds: ['terminator.desktop'],
        args: dir => [`--working-directory=${dir}`],
    },
    {
        bin: 'x-terminal-emulator',
        desktopIds: [],
        args: () => [],
    },
];

const NUMBER_WORDS = {
    zero: 0,
    oh: 0,
    one: 1,
    first: 1,
    two: 2,
    second: 2,
    three: 3,
    third: 3,
    four: 4,
    fourth: 4,
    five: 5,
    fifth: 5,
    six: 6,
    sixth: 6,
    seven: 7,
    seventh: 7,
    eight: 8,
    eighth: 8,
    nine: 9,
    ninth: 9,
    ten: 10,
    tenth: 10,
    eleven: 11,
    twelve: 12,
    thirteen: 13,
    fourteen: 14,
    fifteen: 15,
    sixteen: 16,
    seventeen: 17,
    eighteen: 18,
    nineteen: 19,
    twenty: 20,
    thirty: 30,
    forty: 40,
    fifty: 50,
    sixty: 60,
    seventy: 70,
    eighty: 80,
    ninety: 90,
};

const SCALE_WORDS = {
    hundred: 100,
    thousand: 1000,
    million: 1_000_000,
};

export function normalizeAppText(str) {
    return (str ?? '')
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/['’`]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function editDistance(a, b) {
    if (a === b)
        return 0;
    const al = a.length;
    const bl = b.length;
    if (Math.abs(al - bl) > 2)
        return 3;

    const prev = new Array(bl + 1);
    const curr = new Array(bl + 1);
    for (let j = 0; j <= bl; j++)
        prev[j] = j;

    for (let i = 1; i <= al; i++) {
        curr[0] = i;
        let rowMin = curr[0];
        for (let j = 1; j <= bl; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
            if (curr[j] < rowMin)
                rowMin = curr[j];
        }
        if (rowMin > 2)
            return 3;
        for (let j = 0; j <= bl; j++)
            prev[j] = curr[j];
    }
    return prev[bl];
}

// Convert spoken number phrases (e.g. "twenty five", "one hundred and fifty") into digits
export function parseSpokenNumber(text) {
    if (!text)
        return null;

    const raw = text.trim().toLowerCase().replace(/%/g, '').replace(/,/g, '');
    if (/^-?\d+(?:\.\d+)?$/.test(raw))
        return Number(raw);

    if (raw === 'max' || raw === 'maximum' || raw === 'full')
        return 100;
    if (raw === 'half')
        return 50;
    if (raw === 'min' || raw === 'minimum')
        return 0;

    const tokens = raw.replace(/-/g, ' ').split(/\s+/).filter(Boolean);
    if (tokens.length === 0)
        return null;

    let total = 0;
    let current = 0;
    let seen = false;

    for (const tok of tokens) {
        if (tok === 'and' || tok === 'a' || tok === 'an') {
            if (tok === 'a' || tok === 'an') {
                current = 1;
                seen = true;
            }
            continue;
        }
        if (/^\d+(?:\.\d+)?$/.test(tok)) {
            current += Number(tok);
            seen = true;
        } else if (tok in NUMBER_WORDS) {
            current += NUMBER_WORDS[tok];
            seen = true;
        } else if (tok === 'hundred') {
            current = (current || 1) * 100;
            seen = true;
        } else if (tok in SCALE_WORDS) {
            total += (current || 1) * SCALE_WORDS[tok];
            current = 0;
            seen = true;
        } else {
            return null;
        }
    }

    return seen ? total + current : null;
}

function replaceSpokenNumberRuns(str) {
    const words = str.split(/\s+/);
    const out = [];
    let i = 0;

    const isNumWord = w =>
        w in NUMBER_WORDS || w in SCALE_WORDS || w === 'and';

    while (i < words.length) {
        if (words[i] in NUMBER_WORDS || words[i] in SCALE_WORDS) {
            let j = i;
            while (j < words.length && isNumWord(words[j]))
                j++;
            // Trim trailing "and"
            while (j > i && words[j - 1] === 'and')
                j--;
            const slice = words.slice(i, j).join(' ');
            const val = parseSpokenNumber(slice);
            if (val !== null) {
                out.push(String(val));
                i = j;
                continue;
            }
        }
        out.push(words[i]);
        i++;
    }

    return out.join(' ');
}

export function parseSpokenDurationSeconds(raw) {
    if (!raw)
        return null;

    let s = raw
        .toLowerCase()
        .replace(/[-,]/g, ' ')
        .replace(/\band\s+a\s+half\b/g, ' .5 ')
        .replace(/\bhalf\s+(?:a|an)\s+(hour|minute|min)\b/g, (_, unit) =>
            unit === 'hour' ? ' 30 minutes ' : ' 30 seconds '
        )
        .replace(/\b(?:a|an)\s+(second|sec|minute|min|hour|hr)\b/g, ' 1 $1 ')
        .replace(/\s+/g, ' ')
        .trim();

    s = replaceSpokenNumberRuns(s);
    // Handle "1 .5 minutes" -> "1.5 minutes"
    s = s.replace(/(\d+)\s+\.5\b/g, '$1.5');

    const unitRegex = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/g;
    let totalSec = 0;
    let matchedAny = false;
    let m;

    while ((m = unitRegex.exec(s)) !== null) {
        const val = Number(m[1]);
        const unit = m[2];
        if (!Number.isFinite(val) || val < 0)
            continue;
        matchedAny = true;
        if (unit.startsWith('h'))
            totalSec += val * 3600;
        else if (unit.startsWith('m'))
            totalSec += val * 60;
        else
            totalSec += val;
    }

    if (!matchedAny || totalSec <= 0)
        return null;

    return Math.min(24 * 3600, Math.round(totalSec));
}

export function formatTimerDuration(totalSec) {
    const secs = Math.max(0, Math.round(totalSec));
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    if (h > 0)
        return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${m}:${String(s).padStart(2, '0')}`;
}

// Safe recursive-descent arithmetic evaluator (zero eval)
export function evaluateVoiceCalculation(rawExpr) {
    if (!rawExpr)
        return null;

    let expr = rawExpr
        .toLowerCase()
        .replace(/,/g, '')
        .replace(/×/g, ' * ')
        .replace(/÷/g, ' / ')
        .replace(/−/g, ' - ')
        .replace(/\bmultiplied\s+by\b/g, ' * ')
        .replace(/\bdivided\s+by\b/g, ' / ')
        .replace(/\bto\s+the\s+power\s+of\b/g, ' ^ ')
        .replace(/\braised\s+to\s+(?:the\s+)?/g, ' ^ ')
        .replace(/\bsquared\b/g, ' ^ 2 ')
        .replace(/\bcubed\b/g, ' ^ 3 ')
        .replace(/\bpercent\s+of\b/g, ' * 0.01 * ')
        .replace(/\bpercent\b/g, ' * 0.01 ')
        .replace(/%\s*of\b/g, ' * 0.01 * ')
        .replace(/%/g, ' * 0.01 ')
        .replace(/\bplus\b|\badd\b/g, ' + ')
        .replace(/\bminus\b|\bsubtract\b/g, ' - ')
        .replace(/\btimes\b|\bby\b/g, ' * ')
        .replace(/\bover\b/g, ' / ')
        .replace(/\bmodulo\b|\bmod\b/g, ' % ')
        .replace(/\bpoint\b/g, '.')
        .replace(/(\d+)\s*x\s*(\d+)/g, '$1 * $2')
        .replace(/\s+/g, ' ')
        .trim();

    expr = replaceSpokenNumberRuns(expr);
    // Re-check "24 x 17" after number words are converted
    expr = expr.replace(/(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)/g, '$1 * $2');
    expr = expr.replace(/\s*\.\s*/g, '.');

    // Tokenize strictly into numbers and math operators
    const tokens = [];
    let i = 0;
    while (i < expr.length) {
        const ch = expr[i];
        if (ch === ' ' || ch === '\t') {
            i++;
            continue;
        }
        if ((ch >= '0' && ch <= '9') || ch === '.') {
            let j = i;
            let dotCount = 0;
            while (j < expr.length && ((expr[j] >= '0' && expr[j] <= '9') || expr[j] === '.')) {
                if (expr[j] === '.')
                    dotCount++;
                j++;
            }
            if (dotCount > 1)
                return null;
            const num = Number(expr.slice(i, j));
            if (!Number.isFinite(num))
                return null;
            tokens.push({type: 'num', value: num});
            i = j;
            continue;
        }
        if ('+-*/^%()'.includes(ch)) {
            tokens.push({type: 'op', value: ch});
            i++;
            continue;
        }
        return null;
    }

    if (tokens.length === 0)
        return null;

    // Require at least one operator so plain statements like "what is 5" aren't treated as math
    if (!tokens.some(t => t.type === 'op'))
        return null;

    let pos = 0;
    const peek = () => tokens[pos] ?? null;
    const consume = () => tokens[pos++];

    function parseExpr() {
        let left = parseTerm();
        if (left === null)
            return null;
        while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
            const op = consume().value;
            const right = parseTerm();
            if (right === null)
                return null;
            left = op === '+' ? left + right : left - right;
        }
        return left;
    }

    function parseTerm() {
        let left = parsePower();
        if (left === null)
            return null;
        while (
            peek()?.type === 'op' &&
            (peek().value === '*' || peek().value === '/' || peek().value === '%')
        ) {
            const op = consume().value;
            const right = parsePower();
            if (right === null)
                return null;
            if (op === '*')
                left *= right;
            else if (op === '/') {
                if (right === 0)
                    return null;
                left /= right;
            } else {
                if (right === 0)
                    return null;
                left %= right;
            }
        }
        return left;
    }

    function parsePower() {
        let base = parseUnary();
        if (base === null)
            return null;
        if (peek()?.type === 'op' && peek().value === '^') {
            consume();
            const exp = parsePower();
            if (exp === null)
                return null;
            base = Math.pow(base, exp);
        }
        return base;
    }

    function parseUnary() {
        if (peek()?.type === 'op' && peek().value === '+') {
            consume();
            return parseUnary();
        }
        if (peek()?.type === 'op' && peek().value === '-') {
            consume();
            const val = parseUnary();
            return val === null ? null : -val;
        }
        return parsePrimary();
    }

    function parsePrimary() {
        const tok = peek();
        if (!tok)
            return null;
        if (tok.type === 'num') {
            consume();
            return tok.value;
        }
        if (tok.type === 'op' && tok.value === '(') {
            consume();
            const val = parseExpr();
            if (val === null || peek()?.value !== ')')
                return null;
            consume();
            return val;
        }
        return null;
    }

    const result = parseExpr();
    if (result === null || pos !== tokens.length || !Number.isFinite(result))
        return null;

    const rounded = Math.round(result * 1_000_000) / 1_000_000;
    const formattedResult = Number.isInteger(rounded)
        ? rounded.toLocaleString('en-US')
        : String(rounded);

    const prettyExpr = tokens
        .map(t => {
            if (t.type === 'num')
                return String(t.value);
            if (t.value === '*')
                return '×';
            if (t.value === '/')
                return '÷';
            return t.value;
        })
        .join(' ')
        .replace(/\(\s+/g, '(')
        .replace(/\s+\)/g, ')');

    return {
        value: rounded,
        formatted: `${prettyExpr} = ${formattedResult}`,
    };
}

// --- Installed App & Folder Resolution ---

function buildQueryVariants(rawQuery) {
    const base = normalizeAppText(rawQuery);
    if (!base)
        return [];

    const variants = [];
    const addVariant = v => {
        const norm = normalizeAppText(v);
        if (norm && !variants.includes(norm))
            variants.push(norm);
    };

    addVariant(base);

    const noArticle = base.replace(/^(?:the|my|a|an)\s+/, '');
    addVariant(noArticle);

    const noSuffix = noArticle.replace(/\s+(?:app|application|program)$/, '');
    addVariant(noSuffix);

    for (const candidate of [...variants]) {
        const aliases = SPOKEN_APP_ALIASES[candidate];
        if (aliases) {
            for (const alias of aliases)
                addVariant(alias);
        }
    }

    return variants;
}

function extractIdTokens(desktopId) {
    const stem = (desktopId ?? '').replace(/\.desktop$/i, '');
    if (!stem)
        return [];

    if (/^(?:chrome|chromium|brave|msedge)-[a-z0-9]{16,}/i.test(stem))
        return [];

    const parts = stem.split('.').map(p => normalizeAppText(p)).filter(Boolean);
    if (parts.length === 0)
        return [];

    const tokens = [];
    const last = parts[parts.length - 1];
    if (last && !GENERIC_ID_SEGMENTS.has(last))
        tokens.push(last);

    if (parts.length >= 2 && GENERIC_ID_SEGMENTS.has(last)) {
        const prev = parts[parts.length - 2];
        if (prev && !GENERIC_ID_SEGMENTS.has(prev))
            tokens.push(prev);
    }

    return tokens;
}

function extractExecToken(appInfo, desktopId) {
    if (/^(?:chrome|chromium|brave|msedge)-[a-z0-9]{16,}/i.test(desktopId ?? ''))
        return '';

    const exec = appInfo.get_executable?.() ?? '';
    if (!exec)
        return '';

    const base = GLib.path_get_basename(exec);
    const norm = normalizeAppText(base);
    if (!norm || GENERIC_EXECUTABLES.has(norm))
        return '';

    return norm;
}

function hasWholeWordSequence(haystackWords, needleWords) {
    if (needleWords.length === 0 || needleWords.length > haystackWords.length)
        return -1;

    for (let i = 0; i <= haystackWords.length - needleWords.length; i++) {
        let ok = true;
        for (let j = 0; j < needleWords.length; j++) {
            if (haystackWords[i + j] !== needleWords[j]) {
                ok = false;
                break;
            }
        }
        if (ok)
            return i;
    }
    return -1;
}

function scoreAppForQuery(query, appInfo) {
    const qCompact = query.replace(/\s+/g, '');
    const qWords = query.split(' ').filter(Boolean);
    if (!qCompact)
        return 0;

    const desktopId = appInfo.get_id?.() ?? '';
    const isWebApp = /^(?:chrome|chromium|brave|msedge)-[a-z0-9]{16,}/i.test(desktopId);

    const name = normalizeAppText(appInfo.get_name?.() ?? '');
    const displayName = normalizeAppText(appInfo.get_display_name?.() ?? '');
    const nameCompact = name.replace(/\s+/g, '');
    const displayCompact = displayName.replace(/\s+/g, '');

    if (
        (name && (name === query || nameCompact === qCompact)) ||
        (displayName && (displayName === query || displayCompact === qCompact))
    ) {
        return isWebApp ? 99 : 100;
    }

    if (qCompact.length >= 2) {
        const idTokens = extractIdTokens(desktopId);
        for (const tok of idTokens) {
            if (tok === query || tok.replace(/\s+/g, '') === qCompact)
                return 94;
        }

        const execTok = extractExecToken(appInfo, desktopId);
        if (execTok && (execTok === query || execTok.replace(/\s+/g, '') === qCompact))
            return 92;
    }

    if (qCompact.length >= 2) {
        for (const target of [name, displayName]) {
            if (!target)
                continue;
            const targetWords = target.split(' ').filter(Boolean);
            const seqIdx = hasWholeWordSequence(targetWords, qWords);
            if (seqIdx === 0)
                return isWebApp ? 86 : 88;
            if (seqIdx > 0)
                return isWebApp ? 82 : 84;

            if (qWords.length > 1 && qWords.every(w => targetWords.includes(w)))
                return 80;
        }
    }

    const genericName = normalizeAppText(
        typeof appInfo.get_generic_name === 'function' ? appInfo.get_generic_name() : ''
    );
    if (genericName && qCompact.length >= 3) {
        if (genericName === query || genericName.replace(/\s+/g, '') === qCompact)
            return 76;
    }

    if (qCompact.length >= 3 && typeof appInfo.get_keywords === 'function') {
        const keywords = appInfo.get_keywords() ?? [];
        for (const kw of keywords) {
            const normKw = normalizeAppText(kw);
            if (normKw && (normKw === query || normKw.replace(/\s+/g, '') === qCompact))
                return 70;
        }
    }

    if (qCompact.length >= 5) {
        const maxDist = qCompact.length >= 9 ? 2 : 1;
        const targets = [
            nameCompact,
            displayCompact,
            ...extractIdTokens(desktopId).map(t => t.replace(/\s+/g, '')),
        ];
        for (const targetCompact of targets) {
            if (!targetCompact)
                continue;
            const d = editDistance(qCompact, targetCompact);
            if (d <= maxDist)
                return d === 1 ? 64 : 60;
        }
    }

    return 0;
}

export function findInstalledApp(rawQuery) {
    const variants = buildQueryVariants(rawQuery);
    if (variants.length === 0)
        return null;

    const allApps = Gio.AppInfo.get_all().filter(info => {
        try {
            return info && info.should_show();
        } catch (_e) {
            return false;
        }
    });

    let bestApp = null;
    let bestScore = 0;

    for (let vi = 0; vi < variants.length; vi++) {
        const query = variants[vi];
        const variantPenalty = vi * 0.5;

        for (const appInfo of allApps) {
            const rawScore = scoreAppForQuery(query, appInfo);
            if (rawScore <= 0)
                continue;

            const score = rawScore - variantPenalty;
            if (score > bestScore) {
                bestScore = score;
                bestApp = appInfo;
            }
        }
    }

    return bestApp;
}

export function findSpecialFolder(rawQuery) {
    let norm = normalizeAppText(rawQuery);
    norm = norm.replace(/^(?:the|my)\s+/, '');
    norm = norm.replace(/\s+(?:folder|directory)$/, '');

    if (!(norm in SPECIAL_FOLDERS))
        return null;

    const spec = SPECIAL_FOLDERS[norm];
    const path = spec === 'HOME' ? GLib.get_home_dir() : GLib.get_user_special_dir(spec);
    if (!path)
        return null;

    const file = Gio.File.new_for_path(path);
    return file.query_exists(null) ? {name: norm, uri: file.get_uri()} : null;
}

export function launchInstalledApp(appInfo) {
    if (!appInfo)
        return false;

    try {
        const appId = appInfo.get_id?.();
        if (appId) {
            const shellApp = Shell.AppSystem.get_default()?.lookup_app(appId);
            if (shellApp) {
                shellApp.activate();
                return true;
            }
        }
    } catch (_e) {
        // Fall back to Gio.AppInfo.launch
    }

    try {
        const context = global.create_app_launch_context(0, -1);
        appInfo.launch([], context);
        return true;
    } catch (_e) {
        return false;
    }
}

function scoreWindowAppCandidate(query, {name, id, wmClass, wmInstance}) {
    const qCompact = query.replace(/\s+/g, '');
    const qWords = query.split(' ').filter(Boolean);
    if (!qCompact)
        return 0;

    const normName = normalizeAppText(name);
    const normNameCompact = normName.replace(/\s+/g, '');
    if (normName && (normName === query || normNameCompact === qCompact))
        return 100;

    if (qCompact.length >= 2) {
        for (const rawTok of [wmClass, wmInstance, ...extractIdTokens(id)]) {
            const tok = normalizeAppText(rawTok);
            if (tok && (tok === query || tok.replace(/\s+/g, '') === qCompact))
                return 93;
        }

        if (normName) {
            const targetWords = normName.split(' ').filter(Boolean);
            const seqIdx = hasWholeWordSequence(targetWords, qWords);
            if (seqIdx === 0)
                return 88;
            if (seqIdx > 0)
                return 84;
            if (qWords.length > 1 && qWords.every(w => targetWords.includes(w)))
                return 80;
        }
    }

    if (qCompact.length >= 5) {
        const maxDist = qCompact.length >= 9 ? 2 : 1;
        const targets = [
            normNameCompact,
            normalizeAppText(wmClass).replace(/\s+/g, ''),
            normalizeAppText(wmInstance).replace(/\s+/g, ''),
        ];
        for (const targetCompact of targets) {
            if (!targetCompact)
                continue;
            const d = editDistance(qCompact, targetCompact);
            if (d <= maxDist)
                return d === 1 ? 64 : 60;
        }
    }

    return 0;
}

export function findRunningApp(rawQuery) {
    const variants = buildQueryVariants(rawQuery);
    if (variants.length === 0)
        return null;

    const appSystem = Shell.AppSystem.get_default();
    const runningApps = appSystem?.get_running?.() ?? [];

    let bestMatch = null;
    let bestScore = 0;

    for (let vi = 0; vi < variants.length; vi++) {
        const query = variants[vi];
        const variantPenalty = vi * 0.5;

        for (const shellApp of runningApps) {
            const appInfo = shellApp.get_app_info?.();
            let rawScore = appInfo ? scoreAppForQuery(query, appInfo) : 0;

            const windows = shellApp.get_windows?.() ?? [];
            const firstWin = windows[0] ?? null;
            const fallbackScore = scoreWindowAppCandidate(query, {
                name: shellApp.get_name?.() ?? '',
                id: shellApp.get_id?.() ?? '',
                wmClass: firstWin?.get_wm_class?.() ?? '',
                wmInstance: firstWin?.get_wm_class_instance?.() ?? '',
            });
            rawScore = Math.max(rawScore, fallbackScore);

            if (rawScore <= 0)
                continue;

            const score = rawScore - variantPenalty;
            if (score > bestScore) {
                bestScore = score;
                bestMatch = {
                    shellApp,
                    name: shellApp.get_name?.() || appInfo?.get_name?.() || rawQuery,
                };
            }
        }
    }

    if (bestMatch)
        return bestMatch;

    // Fallback: match running windows not associated with a desktop Shell.App
    const windowTracker = Shell.WindowTracker.get_default?.();
    const allWindows = global.display?.list_all_windows?.() ?? [];
    const grouped = new Map();

    for (const win of allWindows) {
        if (win.window_type !== Meta.WindowType.NORMAL)
            continue;
        if (windowTracker?.get_window_app?.(win))
            continue;
        const wmClass = win.get_wm_class?.() ?? '';
        const wmInstance = win.get_wm_class_instance?.() ?? '';
        const title = win.get_title?.() ?? '';
        const key = (wmClass || wmInstance || title).toLowerCase();
        if (!key)
            continue;
        if (!grouped.has(key))
            grouped.set(key, {wmClass, wmInstance, title, windows: []});
        grouped.get(key).windows.push(win);
    }

    for (let vi = 0; vi < variants.length; vi++) {
        const query = variants[vi];
        const variantPenalty = vi * 0.5;
        for (const entry of grouped.values()) {
            const rawScore = scoreWindowAppCandidate(query, {
                name: entry.title,
                id: '',
                wmClass: entry.wmClass,
                wmInstance: entry.wmInstance,
            });
            if (rawScore <= 0)
                continue;
            const score = rawScore - variantPenalty;
            if (score > bestScore) {
                bestScore = score;
                bestMatch = {
                    shellApp: null,
                    windows: entry.windows,
                    name: entry.wmClass || entry.title || rawQuery,
                };
            }
        }
    }

    return bestMatch;
}

export function closeRunningApp(match) {
    if (!match)
        return false;

    const now = global.get_current_time();
    if (match.shellApp) {
        try {
            const windows = match.shellApp.get_windows?.() ?? [];
            if (windows.length > 0) {
                for (const win of windows) {
                    try {
                        win.delete(now);
                    } catch (_e) {
                        // Continue closing remaining windows
                    }
                }
                return true;
            }
            if (typeof match.shellApp.request_quit === 'function')
                return Boolean(match.shellApp.request_quit());
        } catch (_e) {
            return false;
        }
    }

    if (match.windows?.length > 0) {
        let closed = false;
        for (const win of match.windows) {
            try {
                win.delete(now);
                closed = true;
            } catch (_e) {
                // Ignore
            }
        }
        return closed;
    }

    return false;
}

export function launchUri(uri) {
    if (!uri)
        return false;

    try {
        const context = global.create_app_launch_context(0, -1);
        Gio.AppInfo.launch_default_for_uri(uri, context);
        return true;
    } catch (_e) {
        return false;
    }
}

function hasLocalFileExtension(text) {
    if (!text)
        return false;
    const normalized = text.replace(/\s+dot\s+/gi, '.').trim();
    const m = normalized.match(/\.([a-z0-9]{1,8})$/i);
    return Boolean(m && LOCAL_FILE_EXTENSIONS.has(m[1].toLowerCase()));
}

function getConfiguredDefaultTerminalExec() {
    try {
        const schemaSource = Gio.SettingsSchemaSource.get_default();
        if (!schemaSource?.lookup('org.gnome.desktop.default-applications.terminal', true))
            return '';
        const settings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.default-applications.terminal',
        });
        const execVal = (settings.get_string('exec') ?? '').trim();
        return execVal.split(/\s+/)[0] ?? '';
    } catch (_e) {
        return '';
    }
}

function spawnTerminalCommand(argv, dirPath) {
    try {
        const launcher = Gio.SubprocessLauncher.new(Gio.SubprocessFlags.NONE);
        if (dirPath)
            launcher.set_cwd(dirPath);
        launcher.spawnv(argv);
        return true;
    } catch (_e) {
        return false;
    }
}

function tryLaunchTerminalCandidate(candidate, dirPath) {
    const binPath = GLib.find_program_in_path(candidate.bin);
    if (binPath) {
        if (spawnTerminalCommand([binPath, ...candidate.args(dirPath)], dirPath))
            return true;
    }

    // Check if installed as a Flatpak desktop app
    const flatpakBin = GLib.find_program_in_path('flatpak');
    if (flatpakBin && candidate.desktopIds.length > 0) {
        const appSystem = Shell.AppSystem.get_default();
        for (const id of candidate.desktopIds) {
            const shellApp = appSystem?.lookup_app(id);
            const appInfo = shellApp?.get_app_info?.();
            const cmdline = appInfo?.get_commandline?.() ?? '';
            if (cmdline.includes('flatpak')) {
                const flatpakId = id.replace(/\.desktop$/i, '');
                if (spawnTerminalCommand([flatpakBin, 'run', flatpakId, ...candidate.args(dirPath)], dirPath))
                    return true;
            }
        }
    }

    return false;
}

const FOLDER_CAPABLE_APP_TOKENS = new Set([
    'code', 'codium', 'cursor', 'zed', 'subl', 'sublime', 'sublime_text',
    'antigravity', 'windsurf', 'fleet', 'idea', 'pycharm', 'webstorm',
    'clion', 'goland', 'rustrover', 'phpstorm', 'rider', 'studio',
    'nautilus', 'dolphin', 'thunar', 'nemo', 'pcmanfm', 'caja',
    'kate', 'neovide', 'emacs', 'gvim', 'vim', 'nvim', 'gitkraken',
]);

function getFileMimeType(filePath) {
    try {
        const gfile = Gio.File.new_for_path(filePath);
        const info = gfile.query_info(
            'standard::content-type,standard::fast-content-type',
            Gio.FileQueryInfoFlags.NONE,
            null
        );
        return (
            info.get_content_type() ||
            info.get_attribute_string('standard::fast-content-type') ||
            null
        );
    } catch (_e) {
        return null;
    }
}

function mimeMatchesSupportedList(mimeType, supportedTypes) {
    if (!mimeType || !Array.isArray(supportedTypes) || supportedTypes.length === 0)
        return false;

    const lowerMime = mimeType.toLowerCase();
    for (const rawType of supportedTypes) {
        if (!rawType)
            continue;
        const sup = rawType.toLowerCase().trim();
        if (sup === lowerMime || sup === '*/*' || sup === 'application/octet-stream')
            return true;
        if (sup.endsWith('/*') && lowerMime.startsWith(sup.slice(0, -1)))
            return true;
        try {
            if (Gio.content_type_is_a(mimeType, sup))
                return true;
        } catch (_e) {
            // Ignore malformed content type
        }
    }
    return false;
}

function findTerminalCandidateForApp(appInfo) {
    if (!appInfo)
        return null;
    const id = (appInfo.get_id?.() ?? '').toLowerCase();
    const execTok = extractExecToken(appInfo, id);
    for (const candidate of TERMINAL_CANDIDATES) {
        if (
            candidate.bin === execTok ||
            candidate.desktopIds.some(did => did.toLowerCase() === id)
        ) {
            return candidate;
        }
    }
    return null;
}

function isKnownFolderCapableApp(appInfo) {
    if (!appInfo)
        return false;
    const id = (appInfo.get_id?.() ?? '').toLowerCase();
    const execTok = extractExecToken(appInfo, id);
    if (execTok && FOLDER_CAPABLE_APP_TOKENS.has(execTok))
        return true;
    for (const tok of extractIdTokens(id)) {
        if (FOLDER_CAPABLE_APP_TOKENS.has(tok.replace(/\s+/g, '')))
            return true;
    }
    const cats = (typeof appInfo.get_categories === 'function' ? appInfo.get_categories() : '') ?? '';
    return /\b(?:FileManager|TerminalEmulator)\b/i.test(cats);
}

function isAppCompatibleWithPath(appInfo, filePath, isDir) {
    if (!appInfo || !filePath)
        return false;

    try {
        if (!Gio.File.new_for_path(filePath).query_exists(null))
            return false;
    } catch (_e) {
        return false;
    }

    if (isDir && findTerminalCandidateForApp(appInfo))
        return true;

    const supportsFiles = Boolean(appInfo.supports_files?.());
    const supportsUris = Boolean(appInfo.supports_uris?.());
    if (!supportsFiles && !supportsUris)
        return false;

    const supportedTypes =
        typeof appInfo.get_supported_types === 'function'
            ? (appInfo.get_supported_types() ?? [])
            : [];
    const cats =
        (typeof appInfo.get_categories === 'function' ? appInfo.get_categories() : '') ?? '';

    if (isDir) {
        if (mimeMatchesSupportedList('inode/directory', supportedTypes))
            return true;
        if (isKnownFolderCapableApp(appInfo))
            return true;
        return supportedTypes.length === 0;
    }

    const mimeType = getFileMimeType(filePath);
    if (!mimeType || supportedTypes.length === 0)
        return true;

    if (mimeMatchesSupportedList(mimeType, supportedTypes))
        return true;

    // Web browsers natively view PDFs, images, text, audio, and video even if omitted from MimeType=
    if (/\bWebBrowser\b/i.test(cats)) {
        if (
            mimeType.startsWith('text/') ||
            mimeType.startsWith('image/') ||
            mimeType.startsWith('video/') ||
            mimeType.startsWith('audio/') ||
            mimeType === 'application/pdf' ||
            mimeType === 'application/json' ||
            mimeType === 'application/xml' ||
            mimeType === 'application/xhtml+xml'
        ) {
            return true;
        }
    }

    // Code editors & IDEs open text/code files broadly
    if (/\b(?:IDE|TextEditor|Development)\b/i.test(cats)) {
        try {
            if (
                mimeType.startsWith('text/') ||
                Gio.content_type_is_a(mimeType, 'text/plain')
            ) {
                return true;
            }
        } catch (_e) {
            // Ignore
        }
    }

    return false;
}

export function openPathInApp(appInfo, filePath, isDir) {
    if (!appInfo || !filePath)
        return false;

    const gfile = Gio.File.new_for_path(filePath);
    if (!gfile.query_exists(null))
        return false;

    if (isDir) {
        const termCandidate = findTerminalCandidateForApp(appInfo);
        if (termCandidate && tryLaunchTerminalCandidate(termCandidate, filePath))
            return true;
    }

    if (!isAppCompatibleWithPath(appInfo, filePath, isDir))
        return false;

    try {
        const context = global.create_app_launch_context(0, -1);
        if (appInfo.supports_files?.())
            return Boolean(appInfo.launch([gfile], context));
        if (appInfo.supports_uris?.())
            return Boolean(appInfo.launch_uris([gfile.get_uri()], context));
    } catch (_e) {
        return false;
    }

    return false;
}

export function openFolderInTerminal(dirPath) {
    if (!dirPath)
        return false;

    const configuredExec = getConfiguredDefaultTerminalExec();
    const configuredBase = configuredExec
        ? configuredExec.split('/').pop().toLowerCase()
        : '';

    // 1. Honor GNOME's configured default terminal first (unless it's the generic wrapper)
    if (configuredBase && configuredBase !== 'x-terminal-emulator') {
        const matched = TERMINAL_CANDIDATES.find(c => c.bin === configuredBase);
        if (matched && tryLaunchTerminalCandidate(matched, dirPath))
            return true;
    }

    // 2. Prefer installed desktop terminal apps in priority order
    const appSystem = Shell.AppSystem.get_default();
    for (const candidate of TERMINAL_CANDIDATES) {
        if (candidate.desktopIds.some(id => Boolean(appSystem?.lookup_app(id)))) {
            if (tryLaunchTerminalCandidate(candidate, dirPath))
                return true;
        }
    }

    // 3. Fallback: first available terminal binary in PATH
    for (const candidate of TERMINAL_CANDIDATES) {
        if (tryLaunchTerminalCandidate(candidate, dirPath))
            return true;
    }

    // 4. Custom configured terminal binary not in our known list
    if (configuredExec) {
        const customPath = GLib.find_program_in_path(configuredExec);
        if (customPath && spawnTerminalCommand([customPath], dirPath))
            return true;
    }

    return false;
}

// --- Music Streaming Apps & Playback Helpers ---

const MPRIS_BUS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_OBJ_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';

const MUSIC_SERVICES = [
    {
        platform: 'spotify',
        displayName: 'Spotify',
        color: '#1db954',
        aliases: ['spotify', 'spot', 'ncspot'],
        appQueries: ['spotify', 'com.spotify.client', 'spotify-launcher', 'spot', 'ncspot'],
        mprisHints: ['spotify', 'spot', 'ncspot'],
        mprisOpenUri: true,
        preferNativeUri: true,
        allowWebFallback: false,
    },
    {
        platform: 'youtube_music',
        displayName: 'YouTube Music',
        color: '#ff453a',
        aliases: ['youtube music', 'yt music', 'ytm', 'pear desktop', 'ytmdesktop'],
        appQueries: [
            'youtube music',
            'pear desktop',
            'ytmdesktop',
            'com.github.th_ch.youtube_music',
            'app.ytmdesktop.ytmdesktop',
        ],
        mprisHints: ['youtube-music', 'ytmdesktop', 'pear'],
        mprisOpenUri: false,
        preferNativeUri: false,
        allowWebFallback: false,
    },
    {
        platform: 'tidal',
        displayName: 'Tidal',
        color: '#64d2ff',
        aliases: ['tidal', 'tidal hifi', 'tidal hi-fi'],
        appQueries: ['tidal', 'tidal-hifi', 'tidal hi-fi', 'com.mastermindzh.tidal-hifi'],
        mprisHints: ['tidal'],
        mprisOpenUri: false,
        preferNativeUri: false,
        allowWebFallback: false,
    },
    {
        platform: 'apple_music',
        displayName: 'Apple Music',
        color: '#fa2d48',
        aliases: ['apple music', 'cider', 'itunes'],
        appQueries: ['apple music', 'cider', 'sh.cider.cider'],
        mprisHints: ['cider', 'apple'],
        mprisOpenUri: false,
        preferNativeUri: false,
        allowWebFallback: false,
    },
    {
        platform: 'deezer',
        displayName: 'Deezer',
        color: '#bf5af2',
        aliases: ['deezer'],
        appQueries: ['deezer', 'deezer-enhanced', 'dev.aunetx.deezer'],
        mprisHints: ['deezer'],
        mprisOpenUri: false,
        preferNativeUri: false,
        allowWebFallback: false,
    },
    {
        platform: 'soundcloud',
        displayName: 'SoundCloud',
        color: '#ff9f0a',
        aliases: ['soundcloud', 'sound cloud'],
        appQueries: ['soundcloud'],
        mprisHints: ['soundcloud'],
        mprisOpenUri: false,
        preferNativeUri: false,
        allowWebFallback: false,
    },
    {
        platform: 'amazon_music',
        displayName: 'Amazon Music',
        color: '#5ac8fa',
        aliases: ['amazon music'],
        appQueries: ['amazon music'],
        mprisHints: ['amazon'],
        mprisOpenUri: false,
        preferNativeUri: false,
        allowWebFallback: false,
    },
    {
        platform: 'youtube',
        displayName: 'YouTube',
        color: '#ff453a',
        aliases: ['youtube', 'yt', 'freetube', 'vacuumtube'],
        appQueries: ['youtube', 'freetube', 'io.freetubeapp.freetube', 'vacuumtube'],
        mprisHints: ['freetube'],
        mprisOpenUri: false,
        preferNativeUri: false,
        allowWebFallback: true,
    },
];

const LOCAL_MUSIC_PLAYERS = [
    {
        platform: 'local',
        displayName: 'Rhythmbox',
        color: '#30d158',
        aliases: ['rhythmbox'],
        appQueries: ['rhythmbox'],
        mprisHints: ['rhythmbox'],
        mprisOpenUri: true,
        isLocal: true,
    },
    {
        platform: 'local',
        displayName: 'VLC',
        color: '#ff9f0a',
        aliases: ['vlc', 'vlc media player'],
        appQueries: ['vlc'],
        mprisHints: ['vlc'],
        mprisOpenUri: true,
        isLocal: true,
        youtubeFallback: true,
    },
    {
        platform: 'local',
        displayName: 'mpv',
        color: '#bf5af2',
        aliases: ['mpv'],
        appQueries: ['mpv'],
        mprisHints: ['mpv'],
        mprisOpenUri: true,
        isLocal: true,
        youtubeFallback: true,
    },
    {
        platform: 'local',
        displayName: 'Celluloid',
        color: '#3b9eff',
        aliases: ['celluloid'],
        appQueries: ['celluloid'],
        mprisHints: ['celluloid'],
        mprisOpenUri: true,
        isLocal: true,
        youtubeFallback: true,
    },
    {
        platform: 'local',
        displayName: 'Strawberry',
        color: '#ff453a',
        aliases: ['strawberry'],
        appQueries: ['strawberry'],
        mprisHints: ['strawberry'],
        mprisOpenUri: true,
        isLocal: true,
    },
    {
        platform: 'local',
        displayName: 'Amberol',
        color: '#5ac8fa',
        aliases: ['amberol'],
        appQueries: ['amberol'],
        mprisHints: ['amberol'],
        mprisOpenUri: false,
        isLocal: true,
    },
    {
        platform: 'local',
        displayName: 'Elisa',
        color: '#64d2ff',
        aliases: ['elisa'],
        appQueries: ['elisa'],
        mprisHints: ['elisa'],
        mprisOpenUri: true,
        isLocal: true,
    },
    {
        platform: 'local',
        displayName: 'Lollypop',
        color: '#ff375f',
        aliases: ['lollypop'],
        appQueries: ['lollypop'],
        mprisHints: ['lollypop'],
        mprisOpenUri: false,
        isLocal: true,
    },
    {
        platform: 'local',
        displayName: 'Audacious',
        color: '#30d158',
        aliases: ['audacious'],
        appQueries: ['audacious'],
        mprisHints: ['audacious'],
        mprisOpenUri: true,
        isLocal: true,
    },
    {
        platform: 'local',
        displayName: 'Clementine',
        color: '#ff9f0a',
        aliases: ['clementine'],
        appQueries: ['clementine'],
        mprisHints: ['clementine'],
        mprisOpenUri: true,
        isLocal: true,
    },
    {
        platform: 'local',
        displayName: 'Gapless',
        color: '#30d158',
        aliases: ['gapless', 'g4music'],
        appQueries: ['gapless', 'g4music'],
        mprisHints: ['g4music', 'gapless'],
        mprisOpenUri: false,
        isLocal: true,
    },
];

const EXTRA_KNOWN_MUSIC_APPS = new Set([
    'pandora',
    'qobuz',
    'bandcamp',
    'plexamp',
    'foobar',
    'foobar2000',
    'cmus',
    'deadbeef',
    'feishin',
    'supersonic',
    'sonixd',
]);

function findMusicServiceSpec(rawApp) {
    const norm = normalizeAppText(rawApp);
    if (!norm)
        return null;
    const compact = norm.replace(/\s+/g, '');

    for (const spec of [...MUSIC_SERVICES, ...LOCAL_MUSIC_PLAYERS]) {
        for (const alias of spec.aliases) {
            const aliasNorm = normalizeAppText(alias);
            if (norm === aliasNorm || compact === aliasNorm.replace(/\s+/g, ''))
                return spec;
        }
    }

    if (compact.length >= 5) {
        for (const spec of [...MUSIC_SERVICES, ...LOCAL_MUSIC_PLAYERS]) {
            for (const alias of spec.aliases) {
                const aliasCompact = normalizeAppText(alias).replace(/\s+/g, '');
                if (aliasCompact.length >= 5 && editDistance(compact, aliasCompact) <= 1)
                    return spec;
            }
        }
    }

    return null;
}

function isAudioDesktopApp(appInfo) {
    if (!appInfo)
        return false;
    try {
        const cats = (typeof appInfo.get_categories === 'function' ? appInfo.get_categories() : '') ?? '';
        return /\b(?:Audio|Music|Player|AudioVideo)\b/i.test(cats);
    } catch (_e) {
        return false;
    }
}

function isRecognizedMusicTarget(rawApp) {
    const norm = normalizeAppText(rawApp);
    if (!norm)
        return false;
    if (findMusicServiceSpec(norm))
        return true;
    if (EXTRA_KNOWN_MUSIC_APPS.has(norm) || EXTRA_KNOWN_MUSIC_APPS.has(norm.replace(/\s+/g, '')))
        return true;
    const installed = findInstalledApp(rawApp);
    return isAudioDesktopApp(installed);
}

function findInstalledAppForSpec(spec) {
    if (!spec)
        return null;
    for (const q of spec.appQueries) {
        const app = findInstalledApp(q);
        if (app)
            return app;
    }
    return null;
}

function isSpecRunning(spec) {
    if (!spec)
        return false;
    for (const q of spec.appQueries) {
        if (findRunningApp(q))
            return true;
    }
    return false;
}

function resolveMusicAppTarget(requestedApp) {
    // 1. Explicit app requested ("Play X on Spotify")
    if (requestedApp) {
        const spec = findMusicServiceSpec(requestedApp);
        if (spec) {
            const appInfo = findInstalledAppForSpec(spec);
            if (appInfo) {
                return {
                    spec,
                    appInfo,
                    displayName: appInfo.get_name?.() || spec.displayName,
                    platform: spec.platform,
                    color: spec.color ?? '#30d158',
                    isLocal: Boolean(spec.isLocal),
                };
            }
            if (spec.allowWebFallback) {
                return {
                    spec,
                    appInfo: null,
                    displayName: spec.displayName,
                    platform: spec.platform,
                    color: spec.color ?? '#ff453a',
                    isLocal: false,
                };
            }
            return {
                missing: true,
                displayName: spec.displayName,
            };
        }

        // Unknown service name — check if it matches any installed app (e.g. a custom music player)
        const installed = findInstalledApp(requestedApp);
        if (installed) {
            return {
                spec: {
                    platform: 'local',
                    displayName: installed.get_name?.() || requestedApp,
                    color: '#30d158',
                    mprisHints: [normalizeAppText(installed.get_name?.() || requestedApp)],
                    mprisOpenUri: true,
                    isLocal: true,
                },
                appInfo: installed,
                displayName: installed.get_name?.() || requestedApp,
                platform: 'local',
                color: '#30d158',
                isLocal: true,
            };
        }

        const pretty = requestedApp.charAt(0).toUpperCase() + requestedApp.slice(1);
        return {
            missing: true,
            displayName: pretty,
        };
    }

    // 2. No app specified ("Play Bohemian Rhapsody") — pick running music app first, then installed
    const streamingApps = MUSIC_SERVICES.filter(s => s.platform !== 'youtube');
    const allCandidates = [...streamingApps, ...LOCAL_MUSIC_PLAYERS];

    for (const spec of allCandidates) {
        if (isSpecRunning(spec)) {
            const appInfo = findInstalledAppForSpec(spec);
            if (appInfo) {
                return {
                    spec,
                    appInfo,
                    displayName: appInfo.get_name?.() || spec.displayName,
                    platform: spec.platform,
                    color: spec.color ?? '#30d158',
                    isLocal: Boolean(spec.isLocal),
                };
            }
        }
    }

    for (const spec of allCandidates) {
        const appInfo = findInstalledAppForSpec(spec);
        if (appInfo) {
            return {
                spec,
                appInfo,
                displayName: appInfo.get_name?.() || spec.displayName,
                platform: spec.platform,
                color: spec.color ?? '#30d158',
                isLocal: Boolean(spec.isLocal),
            };
        }
    }

    return null;
}

function findMatchingMprisBus(hints, callback) {
    if (!Array.isArray(hints) || hints.length === 0) {
        callback(null);
        return;
    }

    try {
        Gio.DBus.session.call(
            'org.freedesktop.DBus',
            '/org/freedesktop/DBus',
            'org.freedesktop.DBus',
            'ListNames',
            null,
            GLib.VariantType.new('(as)'),
            Gio.DBusCallFlags.NONE,
            1500,
            null,
            (conn, res) => {
                try {
                    const reply = conn.call_finish(res);
                    const [names] = reply.deepUnpack();
                    const lowerHints = hints.map(h => h.toLowerCase()).filter(Boolean);
                    for (const name of names) {
                        if (!name.startsWith(MPRIS_BUS_PREFIX))
                            continue;
                        const suffix = name.slice(MPRIS_BUS_PREFIX.length).toLowerCase();
                        if (lowerHints.some(h => suffix === h || suffix.startsWith(`${h}.`) || suffix.includes(h))) {
                            callback(name);
                            return;
                        }
                    }
                    callback(null);
                } catch (_e) {
                    callback(null);
                }
            }
        );
    } catch (_e) {
        callback(null);
    }
}

function callMprisOpenUri(busName, uri, callback) {
    try {
        Gio.DBus.session.call(
            busName,
            MPRIS_OBJ_PATH,
            MPRIS_PLAYER_IFACE,
            'OpenUri',
            new GLib.Variant('(s)', [uri]),
            null,
            Gio.DBusCallFlags.NONE,
            3000,
            null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                    callback?.(true);
                } catch (_e) {
                    callback?.(false);
                }
            }
        );
    } catch (_e) {
        callback?.(false);
    }
}

function callMprisPlay(busName) {
    try {
        Gio.DBus.session.call(
            busName,
            MPRIS_OBJ_PATH,
            MPRIS_PLAYER_IFACE,
            'Play',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            2000,
            null,
            null
        );
    } catch (_e) {
        // Ignore
    }
}

function isMprisAlreadyPlayingTrack(busName, trackId, callback) {
    if (!trackId) {
        callback(false);
        return;
    }

    try {
        Gio.DBus.session.call(
            busName,
            MPRIS_OBJ_PATH,
            'org.freedesktop.DBus.Properties',
            'GetAll',
            new GLib.Variant('(s)', [MPRIS_PLAYER_IFACE]),
            GLib.VariantType.new('(a{sv})'),
            Gio.DBusCallFlags.NONE,
            1500,
            null,
            (conn, res) => {
                try {
                    const reply = conn.call_finish(res);
                    const [props] = reply.deepUnpack();
                    const status = props?.PlaybackStatus?.deepUnpack?.() ?? props?.PlaybackStatus;
                    const meta = props?.Metadata?.deepUnpack?.() ?? props?.Metadata;
                    const curTrackId =
                        meta?.['mpris:trackid']?.deepUnpack?.() ??
                        meta?.['mpris:trackid'] ??
                        '';
                    const sameTrack =
                        typeof curTrackId === 'string' && curTrackId.includes(trackId);
                    callback(sameTrack && status === 'Playing');
                } catch (_e) {
                    callback(false);
                }
            }
        );
    } catch (_e) {
        callback(false);
    }
}

function launchMusicAppWithUri(appInfo, uri, webUrl) {
    if (appInfo) {
        const cmdline = appInfo.get_commandline?.() ?? '';
        const isChromiumPwaWithoutUriArg =
            cmdline.includes('--app-id=') && !/%[uU]/.test(cmdline);

        if (uri && appInfo.supports_uris?.() && !isChromiumPwaWithoutUriArg) {
            try {
                const context = global.create_app_launch_context(0, -1);
                appInfo.launch_uris([uri], context);
                return true;
            } catch (_e) {
                // Fall through to web URL / plain app launch
            }
        }

        if (webUrl && /^https?:\/\//i.test(webUrl)) {
            if (launchUri(webUrl))
                return true;
        }

        return launchInstalledApp(appInfo);
    }

    return launchUri(webUrl || uri);
}

function playResolvedTrack(target, resolved, ctx) {
    const primaryUri = target.spec.preferNativeUri
        ? (resolved.uri || resolved.url)
        : (resolved.url || resolved.uri);
    const webUrl = resolved.url && /^https?:\/\//i.test(resolved.url) ? resolved.url : null;

    const shortTitle = (resolved.title || '').length > 26
        ? `${resolved.title.slice(0, 25)}…`
        : (resolved.title || 'Playing');

    const notifyPlaying = () => {
        ctx.showToast({
            iconName: 'audio-x-generic-symbolic',
            label: target.displayName,
            value: shortTitle,
            color: target.color ?? '#30d158',
        });
    };

    if (target.spec.mprisOpenUri && resolved.exact && primaryUri) {
        findMatchingMprisBus(target.spec.mprisHints, busName => {
            if (busName) {
                callMprisOpenUri(busName, primaryUri, ok => {
                    if (ok) {
                        ctx.scheduleDelayed?.(450, () => callMprisPlay(busName));
                    } else {
                        launchMusicAppWithUri(target.appInfo, primaryUri, webUrl);
                    }
                    notifyPlaying();
                });
                return;
            }

            // App is not yet running: launch it and trigger MPRIS OpenUri once it finishes booting
            launchMusicAppWithUri(target.appInfo, primaryUri, webUrl);
            notifyPlaying();

            const ensurePlayingOnBus = (readyBus, retriesLeft) => {
                isMprisAlreadyPlayingTrack(
                    readyBus,
                    resolved.track_id || '',
                    alreadyPlaying => {
                        if (alreadyPlaying)
                            return;
                        callMprisOpenUri(readyBus, primaryUri, ok => {
                            if (ok)
                                ctx.scheduleDelayed?.(450, () => callMprisPlay(readyBus));
                            if (retriesLeft > 0) {
                                ctx.scheduleDelayed?.(1800, () =>
                                    ensurePlayingOnBus(readyBus, retriesLeft - 1)
                                );
                            }
                        });
                    }
                );
            };

            let attempts = 0;
            const maxAttempts = 24;
            const pollForBus = () => {
                attempts++;
                findMatchingMprisBus(target.spec.mprisHints, readyBus => {
                    if (readyBus) {
                        ctx.scheduleDelayed?.(1000, () => ensurePlayingOnBus(readyBus, 1));
                        return;
                    }
                    if (attempts < maxAttempts)
                        ctx.scheduleDelayed?.(550, pollForBus);
                });
            };
            ctx.scheduleDelayed?.(900, pollForBus);
        });
        return;
    }

    launchMusicAppWithUri(target.appInfo, primaryUri, webUrl);
    notifyPlaying();
}

// --- Command Parser ---

function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseWakeWord(transcript, wakeWord = 'assistant') {
    if (!transcript || typeof transcript !== 'string')
        return null;

    const cleaned = transcript
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/\([^)]*\)/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!cleaned)
        return null;

    const target = (wakeWord ?? 'assistant').trim().toLowerCase() || 'assistant';
    const wakePattern = escapeRegex(target).replace(/\s+/g, '[\\s-]+');
    const re = new RegExp(`(?:^|\\b)(?:hey|hi|ok|okay)[,\\s]+${wakePattern}\\b[,:\\s-]*(.*)$`, 'i');

    const direct = cleaned.match(re);
    if (direct) {
        return {
            matched: true,
            remainder: (direct[1] ?? '').replace(/^[\s,.:;!?-]+|[\s.!?]+$/g, '').trim(),
        };
    }

    return null;
}

export function findWakeWordInAlternatives(alternatives, wakeWord = 'assistant') {
    if (!Array.isArray(alternatives))
        return null;

    for (const alt of alternatives) {
        const match = parseWakeWord(alt, wakeWord);
        if (match)
            return match;
    }
    return null;
}

function cleanTranscript(transcript, wakeWord = 'assistant') {
    if (!transcript || typeof transcript !== 'string')
        return '';

    let text = transcript
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/\([^)]*\)/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const wake = parseWakeWord(text, wakeWord);
    if (wake && wake.remainder)
        text = wake.remainder;

    return text
        .replace(/^(?:(?:hey|ok|okay|please|can you|could you|would you)[, ]+)+/i, '')
        .replace(/[.!?]+$/g, '')
        .trim();
}

function parseToggleCommand(lower, targetPattern) {
    if (new RegExp(`^(?:turn\\s+on|enable|activate|switch\\s+on)\\s+(?:the\\s+)?${targetPattern}$`, 'i').test(lower) ||
        new RegExp(`^${targetPattern}\\s+on$`, 'i').test(lower))
        return 'on';

    if (new RegExp(`^(?:turn\\s+off|disable|deactivate|switch\\s+off)\\s+(?:the\\s+)?${targetPattern}$`, 'i').test(lower) ||
        new RegExp(`^${targetPattern}\\s+off$`, 'i').test(lower))
        return 'off';

    if (new RegExp(`^(?:toggle|switch)\\s+(?:the\\s+)?${targetPattern}$`, 'i').test(lower))
        return 'toggle';

    return null;
}

export function parseVoiceCommand(transcript, wakeWord = 'assistant') {
    const cleaned = cleanTranscript(transcript, wakeWord);
    if (!cleaned)
        return null;

    const lower = cleaned.toLowerCase();

    // 0. Cancel / dismiss assistant ("nevermind", "never mind", "open... nevermind")
    if (/\bnever\s*mind\b/i.test(lower))
        return {type: 'cancel_assistant'};

    // 1. Calculator ("Calculate 24 times 17", "What is 15 percent of 200")
    const calcMatch = cleaned.match(/^(?:calculate|compute|what\s+is|what's|whats)\s+(.+)$/i);
    if (calcMatch) {
        const calc = evaluateVoiceCalculation(calcMatch[1]);
        if (calc)
            return {type: 'calculate', result: calc};
    }

    // 2. Web Search ("Search ...", "Google ...", "DuckDuckGo ...")
    const searchMatch = cleaned.match(
        /^(?:(google|duckduckgo)|(?:web\s+)?search(?:\s+for)?|look\s+up)\s+(.+)$/i
    );
    if (searchMatch) {
        const engine = (searchMatch[1] ?? 'google').toLowerCase();
        const query = searchMatch[2].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        if (query)
            return {type: 'search', engine, query};
    }

    // 3. Explicit Website ("Go to YouTube", "Open website GitHub", "Visit Reddit")
    const siteMatch = cleaned.match(
        /^(?:go\s+to|visit|open\s+(?:the\s+)?(?:website|web\s*site|site|webpage|web\s*page))[,:\s]+(.+)$/i
    );
    if (siteMatch) {
        const target = siteMatch[1].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        if (target)
            return {type: 'open_site', target};
    }

    // 4. Session & Power
    if (/^lock(?:\s+(?:the|my))?(?:\s+(?:screen|computer|pc|laptop|session))?$/.test(lower))
        return {type: 'lock_screen'};

    if (/^(?:sleep|suspend|go\s+to\s+sleep|put\s+(?:the\s+|my\s+)?(?:computer|pc|laptop)\s+to\s+sleep)$/.test(lower))
        return {type: 'suspend'};

    // 5. Screenshot / Overview / Desktop
    if (/^(?:take\s+(?:a\s+)?)?screenshot$|^capture\s+(?:the\s+)?screen$/.test(lower))
        return {type: 'screenshot'};

    if (/^(?:(?:show|open|toggle)\s+(?:the\s+)?)?(?:overview|activities)$/.test(lower))
        return {type: 'overview'};

    if (/^(?:show\s+(?:the\s+)?desktop|minimize\s+all(?:\s+windows)?|minimise\s+all(?:\s+windows)?)$/.test(lower))
        return {type: 'show_desktop'};

    // 6. Notifications
    if (/^(?:clear|dismiss)(?:\s+all)?\s+notifications?$/.test(lower))
        return {type: 'clear_notifications'};

    // 7. Custom Countdown Timers & Pomodoro
    const timerForMatch = cleaned.match(
        /^(?:(?:set|start)\s+(?:a\s+)?)?timer\s+(?:for\s+)?(.+)$/i
    );
    if (timerForMatch) {
        const seconds = parseSpokenDurationSeconds(timerForMatch[1]);
        if (seconds)
            return {type: 'start_timer', seconds};
    }

    const durTimerMatch = cleaned.match(
        /^(?:set|start)\s+(?:a\s+)?(.+?)\s+timer$/i
    );
    if (durTimerMatch) {
        const seconds = parseSpokenDurationSeconds(durTimerMatch[1]);
        if (seconds)
            return {type: 'start_timer', seconds};
    }

    if (/^(?:cancel|clear|delete)\s+(?:the\s+)?timer$/.test(lower))
        return {type: 'cancel_timer'};

    if (/^(?:start|begin|resume)\s+(?:the\s+)?(?:pomodoro|focus(?:\s+timer)?)$/.test(lower))
        return {type: 'pomodoro', action: 'start'};

    if (/^(?:pause|stop)\s+(?:the\s+)?(?:pomodoro|timer|focus(?:\s+timer)?)$/.test(lower))
        return {type: 'pomodoro', action: 'pause'};

    if (/^resume\s+(?:the\s+)?timer$/.test(lower))
        return {type: 'pomodoro', action: 'start'};

    if (/^reset\s+(?:the\s+)?(?:pomodoro|timer)$/.test(lower))
        return {type: 'pomodoro', action: 'reset'};

    if (/^(?:skip|next)\s+(?:the\s+)?(?:phase|break|pomodoro|session)$/.test(lower))
        return {type: 'pomodoro', action: 'skip'};

    // 8. Workspaces
    if (/^(?:next\s+workspace|workspace\s+right|move\s+to\s+next\s+workspace|switch\s+workspace)$/.test(lower))
        return {type: 'workspace', delta: 1};

    if (/^(?:previous\s+workspace|last\s+workspace|workspace\s+left|move\s+to\s+previous\s+workspace)$/.test(lower))
        return {type: 'workspace', delta: -1};

    const wsNumMatch = lower.match(/^(?:(?:go\s+to|switch\s+to|move\s+to)\s+)?workspace\s+(.+)$/);
    if (wsNumMatch) {
        const num = parseSpokenNumber(wsNumMatch[1]);
        if (num !== null && num >= 1 && num <= 20)
            return {type: 'workspace', index: Math.round(num) - 1};
    }

    // 9. Window Management
    if (/^close\s+(?:this\s+|the\s+|active\s+|current\s+)?(?:window|app|application)$/.test(lower))
        return {type: 'window', action: 'close'};

    if (/^(?:maximize|maximise)(?:\s+(?:this\s+|the\s+)?window)?$/.test(lower))
        return {type: 'window', action: 'maximize'};

    if (/^(?:unmaximize|unmaximise|restore)(?:\s+(?:this\s+|the\s+)?window)?$/.test(lower))
        return {type: 'window', action: 'unmaximize'};

    if (/^(?:minimize|minimise)(?:\s+(?:this\s+|the\s+)?window)?$/.test(lower))
        return {type: 'window', action: 'minimize'};

    if (/^(?:(?:toggle|enter|exit|leave)\s+)?full\s*screen$/.test(lower))
        return {type: 'window', action: 'fullscreen'};

    if (/^(?:snap|tile|move)(?:\s+(?:this\s+|the\s+)?window)?\s+(?:to\s+(?:the\s+)?)?left$/.test(lower))
        return {type: 'window', action: 'snap_left'};

    if (/^(?:snap|tile|move)(?:\s+(?:this\s+|the\s+)?window)?\s+(?:to\s+(?:the\s+)?)?right$/.test(lower))
        return {type: 'window', action: 'snap_right'};

    // 10. Microphone Mute / Unmute (before output mute/unmute)
    if (/^mute\s+(?:the\s+|my\s+)?(?:mic|microphone)$/.test(lower))
        return {type: 'mic_mute', muted: true};

    if (/^unmute\s+(?:the\s+|my\s+)?(?:mic|microphone)$/.test(lower))
        return {type: 'mic_mute', muted: false};

    // 11. Volume
    if (/^(?:mute(?:\s+(?:the\s+)?(?:audio|sound|volume))?|silence)$/.test(lower))
        return {type: 'volume_mute', muted: true};

    if (/^unmute(?:\s+(?:the\s+)?(?:audio|sound|volume))?$/.test(lower))
        return {type: 'volume_mute', muted: false};

    if (/^(?:volume\s+up|turn\s+(?:up\s+)?(?:the\s+)?volume\s+up|turn\s+up\s+(?:the\s+)?volume|increase\s+(?:the\s+)?volume|raise\s+(?:the\s+)?volume|louder)$/.test(lower))
        return {type: 'volume_delta', delta: 10};

    if (/^(?:volume\s+down|turn\s+(?:down\s+)?(?:the\s+)?volume\s+down|turn\s+down\s+(?:the\s+)?volume|decrease\s+(?:the\s+)?volume|lower\s+(?:the\s+)?volume|quieter|softer)$/.test(lower))
        return {type: 'volume_delta', delta: -10};

    const volSetMatch = lower.match(
        /^(?:set\s+(?:the\s+)?)?volume(?:\s+to)?\s+(.+?)(?:\s*percent|\s*%)?$/
    );
    if (volSetMatch) {
        const pct = parseSpokenNumber(volSetMatch[1]);
        if (pct !== null && pct >= 0 && pct <= 100)
            return {type: 'volume_set', percent: pct};
    }

    // 12. Brightness
    if (/^(?:brightness\s+up|turn\s+(?:up\s+)?(?:the\s+)?brightness\s+up|turn\s+up\s+(?:the\s+)?brightness|increase\s+(?:the\s+)?brightness|raise\s+(?:the\s+)?brightness|brighter)$/.test(lower))
        return {type: 'brightness_delta', delta: 10};

    if (/^(?:brightness\s+down|turn\s+(?:down\s+)?(?:the\s+)?brightness\s+down|turn\s+down\s+(?:the\s+)?brightness|decrease\s+(?:the\s+)?brightness|lower\s+(?:the\s+)?brightness|dimmer|dim\s+(?:the\s+)?screen)$/.test(lower))
        return {type: 'brightness_delta', delta: -10};

    const brightSetMatch = lower.match(
        /^(?:set\s+(?:the\s+)?)?(?:screen\s+)?brightness(?:\s+to)?\s+(.+?)(?:\s*percent|\s*%)?$/
    );
    if (brightSetMatch) {
        const pct = parseSpokenNumber(brightSetMatch[1]);
        if (pct !== null && pct >= 0 && pct <= 100)
            return {type: 'brightness_set', percent: pct};
    }

    // 13. System Toggles (Wi-Fi, Bluetooth, Night Light, Do Not Disturb)
    const wifiAction = parseToggleCommand(lower, '(?:wi[-\\s]?fi)');
    if (wifiAction)
        return {type: 'wifi', action: wifiAction};

    const btAction = parseToggleCommand(lower, 'bluetooth');
    if (btAction)
        return {type: 'bluetooth', action: btAction};

    const nlAction = parseToggleCommand(lower, 'night\\s+light');
    if (nlAction)
        return {type: 'night_light', action: nlAction};

    const dndAction = parseToggleCommand(lower, '(?:do\\s+not\\s+disturb|dnd)');
    if (dndAction)
        return {type: 'dnd', action: dndAction};

    // 14. Power Mode
    if (/^(?:(?:set\s+power\s+(?:mode\s+)?to\s+)?(?:power\s+saver|battery\s+saver|saver)(?:\s+mode)?|save\s+power)$/.test(lower))
        return {type: 'power_profile', profile: 'power-saver'};

    if (/^(?:(?:set\s+power\s+(?:mode\s+)?to\s+)?(?:balanced|power\s+balanced|balanced\s+power)(?:\s+mode)?)$/.test(lower))
        return {type: 'power_profile', profile: 'balanced'};

    if (/^(?:(?:set\s+power\s+(?:mode\s+)?to\s+)?(?:performance|high\s+performance|power\s+performance)(?:\s+mode)?)$/.test(lower))
        return {type: 'power_profile', profile: 'performance'};

    // 15. Media Controls
    if (/^(?:play(?:\s+music)?|resume(?:\s+(?:music|playback|audio))?|start\s+music)$/.test(lower))
        return {type: 'media', action: 'play'};

    if (/^(?:pause(?:\s+(?:music|playback|audio))?|stop\s+(?:music|playing|playback))$/.test(lower))
        return {type: 'media', action: 'pause'};

    if (/^(?:play\s+pause|toggle\s+(?:music|playback|audio))$/.test(lower))
        return {type: 'media', action: 'play_pause'};

    if (/^(?:next(?:\s+(?:track|song))?|skip(?:\s+(?:track|song))?)$/.test(lower))
        return {type: 'media', action: 'next'};

    if (/^(?:previous(?:\s+(?:track|song))?|last\s+(?:track|song)|back\s+(?:track|song))$/.test(lower))
        return {type: 'media', action: 'previous'};

    if (/^(?:switch|next|change)\s+(?:the\s+)?(?:player|audio\s+player|media\s+player)$/.test(lower))
        return {type: 'media', action: 'switch_player'};

    // 15b. Play Specific Song ("Play Bohemian Rhapsody on Spotify", "Play Blinding Lights")
    const playSongMatch = cleaned.match(/^play\s+(.+)$/i);
    if (playSongMatch) {
        const body = playSongMatch[1]
            .replace(/^(?:the\s+)?(?:song|track)\s+/i, '')
            .replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '')
            .trim();
        if (body && !/^(?:next|previous|last|first|again|pause|music)$/i.test(body)) {
            const onAppMatch = body.match(/^(.+)\s+(?:on|in|using)\s+(.+)$/i);
            if (onAppMatch) {
                const songPart = onAppMatch[1]
                    .replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '')
                    .trim();
                const appPart = onAppMatch[2]
                    .replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '')
                    .trim();
                if (songPart && appPart && isRecognizedMusicTarget(appPart))
                    return {type: 'play_song', query: songPart, app: appPart};
            }
            return {type: 'play_song', query: body, app: null};
        }
    }

    // 15c. Convert Image File ("Convert file photo to jpg", "Convert banner.png to ico")
    const convertMatch = cleaned.match(
        /^convert\s+(?:(?:the|my)\s+)?(?:(?:file|image|picture|photo)\s+)?(.+?)\s+(?:to|into)\s+(.+)$/i
    );
    if (convertMatch) {
        let rawSource = convertMatch[1].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        const rawType = convertMatch[2].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        const targetType = parseSpokenImageType(rawType);
        if (rawSource && rawType) {
            let folder = null;
            const inFolder = rawSource.match(
                /^(.+?)\s+(?:in|from)\s+(?:(?:the|my)\s+)?(downloads?|documents?|desktop|pictures?|videos?|music|home)(?:\s+(?:folder|directory))?$/i
            );
            if (inFolder) {
                rawSource = inFolder[1].trim();
                folder = inFolder[2].trim();
            }
            if (targetType || /\b(?:file|image|picture|photo)\b/i.test(cleaned))
                return {type: 'convert_image', query: rawSource, folder, targetType};
        }
    }

    // 15d. Open Folder in Terminal ("Open Downloads in terminal", "Open terminal in Linotch")
    const openInTermMatch = cleaned.match(
        /^(?:open(?:\s+up)?|launch)\s+(?:(?:the|my)\s+)?(?:(?:folder|directory)\s+)?(.+?)(?:\s+(?:folder|directory))?\s+(?:in|inside|with)\s+(?:the\s+|a\s+)?terminal$/i
    );
    if (openInTermMatch) {
        const target = openInTermMatch[1].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        if (target && normalizeAppText(target).length > 0)
            return {type: 'open_terminal_folder', target};
    }

    const termInFolderMatch = cleaned.match(
        /^(?:(?:open(?:\s+up)?|launch)\s+)?(?:a\s+|the\s+)?terminal\s+(?:in|at|inside|for|to)\s+(?:(?:the|my)\s+)?(?:(?:folder|directory)\s+)?(.+?)(?:\s+(?:folder|directory))?$/i
    );
    if (termInFolderMatch) {
        const target = termInFolderMatch[1].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        if (target && normalizeAppText(target).length > 0)
            return {type: 'open_terminal_folder', target};
    }

    // 15d. Open Local File in Known Folder ("Open file resume in Documents", "Open resume in Downloads")
    const explicitFileInKnownFolderMatch = cleaned.match(
        /^(?:open(?:\s+up)?|launch)\s+(?:(?:the|my)\s+)?file\s+(.+?)\s+(?:in|from)\s+(?:(?:the|my)\s+)?(downloads?|documents?|desktop|pictures?|videos?|music|home)(?:\s+(?:folder|directory))?$/i
    );
    if (explicitFileInKnownFolderMatch) {
        const query = explicitFileInKnownFolderMatch[1].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        const folder = explicitFileInKnownFolderMatch[2].trim();
        if (query && folder)
            return {type: 'open_file', query, folder};
    }

    const fileInKnownFolderMatch = cleaned.match(
        /^(?:open(?:\s+up)?|launch)\s+(?:(?:the|my)\s+)?(.+?)(?:\s+file)?\s+(?:in|from)\s+(?:(?:the|my)\s+)?(downloads?|documents?|desktop|pictures?|videos?|music|home)(?:\s+(?:folder|directory))?$/i
    );
    if (fileInKnownFolderMatch) {
        const query = fileInKnownFolderMatch[1].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        const folder = fileInKnownFolderMatch[2].trim();
        if (query && folder)
            return {type: 'open_file', query, folder};
    }

    // 15e. Open File or Folder in Specific App ("Open Linotch in VS Code", "Open resume with Firefox")
    const openFolderInAppMatch = cleaned.match(
        /^(?:open(?:\s+up)?|launch)\s+(?:(?:the|my)\s+)?(?:(?:folder|directory)\s+(.+?)|(.+?)\s+(?:folder|directory))\s+(in|with|using)\s+(?:the\s+)?(.+)$/i
    );
    if (openFolderInAppMatch) {
        const target = (openFolderInAppMatch[1] || openFolderInAppMatch[2] || '')
            .replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '')
            .trim();
        const preposition = openFolderInAppMatch[3].toLowerCase();
        const app = openFolderInAppMatch[4].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        if (target && app)
            return {type: 'open_in_app', target, app, kind: 'folder', preposition};
    }

    const openFileInAppMatch = cleaned.match(
        /^(?:open(?:\s+up)?|launch)\s+(?:(?:the|my)\s+)?(?:file\s+(.+?)|(.+?)\s+file)\s+(in|with|using)\s+(?:the\s+)?(.+)$/i
    );
    if (openFileInAppMatch) {
        const target = (openFileInAppMatch[1] || openFileInAppMatch[2] || '')
            .replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '')
            .trim();
        const preposition = openFileInAppMatch[3].toLowerCase();
        const app = openFileInAppMatch[4].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        if (target && app)
            return {type: 'open_in_app', target, app, kind: 'file', preposition};
    }

    const openGenericInAppMatch = cleaned.match(
        /^(?:open(?:\s+up)?|launch)\s+(?:(?:the|my)\s+)?(.+?)\s+(in|with|using)\s+(?:the\s+)?(.+)$/i
    );
    if (openGenericInAppMatch) {
        const target = openGenericInAppMatch[1].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        const preposition = openGenericInAppMatch[2].toLowerCase();
        const app = openGenericInAppMatch[3].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        if (target && app)
            return {type: 'open_in_app', target, app, kind: 'auto', preposition};
    }

    // 15f. Open Local File ("Open file resume", "Open budget file")
    const explicitFileMatch = cleaned.match(
        /^(?:open(?:\s+up)?|launch)\s+(?:(?:the|my)\s+)?file\s+(.+)$/i
    );
    if (explicitFileMatch) {
        const query = explicitFileMatch[1].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        if (query && !/^(?:manager|explorer)$/i.test(query))
            return {type: 'open_file', query, folder: null};
    }

    const trailingFileMatch = cleaned.match(
        /^(?:open(?:\s+up)?|launch)\s+(?:(?:the|my)\s+)?(.+?)\s+file$/i
    );
    if (trailingFileMatch) {
        const query = trailingFileMatch[1].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        if (query)
            return {type: 'open_file', query, folder: null};
    }

    // 16. Open App / Folder / Website ("Open Firefox", "Open Downloads", "Open YouTube")
    const openMatch = cleaned.match(/^(?:open(?:\s+up)?|launch)[,:\s]+(.+)$/i);
    if (openMatch) {
        const target = openMatch[1].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        if (target && normalizeAppText(target).length > 0)
            return {type: 'open', target};
    }

    // 17. Close Running App ("Close Firefox", "Quit Spotify")
    const closeMatch = cleaned.match(/^(?:close|quit|exit)[,:\s]+(.+)$/i);
    if (closeMatch) {
        const target = closeMatch[1].replace(/^[\s"'`.,:;!?-]+|[\s"'`.,:;!?-]+$/g, '').trim();
        if (target && normalizeAppText(target).length > 0)
            return {type: 'close_app', target};
    }

    return null;
}

// --- Window & System Action Helpers ---

function maximizeWindow(win) {
    try {
        if (Meta.MaximizeFlags?.BOTH !== undefined)
            win.maximize(Meta.MaximizeFlags.BOTH);
        else
            win.maximize();
    } catch (_e) {
        try {
            win.maximize();
        } catch (_e2) {
            // Ignore
        }
    }
}

function unmaximizeWindow(win) {
    try {
        if (Meta.MaximizeFlags?.BOTH !== undefined)
            win.unmaximize(Meta.MaximizeFlags.BOTH);
        else
            win.unmaximize();
    } catch (_e) {
        try {
            win.unmaximize();
        } catch (_e2) {
            // Ignore
        }
    }
}

function snapWindow(win, side) {
    unmaximizeWindow(win);
    if (win.fullscreen)
        win.unmake_fullscreen();

    const monitorIdx = win.get_monitor();
    const workspace = win.get_workspace() ?? global.workspace_manager?.get_active_workspace();
    const workArea = workspace?.get_work_area_for_monitor(monitorIdx) ??
        Main.layoutManager.getWorkAreaForMonitor(monitorIdx);
    if (!workArea)
        return;

    const halfW = Math.floor(workArea.width / 2);
    const targetX = side === 'left' ? workArea.x : workArea.x + halfW;
    const targetW = side === 'left' ? halfW : workArea.width - halfW;
    win.move_resize_frame(true, targetX, workArea.y, targetW, workArea.height);
}

function lockScreen() {
    try {
        if (Main.screenShield && typeof Main.screenShield.lock === 'function') {
            Main.screenShield.lock(true);
            return;
        }
    } catch (_e) {
        // Fall back to DBus ScreenSaver
    }

    try {
        Gio.DBus.session.call(
            'org.gnome.ScreenSaver',
            '/org/gnome/ScreenSaver',
            'org.gnome.ScreenSaver',
            'Lock',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            null
        );
    } catch (_e) {
        // Ignore
    }
}

function suspendComputer() {
    try {
        Gio.DBus.system.call(
            'org.freedesktop.login1',
            '/org/freedesktop/login1',
            'org.freedesktop.login1.Manager',
            'Suspend',
            new GLib.Variant('(b)', [true]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            null
        );
    } catch (_e) {
        // Ignore
    }
}

// --- Command Dispatcher ---

export function executeVoiceCommand(cmd, ctx) {
    if (!cmd)
        return;

    switch (cmd.type) {
    case 'cancel_assistant':
        ctx.dismissSpotlight?.();
        return;

    case 'calculate':
        ctx.playCommandChime?.();
        ctx.showSpotlightStatus(cmd.result.formatted);
        return;

    case 'search': {
        const encoded = encodeURIComponent(cmd.query);
        const url =
            cmd.engine === 'duckduckgo'
                ? `https://duckduckgo.com/?q=${encoded}`
                : `https://www.google.com/search?q=${encoded}`;
        ctx.closeSpotlight(() => launchUri(url));
        return;
    }

    case 'open_site': {
        ctx.resolveSite(cmd.target, true, url => {
            if (url)
                ctx.closeSpotlight(() => launchUri(url));
            else
                ctx.showSpotlightStatus('Site is unavailable');
        });
        return;
    }

    case 'convert_image': {
        if (!cmd.targetType) {
            ctx.showSpotlightStatus('Unsupported image format');
            return;
        }
        if (!ctx.convertImage) {
            ctx.showSpotlightStatus('Image conversion unavailable');
            return;
        }

        ctx.showSpotlightStatus(`Converting to .${cmd.targetType}…`);
        ctx.convertImage(cmd.query, cmd.targetType, cmd.folder, res => {
            if (ctx.isSpotlightActive && !ctx.isSpotlightActive())
                return;

            if (res?.ok && res.dst_name) {
                const shortName = res.dst_name.length > 26
                    ? `${res.dst_name.slice(0, 25)}…`
                    : res.dst_name;
                ctx.closeSpotlight(() => {
                    ctx.showToast({
                        iconName: 'image-x-generic-symbolic',
                        label: 'Converted',
                        value: shortName,
                        color: '#30d158',
                    });
                });
                return;
            }

            if (res?.error === 'not_found')
                ctx.showSpotlightStatus('Image file not found');
            else if (res?.error === 'unsupported_format')
                ctx.showSpotlightStatus('Unsupported image format');
            else
                ctx.showSpotlightStatus('Image conversion failed');
        });
        return;
    }

    case 'open_terminal_folder': {
        const launchTermForDir = (dirPath, displayName) => {
            const ok = openFolderInTerminal(dirPath);
            if (ok) {
                ctx.showToast({
                    iconName: 'utilities-terminal-symbolic',
                    label: 'Terminal',
                    value: displayName,
                    color: '#30d158',
                });
            } else {
                ctx.showToast({
                    iconName: 'utilities-terminal-symbolic',
                    label: 'Terminal',
                    value: 'Not found',
                    color: '#ff453a',
                });
            }
        };

        const special = findSpecialFolder(cmd.target);
        if (special) {
            const dirPath = Gio.File.new_for_uri(special.uri).get_path();
            if (dirPath) {
                const label = GLib.path_get_basename(dirPath) || special.name;
                ctx.closeSpotlight(() => launchTermForDir(dirPath, label));
                return;
            }
        }

        if (!ctx.resolveFolder) {
            ctx.showSpotlightStatus('Folder not found');
            return;
        }

        ctx.showSpotlightStatus('Finding folder…');
        ctx.resolveFolder(cmd.target, resolved => {
            if (ctx.isSpotlightActive && !ctx.isSpotlightActive())
                return;
            if (resolved?.path)
                ctx.closeSpotlight(() => launchTermForDir(resolved.path, resolved.name || cmd.target));
            else
                ctx.showSpotlightStatus('Folder not found');
        });
        return;
    }

    case 'open_in_app': {
        const appInfo = findInstalledApp(cmd.app);
        if (!appInfo) {
            // If user said "Open {file} in {subfolder}" (e.g. "Open README in Linotch"),
            // check if cmd.app is actually a user folder containing that file
            if (cmd.preposition === 'in' && cmd.kind !== 'folder' && ctx.resolveFile) {
                ctx.showSpotlightStatus('Finding file…');
                ctx.resolveFile(cmd.target, cmd.app, resolved => {
                    if (ctx.isSpotlightActive && !ctx.isSpotlightActive())
                        return;
                    if (resolved?.uri) {
                        const shortName = resolved.name.length > 26
                            ? `${resolved.name.slice(0, 25)}…`
                            : resolved.name;
                        ctx.closeSpotlight(() => {
                            launchUri(resolved.uri);
                            ctx.showToast({
                                iconName: 'text-x-generic-symbolic',
                                label: 'File',
                                value: shortName,
                                color: '#3b9eff',
                            });
                        });
                    } else {
                        ctx.showSpotlightStatus('Unsupported file or app');
                    }
                });
                return;
            }

            ctx.showSpotlightStatus('Unsupported file or app');
            return;
        }

        const openResolved = resolved => {
            if (!resolved?.path) {
                ctx.showSpotlightStatus('Unsupported file or app');
                return;
            }

            const isDir = Boolean(resolved.is_dir);
            if (!isAppCompatibleWithPath(appInfo, resolved.path, isDir)) {
                ctx.showSpotlightStatus('Unsupported file or app');
                return;
            }

            const appName = appInfo.get_name?.() || cmd.app;
            const shortName = resolved.name.length > 24
                ? `${resolved.name.slice(0, 23)}…`
                : resolved.name;

            ctx.closeSpotlight(() => {
                const ok = openPathInApp(appInfo, resolved.path, isDir);
                if (ok) {
                    ctx.showToast({
                        iconName: isDir ? 'folder-symbolic' : 'text-x-generic-symbolic',
                        label: appName,
                        value: shortName,
                        color: '#3b9eff',
                    });
                } else {
                    ctx.showToast({
                        iconName: 'dialog-error-symbolic',
                        label: appName,
                        value: 'Unsupported',
                        color: '#ff453a',
                    });
                }
            });
        };

        // Fast path for special XDG folders ("Open Downloads in VS Code")
        if (cmd.kind !== 'file') {
            const special = findSpecialFolder(cmd.target);
            if (special) {
                const dirPath = Gio.File.new_for_uri(special.uri).get_path();
                if (dirPath) {
                    openResolved({
                        name: GLib.path_get_basename(dirPath) || special.name,
                        path: dirPath,
                        uri: special.uri,
                        is_dir: true,
                    });
                    return;
                }
            }
        }

        if (!ctx.resolvePath) {
            ctx.showSpotlightStatus('Unsupported file or app');
            return;
        }

        ctx.showSpotlightStatus(`Opening in ${appInfo.get_name?.() || cmd.app}…`);
        ctx.resolvePath(cmd.target, cmd.kind, resolved => {
            if (ctx.isSpotlightActive && !ctx.isSpotlightActive())
                return;
            openResolved(resolved);
        });
        return;
    }

    case 'open_file': {
        if (!ctx.resolveFile) {
            ctx.showSpotlightStatus('File search unavailable');
            return;
        }

        ctx.showSpotlightStatus('Finding file…');
        ctx.resolveFile(cmd.query, cmd.folder, resolved => {
            if (ctx.isSpotlightActive && !ctx.isSpotlightActive())
                return;
            if (resolved?.uri) {
                const shortName = resolved.name.length > 26
                    ? `${resolved.name.slice(0, 25)}…`
                    : resolved.name;
                ctx.closeSpotlight(() => {
                    launchUri(resolved.uri);
                    ctx.showToast({
                        iconName: 'text-x-generic-symbolic',
                        label: 'File',
                        value: shortName,
                        color: '#3b9eff',
                    });
                });
            } else {
                ctx.showSpotlightStatus('File not found');
            }
        });
        return;
    }

    case 'open': {
        const wantsFolderExplicitly = /\b(?:folder|directory)\b/i.test(cmd.target);
        const folder = findSpecialFolder(cmd.target);
        if (folder && (wantsFolderExplicitly || folder.name !== 'music')) {
            ctx.closeSpotlight(() => launchUri(folder.uri));
            return;
        }

        if (wantsFolderExplicitly && ctx.resolveFolder) {
            ctx.showSpotlightStatus('Finding folder…');
            ctx.resolveFolder(cmd.target, resolved => {
                if (ctx.isSpotlightActive && !ctx.isSpotlightActive())
                    return;
                if (resolved?.uri)
                    ctx.closeSpotlight(() => launchUri(resolved.uri));
                else
                    ctx.showSpotlightStatus('Folder not found');
            });
            return;
        }

        // Explicit local file extension (e.g. "Open resume.pdf", "Open notes dot md")
        if (hasLocalFileExtension(cmd.target) && ctx.resolveFile) {
            ctx.showSpotlightStatus('Finding file…');
            ctx.resolveFile(cmd.target, null, resolved => {
                if (ctx.isSpotlightActive && !ctx.isSpotlightActive())
                    return;
                if (resolved?.uri) {
                    const shortName = resolved.name.length > 26
                        ? `${resolved.name.slice(0, 25)}…`
                        : resolved.name;
                    ctx.closeSpotlight(() => {
                        launchUri(resolved.uri);
                        ctx.showToast({
                            iconName: 'text-x-generic-symbolic',
                            label: 'File',
                            value: shortName,
                            color: '#3b9eff',
                        });
                    });
                } else {
                    ctx.showSpotlightStatus('File not found');
                }
            });
            return;
        }

        // 2. Installed desktop apps & PWAs
        const appInfo = findInstalledApp(cmd.target);
        if (appInfo) {
            ctx.closeSpotlight(() => launchInstalledApp(appInfo));
            return;
        }

        if (folder) {
            ctx.closeSpotlight(() => launchUri(folder.uri));
            return;
        }

        // 3. Websites (explicit domains, browser bookmarks/history, or live TLD probe),
        //    with automatic fallback to local files if no site matches
        ctx.resolveSite(cmd.target, false, url => {
            if (ctx.isSpotlightActive && !ctx.isSpotlightActive())
                return;
            if (url) {
                ctx.closeSpotlight(() => launchUri(url));
                return;
            }
            if (ctx.resolveFile) {
                ctx.resolveFile(cmd.target, null, resolved => {
                    if (ctx.isSpotlightActive && !ctx.isSpotlightActive())
                        return;
                    if (resolved?.uri) {
                        const shortName = resolved.name.length > 26
                            ? `${resolved.name.slice(0, 25)}…`
                            : resolved.name;
                        ctx.closeSpotlight(() => {
                            launchUri(resolved.uri);
                            ctx.showToast({
                                iconName: 'text-x-generic-symbolic',
                                label: 'File',
                                value: shortName,
                                color: '#3b9eff',
                            });
                        });
                    } else {
                        ctx.showSpotlightStatus('App is unavailable');
                    }
                });
            } else {
                ctx.showSpotlightStatus('App is unavailable');
            }
        });
        return;
    }

    case 'close_app': {
        const runningMatch = findRunningApp(cmd.target);
        if (runningMatch) {
            ctx.closeSpotlight(() => {
                closeRunningApp(runningMatch);
                ctx.showToast({
                    iconName: 'window-close-symbolic',
                    label: runningMatch.name,
                    value: 'Closed',
                    color: '#ff453a',
                });
            });
            return;
        }

        const installed = findInstalledApp(cmd.target);
        ctx.showSpotlightStatus(installed ? 'App is not running' : 'App is unavailable');
        return;
    }

    case 'play_song': {
        const target = resolveMusicAppTarget(cmd.app);
        if (!target) {
            ctx.showSpotlightStatus('No music app installed');
            return;
        }
        if (target.missing) {
            ctx.showSpotlightStatus(`${target.displayName} is not installed`);
            return;
        }
        if (!ctx.resolveSong) {
            ctx.showSpotlightStatus('Song lookup unavailable');
            return;
        }

        ctx.showSpotlightStatus(`Finding song on ${target.displayName}…`);
        ctx.resolveSong(cmd.query, target.platform, resolved => {
            if (ctx.isSpotlightActive && !ctx.isSpotlightActive())
                return;

            if (resolved && (resolved.uri || resolved.url)) {
                ctx.closeSpotlight(() => playResolvedTrack(target, resolved, ctx));
                return;
            }

            // Local players like VLC/mpv can optionally stream via YouTube if not found in ~/Music
            if (target.isLocal && target.spec.youtubeFallback) {
                ctx.resolveSong(cmd.query, 'youtube', ytResolved => {
                    if (ctx.isSpotlightActive && !ctx.isSpotlightActive())
                        return;
                    if (ytResolved && ytResolved.exact && ytResolved.url)
                        ctx.closeSpotlight(() => playResolvedTrack(target, ytResolved, ctx));
                    else
                        ctx.showSpotlightStatus('Song not found');
                });
                return;
            }

            ctx.showSpotlightStatus('Song not found');
        });
        return;
    }

    case 'media': {
        ctx.closeSpotlight(() => {
            const media = ctx.mediaMonitor;
            if (!media)
                return;
            if (cmd.action === 'play') {
                media.play();
                ctx.showToast({iconName: 'media-playback-start-symbolic', label: 'Media', value: 'Playing', color: '#30d158'});
            } else if (cmd.action === 'pause') {
                media.pause();
                ctx.showToast({iconName: 'media-playback-pause-symbolic', label: 'Media', value: 'Paused', color: '#8e8e93'});
            } else if (cmd.action === 'play_pause') {
                media.playPause();
            } else if (cmd.action === 'next') {
                media.next();
                ctx.showToast({iconName: 'media-skip-forward-symbolic', label: 'Media', value: 'Next', color: '#3b9eff'});
            } else if (cmd.action === 'previous') {
                media.previous();
                ctx.showToast({iconName: 'media-skip-backward-symbolic', label: 'Media', value: 'Previous', color: '#3b9eff'});
            } else if (cmd.action === 'switch_player') {
                media.switchPlayer(1);
                ctx.showToast({iconName: 'audio-x-generic-symbolic', label: 'Player', value: 'Switched', color: '#3b9eff'});
            }
        });
        return;
    }

    case 'volume_delta':
        ctx.closeSpotlight(() => ctx.statusMonitor?.adjustVolume(cmd.delta));
        return;

    case 'volume_set':
        ctx.closeSpotlight(() => ctx.statusMonitor?.setVolumePercent(cmd.percent));
        return;

    case 'volume_mute':
        ctx.closeSpotlight(() => ctx.statusMonitor?.setOutputMuted(cmd.muted));
        return;

    case 'mic_mute':
        ctx.closeSpotlight(() => ctx.statusMonitor?.setMicMuted(cmd.muted));
        return;

    case 'brightness_delta':
        ctx.closeSpotlight(() => ctx.statusMonitor?.adjustBrightness(cmd.delta));
        return;

    case 'brightness_set':
        ctx.closeSpotlight(() => ctx.statusMonitor?.setBrightnessPercent(cmd.percent));
        return;

    case 'wifi':
        ctx.closeSpotlight(() => {
            if (cmd.action === 'on')
                ctx.statusMonitor?.setWifiEnabled(true);
            else if (cmd.action === 'off')
                ctx.statusMonitor?.setWifiEnabled(false);
            else
                ctx.statusMonitor?.toggleWifi();
        });
        return;

    case 'bluetooth':
        ctx.closeSpotlight(() => {
            if (cmd.action === 'on')
                ctx.statusMonitor?.setBluetoothEnabled(true);
            else if (cmd.action === 'off')
                ctx.statusMonitor?.setBluetoothEnabled(false);
            else
                ctx.statusMonitor?.toggleBluetooth();
        });
        return;

    case 'night_light':
        ctx.closeSpotlight(() => {
            if (cmd.action === 'on')
                ctx.statusMonitor?.setNightLightEnabled(true);
            else if (cmd.action === 'off')
                ctx.statusMonitor?.setNightLightEnabled(false);
            else
                ctx.statusMonitor?.toggleNightLight();
        });
        return;

    case 'dnd':
        ctx.closeSpotlight(() => {
            if (cmd.action === 'on')
                ctx.statusMonitor?.setDoNotDisturbEnabled(true);
            else if (cmd.action === 'off')
                ctx.statusMonitor?.setDoNotDisturbEnabled(false);
            else
                ctx.statusMonitor?.toggleDoNotDisturb();
        });
        return;

    case 'power_profile':
        ctx.closeSpotlight(() => ctx.statusMonitor?.setPowerProfile(cmd.profile));
        return;

    case 'start_timer':
        ctx.closeSpotlight(() => ctx.startVoiceTimer(cmd.seconds));
        return;

    case 'cancel_timer':
        ctx.closeSpotlight(() => ctx.cancelVoiceTimer());
        return;

    case 'pomodoro': {
        ctx.closeSpotlight(() => {
            const pomo = ctx.pomodoroTimer;
            if (!pomo)
                return;
            if (cmd.action === 'start') {
                pomo.start();
                ctx.showToast({iconName: 'alarm-symbolic', label: 'Pomodoro', value: 'Started', color: '#ff453a'});
            } else if (cmd.action === 'pause') {
                if (ctx.hasActiveVoiceTimer?.()) {
                    ctx.cancelVoiceTimer();
                } else {
                    pomo.pause();
                    ctx.showToast({iconName: 'alarm-symbolic', label: 'Pomodoro', value: 'Paused', color: '#8e8e93'});
                }
            } else if (cmd.action === 'reset') {
                pomo.reset();
                ctx.showToast({iconName: 'alarm-symbolic', label: 'Pomodoro', value: 'Reset', color: '#3b9eff'});
            } else if (cmd.action === 'skip') {
                pomo.nextPhase();
                ctx.showToast({
                    iconName: 'alarm-symbolic',
                    label: 'Pomodoro',
                    value: pomo.state.label,
                    color: pomo.state.color,
                });
            }
        });
        return;
    }

    case 'workspace': {
        ctx.closeSpotlight(() => {
            const wm = global.workspace_manager;
            if (!wm)
                return;
            const count = wm.n_workspaces;
            if (count <= 0)
                return;

            let targetIdx;
            if (typeof cmd.index === 'number')
                targetIdx = Math.max(0, Math.min(count - 1, cmd.index));
            else
                targetIdx = Math.max(0, Math.min(count - 1, wm.get_active_workspace_index() + cmd.delta));

            const ws = wm.get_workspace_by_index(targetIdx);
            ws?.activate(global.get_current_time());
        });
        return;
    }

    case 'window': {
        ctx.closeSpotlight(() => {
            const win = global.display?.focus_window;
            if (!win)
                return;

            const now = global.get_current_time();
            if (cmd.action === 'close')
                win.delete(now);
            else if (cmd.action === 'maximize')
                maximizeWindow(win);
            else if (cmd.action === 'unmaximize')
                unmaximizeWindow(win);
            else if (cmd.action === 'minimize')
                win.minimize();
            else if (cmd.action === 'fullscreen') {
                if (win.fullscreen)
                    win.unmake_fullscreen();
                else
                    win.make_fullscreen();
            } else if (cmd.action === 'snap_left')
                snapWindow(win, 'left');
            else if (cmd.action === 'snap_right')
                snapWindow(win, 'right');
        });
        return;
    }

    case 'overview':
        ctx.closeSpotlight(() => Main.overview?.toggle?.());
        return;

    case 'show_desktop': {
        ctx.closeSpotlight(() => {
            const ws = global.workspace_manager?.get_active_workspace();
            if (!ws)
                return;
            for (const win of ws.list_windows()) {
                if (!win.minimized && win.window_type === Meta.WindowType.NORMAL)
                    win.minimize();
            }
        });
        return;
    }

    case 'screenshot':
        ctx.closeSpotlight(() => {
            ctx.scheduleDelayed(260, () => {
                try {
                    Main.screenshotUI?.open?.();
                } catch (_e) {
                    // Ignore
                }
            });
        });
        return;

    case 'clear_notifications':
        ctx.closeSpotlight(() => {
            ctx.notificationMonitor?.clearHistory();
            ctx.showToast({
                iconName: 'preferences-system-notifications-symbolic',
                label: 'Notifications',
                value: 'Cleared',
                color: '#3b9eff',
            });
        });
        return;

    case 'lock_screen':
        ctx.closeSpotlight(() => ctx.scheduleDelayed(180, () => lockScreen()));
        return;

    case 'suspend':
        ctx.closeSpotlight(() => ctx.scheduleDelayed(180, () => suspendComputer()));
        return;
    }
}
