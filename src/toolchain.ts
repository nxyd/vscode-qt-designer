/**
 * Toolchain: detect the local Qt, build the C++ renderer on first use, compile qrc files.
 *
 * Cross-platform strategy: no prebuilt binaries (Qt5/Qt6 ABI and version differences
 * make them fail to load). Build once with the local Qt and reuse that build forever.
 * Qt 4 is rejected: it is EOL and its QtUiTools layout differs, so a Qt 4 qmake must
 * never shadow a working Qt 5/6 on the same machine.
 */
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { parseXml } from './uiXml';

export interface ExecResult {
    code: number;
    stdout: string;
    stderr: string;
}

export function exec(cmd: string, args: string[], cwd?: string, timeout = 180000,
    env?: NodeJS.ProcessEnv): Promise<ExecResult> {
    return new Promise((resolve) => {
        cp.execFile(cmd, args, { cwd, timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true, env },
            (err, stdout, stderr) => {
                const code = err && typeof (err as NodeJS.ErrnoException & { code?: number }).code === 'number'
                    ? Number((err as NodeJS.ErrnoException & { code?: number }).code)
                    : (err ? 1 : 0);
                resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
            });
    });
}

function exists(p: string): boolean {
    try { fs.accessSync(p); return true; } catch { return false; }
}
/** qmake's release/debug targets put the binary in a subdirectory (release/ on MinGW). */
function resolveHelper(buildDir: string, exe: string): string | undefined {
    for (const p of [path.join(buildDir, exe), path.join(buildDir, 'release', exe),
        path.join(buildDir, 'debug', exe)]) {
        if (exists(p)) { return p; }
    }
    return undefined;
}

function which(cmd: string): string | undefined {
    const isWin = process.platform === 'win32';
    const names = isWin ? [`${cmd}.exe`, `${cmd}.bat`, `${cmd}.cmd`] : [cmd];
    const dirs = (process.env.PATH ?? '').split(isWin ? ';' : ':').filter(Boolean);
    for (const dir of dirs) {
        for (const n of names) {
            const p = path.join(dir, n);
            if (exists(p)) { return p; }
        }
    }
    return undefined;
}

export interface QtInfo {
    qmake: string;
    version: string;
    major: number;
    bins: string;
    rcc?: string;
    headers: string;
    libs: string;
    specDir: string;
    makeTool: string;
    uitoolsInclude?: string;
    uitoolsLib?: string;
    /** Qt 4 (or older) qmake binaries that were found and rejected. */
    skipped: string[];
    /**
     * Why the qmake from "qtDesigner.qmakePath" is *not* the one detected, straight from the
     * probe that already ran (no extra command is executed for diagnostics). Undefined when
     * the configured qmake is in use or none was configured; the auto-discovery fallback
     * itself stays.
     */
    overrideIssue?: string;
}

/** Oldest Qt the renderer can be built against; Qt 4 is EOL and laid out differently. */
const MIN_QT_MAJOR = 5;

/** "6.5.3" before "5.15.2", "5.15.2" before "5.9.9". */
function compareVersionDesc(a: string, b: string): number {
    const pa = a.split(/[^\d]+/).filter(Boolean).map(Number);
    const pb = b.split(/[^\d]+/).filter(Boolean).map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pb[i] ?? -1) - (pa[i] ?? -1);
        if (d !== 0) { return d; }
    }
    return b.localeCompare(a);
}

/** Scan <root>/<version>/<kit>/bin/qmake and the flat <root>/Qt<version>/bin/qmake. */
function scanQtRoots(roots: string[]): string[] {
    const out: string[] = [];
    const exe = process.platform === 'win32' ? 'qmake.exe' : 'qmake';
    for (const root of roots) {
        if (!exists(root)) { continue; }
        for (const ver of safeReaddir(root).sort(compareVersionDesc)) {
            // The installer creates <version>/<kit>/bin; the binary archives unpack to
            // "Qt<version>/bin" with no kit level, so accept both spellings.
            if (!/^(?:qt)?\d/i.test(ver)) { continue; }
            const base = path.join(root, ver);
            const flat = path.join(base, 'bin', exe);
            if (exists(flat)) { out.push(flat); }
            for (const kit of safeReaddir(base).sort()) {
                const p = path.join(base, kit, 'bin', exe);
                if (exists(p)) { out.push(p); }
            }
        }
    }
    return out;
}

/** Common Qt install locations, used when qmake is not on PATH. Newer Qt first. */
function candidateQmakePaths(): string[] {
    const out: string[] = [];
    const plat = process.platform;
    if (plat === 'win32') {
        out.push(...scanQtRoots(['C:\\Qt', 'D:\\Qt', 'C:\\Program Files\\Qt']));
    } else if (plat === 'darwin') {
        out.push(...scanQtRoots([path.join(os.homedir(), 'Qt'), '/opt/Qt', '/Applications/Qt']));
        if (exists('/opt/homebrew/opt/qt/bin/qmake')) { out.push('/opt/homebrew/opt/qt/bin/qmake'); }
        if (exists('/usr/local/opt/qt/bin/qmake')) { out.push('/usr/local/opt/qt/bin/qmake'); }
    } else {
        // The distro default first (qtchooser / update-alternatives), then Qt 6, then Qt 5.
        for (const p of ['/usr/bin/qmake', '/usr/bin/qmake6', '/usr/bin/qmake-qt6',
            '/usr/bin/qmake-qt5', '/usr/local/bin/qmake']) {
            if (exists(p)) { out.push(p); }
        }
        out.push(...scanQtRoots([path.join(os.homedir(), 'Qt'), '/opt/Qt']));
        // Multiarch layouts: /usr/lib/<triplet>/qt6/bin/qmake and /usr/lib64/qt6/bin/qmake.
        for (const lib of ['/usr/lib', '/usr/local/lib', '/usr/lib64']) {
            for (const dir of safeReaddir(lib).sort()) {
                if (dir !== 'qt5' && dir !== 'qt6' && !/-linux-gnu/.test(dir)) { continue; }
                for (const v of ['qt6', 'qt5']) {
                    const p = path.join(lib, dir, v, 'bin', 'qmake');
                    if (exists(p)) { out.push(p); }
                }
            }
        }
    }
    return [...new Set(out)];
}

function safeReaddir(dir: string): string[] {
    try { return fs.readdirSync(dir); } catch { return []; }
}

function pickMakeTool(spec: string): string {
    if (process.platform !== 'win32') { return 'make'; }
    if (/msvc/i.test(spec)) { return which('jom') ? 'jom' : 'nmake'; }
    if (/(?:g\+\+|mingw)/i.test(spec)) { return 'mingw32-make'; }
    for (const t of ['jom', 'mingw32-make', 'nmake']) {
        if (which(t)) { return t; }
    }
    return 'mingw32-make';
}

export async function detectQt(qmakeOverride?: string): Promise<QtInfo> {
    const tried: string[] = [];
    const skipped: string[] = [];
    /** Why the configured qmake (qtDesigner.qmakePath) was dropped, from its own probe. */
    let overrideIssue: string | undefined;
    const candidates: string[] = [];
    if (qmakeOverride) { candidates.push(qmakeOverride); }
    const fromPath = which('qmake') ?? which('qmake6') ?? which('qmake-qt6') ?? which('qmake-qt5');
    if (fromPath) { candidates.push(fromPath); }
    candidates.push(...candidateQmakePaths());

    for (const qmake of candidates) {
        tried.push(qmake);
        // The configured qmake is the first candidate; remember why its own probe failed so
        // the fallback can say so out loud instead of running another kit in silence.
        const isOverride = !!qmakeOverride && qmake === qmakeOverride;
        if (!exists(qmake)) {
            if (isOverride) { overrideIssue = vscode.l10n.t('the file does not exist'); }
            continue;
        }
        const query = await exec(qmake, ['-query']);
        if (query.code !== 0) {
            if (isOverride) { overrideIssue = vscode.l10n.t('"qmake -query" failed (exit {0})', query.code); }
            continue;
        }
        const fields = new Map<string, string>();
        for (const line of query.stdout.split(/\r?\n/)) {
            const split = line.indexOf(':');
            if (split > 0) { fields.set(line.slice(0, split), line.slice(split + 1).trim()); }
        }
        const version = fields.get('QT_VERSION') ?? '';
        const major = parseInt(version.split('.')[0], 10);
        // Qt 4 is EOL and ships QtUiTools as libQtUiTools (no qt4/ header dir), so the
        // renderer cannot be built against it. Skip it instead of letting a stale Qt 4
        // qmake shadow a working Qt 5/6 on a machine that has both.
        if (!(major >= MIN_QT_MAJOR)) {
            if (isOverride) { overrideIssue = vscode.l10n.t('Qt {0} is too old, Qt 5 or 6 is required', version || '(unknown)'); }
            skipped.push(`${version || '(unknown)'} — ${qmake}`);
            continue;
        }
        const spec = fields.get('QMAKE_XSPEC') || fields.get('QMAKE_SPEC') || '';
        const rccName = process.platform === 'win32' ? 'rcc.exe' : 'rcc';
        // Distribution builds of Qt 6 may install rcc under libexec instead of bin.
        const rcc = ['QT_HOST_BINS', 'QT_HOST_LIBEXECS', 'QT_INSTALL_BINS', 'QT_INSTALL_LIBEXECS']
            .map((key) => fields.get(key))
            .filter((dir): dir is string => !!dir)
            .map((dir) => path.join(dir, rccName))
            .find(exists);
        const info: QtInfo = {
            qmake,
            version,
            major,
            bins: fields.get('QT_INSTALL_BINS') ?? '',
            rcc,
            headers: fields.get('QT_INSTALL_HEADERS') ?? '',
            libs: fields.get('QT_INSTALL_LIBS') ?? '',
            specDir: spec,
            makeTool: pickMakeTool(spec),
            skipped,
        };
        Object.assign(info, findUiTools(info));
        if (qmakeOverride && qmake !== qmakeOverride && overrideIssue) { info.overrideIssue = overrideIssue; }
        return info;
    }
    const reason = skipped.length
        ? vscode.l10n.t('Qt 4.x is not supported. Install Qt 5 or 6 and set "qtDesigner.qmakePath" to its qmake.')
            + '\n  ' + skipped.join('\n  ')
        : vscode.l10n.t('qmake was not found. Set "qtDesigner.qmakePath" in the settings, or add the Qt bin directory to PATH.');
    // No usable kit at all: keep the original error, but name the configured qmake and the
    // reason its own probe failed - the path the user typed is the first thing to check.
    const overrideNote = qmakeOverride && overrideIssue
        ? vscode.l10n.t('The configured "qtDesigner.qmakePath" ({0}) could not be used: {1}', qmakeOverride, overrideIssue)
        + '\n'
        : '';
    throw new Error(overrideNote + reason + '\n' + vscode.l10n.t('Tried:') + ' ' + (tried.join('\n') || '(none)'));
}

/**
 * The setting "qtDesigner.qmakePath" names a qmake but the detection runs another one (the
 * auto-discovery fallback this file has always had). Returns the sentence for the preview's
 * setting-problems strip; undefined when there is nothing to report. Pure: it judges values
 * that were already probed and never runs a command.
 */
export function qmakeFallbackNote(configured: string | undefined,
    used: { qmake: string; overrideIssue?: string } | undefined): string | undefined {
    const want = (configured ?? '').trim();
    if (!want || !used) { return undefined; }
    const norm = (p: string) => {
        const abs = path.resolve(p);
        return process.platform === 'win32' ? abs.toLowerCase() : abs;
    };
    if (norm(want) === norm(used.qmake)) { return undefined; }
    return used.overrideIssue
        ? vscode.l10n.t('qtDesigner.qmakePath "{0}" could not be used ({1}); the preview runs with "{2}".',
            want, used.overrideIssue, used.qmake)
        : vscode.l10n.t('qtDesigner.qmakePath "{0}" was not used; the preview runs with "{1}".',
            want, used.qmake);
}

/**
 * `qtDesigner.qmakePath` as both the toolchain and the preview's setting-problems strip read
 * it, so the two cannot disagree. A non-string (a number or null slipped into settings.json)
 * is ignored instead of crashing on `.trim()`, and blanks are treated as "not set".
 */
export function configuredQmakePath(): string | undefined {
    const raw = vscode.workspace.getConfiguration('qtDesigner').get<unknown>('qmakePath');
    if (typeof raw !== 'string') { return undefined; }
    return raw.trim() || undefined;
}

/** Locate QtUiTools (the module that provides QUiLoader). */
function findUiTools(info: QtInfo): { uitoolsInclude?: string; uitoolsLib?: string } {
    // The selected major goes first: some distros use a shared QT_INSTALL_HEADERS root
    // (/usr/include) where qt5/ and qt6/ sit side by side, and picking the wrong one
    // pairs Qt 5 headers with a Qt 6 library.
    const incDirs = [...new Set([
        path.join(info.headers, 'QtUiTools'),
        path.join(info.headers, `qt${info.major}`, 'QtUiTools'),
        path.join(info.headers, 'qt5', 'QtUiTools'),
        path.join(info.headers, 'qt6', 'QtUiTools'),
    ])];
    // MinGW links the static import library (libQt5UiTools.a), MSVC the .lib. Try the one that
    // matches the make tool first, so a machine with both installed picks correctly.
    const libNames = process.platform === 'win32'
        ? (info.makeTool === 'nmake' || info.makeTool === 'jom'
            ? [`Qt${info.major}UiTools.lib`, `libQt${info.major}UiTools.a`]
            : [`libQt${info.major}UiTools.a`, `Qt${info.major}UiTools.lib`])
        : [`libQt${info.major}UiTools.so`, `libQt${info.major}UiTools.dylib`, `libQt${info.major}UiTools.a`];

    // Environment variables win over detection (non-standard Qt installs, and the tests)
    let uitoolsInclude: string | undefined = process.env.QTUI_UITOOLS_INCLUDE || undefined;
    if (!uitoolsInclude || !exists(path.join(uitoolsInclude, 'quiloader.h'))) {
        uitoolsInclude = undefined;
        for (const d of incDirs) {
            if (exists(path.join(d, 'quiloader.h'))) { uitoolsInclude = d; break; }
        }
    }
    let uitoolsLib: string | undefined = process.env.QTUI_UITOOLS_LIB || undefined;
    if (!uitoolsLib || !exists(uitoolsLib)) {
        uitoolsLib = undefined;
        for (const n of libNames) {
            const p = path.join(info.libs, n);
            if (exists(p)) { uitoolsLib = p; break; }
        }
    }
    return { uitoolsInclude, uitoolsLib };
}

export interface BuildResult {
    helper: string;
    qt: QtInfo;
    built: boolean;
}

export class Toolchain {
    private cached?: BuildResult;
    private building?: Promise<BuildResult>;
    private configuredQmake?: string;
    private readonly pendingRcc = new Map<string, Promise<string | undefined>>();
    private readonly resources = new Map<string, {
        manifest: string; checked: number; files: Promise<string[]>; signature: Promise<string>;
    }>();

    constructor(private readonly context: vscode.ExtensionContext,
        private readonly log: vscode.OutputChannel) { }

    /** Qt of the last successful ensure(); undefined while nothing has been detected yet. */
    get detectedQt(): QtInfo | undefined { return this.cached?.qt; }

    private get helperSrcDir(): string {
        return path.join(this.context.extensionPath, 'helper');
    }

    private get storageDir(): string {
        return this.context.globalStorageUri.fsPath;
    }

    private sourceHash(): string {
        const h = crypto.createHash('sha1');
        for (const f of safeReaddir(this.helperSrcDir).filter((name) => /\.(?:cpp|h|pro)$/.test(name)).sort()) {
            h.update(f);
            try {
                h.update(fs.readFileSync(path.join(this.helperSrcDir, f)));
            } catch {
                h.update(f);
            }
        }
        return h.digest('hex').slice(0, 12);
    }

    /** Make sure the renderer is available; the first call builds it (about 5-20 s). */
    async ensure(force = false): Promise<BuildResult> {
        const qmake = configuredQmakePath();
        if (this.building) {
            if (!force && qmake === this.configuredQmake) { return this.building; }
            await this.building.catch(() => undefined);
            return this.ensure(force);
        }
        if (!force && this.cached && qmake === this.configuredQmake) { return this.cached; }
        this.configuredQmake = qmake;
        this.cached = undefined;
        this.building = this.doEnsure(qmake, force).finally(() => { this.building = undefined; });
        return this.building;
    }

    private async doEnsure(qmake: string | undefined, force: boolean): Promise<BuildResult> {
        const qt = await detectQt(qmake);
        this.log.appendLine(`[toolchain] qmake=${qt.qmake} Qt=${qt.version} make=${qt.makeTool}`);
        if (qmake && qt.qmake !== qmake) {
            // Auto-discovery silently ran another kit ever since: keep the fallback, say so.
            this.log.appendLine(`[toolchain] configured qtDesigner.qmakePath "${qmake}" is not in use`
                + (qt.overrideIssue ? ` (${qt.overrideIssue})` : '')
                + `, using ${qt.qmake} (Qt ${qt.version}) instead`);
        }
        if (qt.skipped.length) {
            this.log.appendLine(`[toolchain] skipped (Qt < ${MIN_QT_MAJOR}): ${qt.skipped.join(', ')}`);
        }
        this.log.appendLine(`[toolchain] headers=${qt.headers}`);
        this.log.appendLine(`[toolchain] uitools include=${qt.uitoolsInclude ?? '(not found)'} lib=${qt.uitoolsLib ?? '(not found)'}`);

        if (!qt.uitoolsInclude || !qt.uitoolsLib) {
            const packages = qt.major >= 6
                ? ['    Linux (Debian/Ubuntu): sudo apt install qt6-tools-dev',
                    '    Linux (Fedora):        sudo dnf install qt6-qttools-devel']
                : ['    Linux (Debian/Ubuntu): sudo apt install qttools5-dev',
                    '    Linux (Fedora):        sudo dnf install qt5-qttools-devel'];
            throw new Error(
                vscode.l10n.t('QtUiTools (the module that provides QUiLoader) is missing, .ui files cannot be rendered.')
                + '\n  ' + vscode.l10n.t('Current Qt {0}, headers: {1}', qt.version, qt.headers)
                + '\n  ' + vscode.l10n.t('How to fix:')
                + '\n' + packages.join('\n')
                + '\n    ' + vscode.l10n.t('Windows/macOS: add the Qt Tools component in the Qt Maintenance Tool'));
        }

        const exe = process.platform === 'win32' ? 'qtui-render.exe' : 'qtui-render';
        const kit = crypto.createHash('sha1').update([qt.qmake, qt.headers, qt.uitoolsLib].join('\n')).digest('hex').slice(0, 8);
        const buildDir = path.join(this.storageDir, 'helper', [qt.version, kit, this.sourceHash()].join('-'));

        const existing = force ? undefined : resolveHelper(buildDir, exe);
        if (existing) {
            this.cached = { helper: existing, qt, built: false };
            this.log.appendLine(`[toolchain] reusing the existing renderer: ${existing}`);
            return this.cached;
        }

        fs.mkdirSync(buildDir, { recursive: true });
        const pro = path.join(this.helperSrcDir, 'qtui-render.pro');
        const args = [pro];
        if (qt.uitoolsInclude) { args.push(`QTUI_UITOOLS_INCLUDE=${qt.uitoolsInclude}`); }
        if (qt.uitoolsLib) { args.push(`QTUI_UITOOLS_LIB=${qt.uitoolsLib}`); }

        this.log.appendLine(`[toolchain] qmake ${args.join(' ')}  (cwd=${buildDir})`);
        const qmakeRes = await exec(qt.qmake, args, buildDir);
        this.log.append(qmakeRes.stdout + qmakeRes.stderr);
        if (qmakeRes.code !== 0) {
            throw new Error(vscode.l10n.t('qmake failed (exit {0}):', qmakeRes.code)
                + '\n' + (qmakeRes.stderr || qmakeRes.stdout).slice(-2000));
        }

        const jobs = String(Math.max(1, Math.min(8, os.cpus().length)));
        const makeArgs = qt.makeTool === 'nmake' ? (force ? ['/A'] : [])
            : [...(force ? ['-B'] : []), '-j', jobs];
        this.log.appendLine(`[toolchain] ${qt.makeTool} ${makeArgs.join(' ')}`);
        const makeRes = await exec(qt.makeTool, makeArgs, buildDir);
        this.log.append(makeRes.stdout + makeRes.stderr);
        const built = resolveHelper(buildDir, exe);
        if (makeRes.code !== 0 || !built) {
            throw new Error(vscode.l10n.t('{0} failed (exit {1}):', qt.makeTool, makeRes.code)
                + '\n' + (makeRes.stderr || makeRes.stdout).slice(-3000));
        }

        this.log.appendLine(`[toolchain] build finished: ${built}`);
        this.cached = { helper: built, qt, built: true };
        return this.cached;
    }

    /** Compile a .qrc, sharing concurrent builds and invalidating edited assets. */
    async buildRcc(qrcPath: string, qt: QtInfo, refresh = false): Promise<string | undefined> {
        const stat = await fs.promises.stat(qrcPath).catch(() => undefined);
        if (!stat) { return undefined; }
        // qtDesigner.extraRcc also accepts an already compiled .rcc. Register it as it is: running
        // rcc on a binary bundle fails with "RCC Parse Error", which silently left the form
        // without any of its :/ resources (stylesheet images such as QCheckBox::indicator
        // then fall back to the style's default drawing).
        if (/\.rcc$/i.test(qrcPath)) { return qrcPath; }
        const manifest = [stat.mtimeMs, stat.ctimeMs, stat.size].join(':');
        const previous = this.resources.get(qrcPath);
        const now = Date.now();
        let entry = previous;
        if (!previous || manifest !== previous.manifest || refresh || now - previous.checked >= 2000) {
            const files = previous?.manifest === manifest ? previous.files : fs.promises.readFile(qrcPath, 'utf8').then((source) =>
                (parseXml(source)?.children ?? []).filter((node) => node.tag === 'qresource')
                    .flatMap((node) => node.children.filter((child) => child.tag === 'file')
                        .map((child) => path.resolve(path.dirname(qrcPath), child.text.trim()))));
            const signature = files.then(async (paths) => {
                const hash = crypto.createHash('sha1').update(manifest);
                // Keep libuv's stat queue bounded for projects with many images.
                for (let i = 0; i < paths.length; i += 64) {
                    const stamps = await Promise.all(paths.slice(i, i + 64).map(async (file) => {
                        const item = await fs.promises.stat(file).catch(() => undefined);
                        return [file, item?.mtimeMs, item?.ctimeMs, item?.size];
                    }));
                    hash.update(JSON.stringify(stamps));
                }
                return hash.digest('hex');
            });
            entry = { manifest, checked: now, files, signature };
            this.resources.set(qrcPath, entry);
        }
        const current = entry!;
        const inputs = await current.signature.catch((error) => {
            if (this.resources.get(qrcPath) === current) { this.resources.delete(qrcPath); }
            this.log.appendLine('[rcc] could not read ' + qrcPath + ': ' + String(error));
            return undefined;
        });
        if (inputs === undefined) { return undefined; }
        const key = crypto.createHash('sha1').update([qrcPath, inputs, qt.qmake, qt.version].join('\n')).digest('hex').slice(0, 16);
        const out = path.join(this.storageDir, 'rcc', key + '.rcc');
        if (exists(out)) { return out; }
        const existing = this.pendingRcc.get(out);
        if (existing) { return existing; }
        const building = this.compileRcc(qrcPath, qt, out).finally(() => this.pendingRcc.delete(out));
        this.pendingRcc.set(out, building);
        return building;
    }

    private async compileRcc(qrcPath: string, qt: QtInfo, out: string): Promise<string | undefined> {
        await fs.promises.mkdir(path.dirname(out), { recursive: true });
        const staging = out + '.' + crypto.randomUUID() + '.pending';
        const tool = qt.rcc ?? which(`rcc-qt${qt.major}`) ?? which('rcc') ?? 'rcc';
        try {
            const res = await exec(tool, ['-binary', qrcPath, '-o', staging]);
            if (res.code !== 0 || !exists(staging)) {
                this.log.appendLine('[rcc] failed ' + qrcPath + ': ' + (res.stderr || res.stdout));
                return undefined;
            }
            try {
                await fs.promises.rename(staging, out);
            } catch (error) {
                if (!exists(out)) { throw error; }
            }
            this.log.appendLine('[rcc] ' + qrcPath + ' -> ' + out);
            return out;
        } finally {
            await fs.promises.unlink(staging).catch(() => undefined);
        }
    }
}
