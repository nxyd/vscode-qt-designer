/**
 * Render service: hand the .ui text to the C++ renderer and get back a PNG + widget tree.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import * as cp from 'child_process';

import { QtInfo, Toolchain, exec, ExecResult } from './toolchain';
import { qrcEntries, UiIndex } from './uiXml';

export interface HelperProp {
    /** Qt type name, for example QString / int / bool / QSize */
    t: string;
    /** The value as a string */
    v: string;
    /** Fields of a compound property that cannot be rebuilt from the summary. */
    parts?: Record<string, string | number | boolean>;
    /** Index inside the QMetaObject (derived class first, base classes after) */
    i?: number;
    /** Name of the class that declares the property */
    c?: string;
    /** Possible values of an enum */
    enum?: string[];
    /** Flag value (Qt::Alignment and friends, `|`-combined); written back as <set> */
    flag?: boolean;
    /** QMetaEnum masks keyed by the same scoped tokens as enum; serialized once per schema. */
    enumValues?: Record<string, number>;
    flagBits?: number;
    palette?: Record<string, Record<string, number>>;
    superPalette?: Record<string, Record<string, number>>;
    /** False when Qt declares the property READ-only (no setter): the .ui cannot store it */
    w?: boolean;
    designerVisible?: boolean;
    designerEnabled?: boolean;
    designerAttribute?: boolean;
    resolvedFields?: string[];
}

export interface TextAnchor {
    x: number;
    y: number;
    w: number;
    h: number;
    fontFamily: string;
    fontPx: number;
    lineHeight: number;
    ascent: number;
    bold: boolean;
    italic: boolean;
    align: 'left' | 'center' | 'right';
    rtl: boolean;
    multiline?: boolean;
    rotation?: number;
}

export interface TabRect {
    i: number;
    text: string;
    x: number;
    y: number;
    w: number;
    h: number;
    textAnchor?: TextAnchor;
}

/** Page count of a stacked container (QStackedWidget / QToolBox) */
export interface PageInfo {
    count: number;
    index: number;
    previousArrow?: { w: number; h: number; png: string };
    nextArrow?: { w: number; h: number; png: string };
}

export type WidgetRect = { x: number; y: number; w: number; h: number };

type HoverFrame = WidgetRect & { png: string };
type RenderedFont = { family: string; pointSize: number; pixelSize: number; bold: boolean };

interface LayoutTracks {
    rows: Array<[number, number]>;
    columns: Array<[number, number]>;
}

export interface HelperWidget {
    designerRoot?: boolean;
    name: string;
    class: string;
    declaredClass?: string;
    geometry: WidgetRect;
    layoutRect?: WidgetRect;
    layoutContentsRect?: WidgetRect;
    spacerRects?: Record<string, WidgetRect[]>;
    layoutValues?: { spacing?: number; [name: string]: number | string | undefined };
    layoutItemRects?: WidgetRect[];
    layoutTracks?: LayoutTracks;
    spacer?: 'horizontal' | 'vertical';
    sizeHint: { w: number; h: number };
    properties: Record<string, HelperProp>;
    textAnchor?: TextAnchor;
    renderedFonts?: { title: RenderedFont; description?: RenderedFont };
    hoverFrames?: HoverFrame[];
    children?: HelperWidget[];
    /** Rect of every QTabWidget tab (root coordinates), used for click-to-switch */
    tabs?: TabRect[];
    /** Paged widget without a tab bar (QStackedWidget / QToolBox) */
    pages?: PageInfo;
    activeSubWindow?: string;
    /** Whether the widget is really visible in this frame (false on hidden pages) */
    visible?: boolean;
    /** Page index inside the container (QStackedWidget / QToolBox), 0-based */
    page?: number;
}

export interface PropertyCatalogs {
    fonts: string[];
    locales?: import('./cursorLocale').LocaleCatalog;
}

/**
 * One problem of the global style sheet setting. The native helper reports a code, the
 * extension turns it into a localized message; `detail` carries the path or the text Qt
 * printed for the sheet. Codes are stable strings, see styleSheetWarningText() in panel.ts.
 */
export interface StyleSheetIssue {
    code: string;
    detail?: string;
}

export interface RenderOutput {
    /** Cached once per native kit; never part of the canvas payload. */
    catalogs?: PropertyCatalogs;
    paletteRecords?: import('./paletteEditor').PaletteBrush[];
    ok: boolean;
    error?: string;
    size: { w: number; h: number };
    pixelSize?: { w: number; h: number };
    /** base64 PNG */
    png: string;
    /** Widget name to its own drag image. */
    dragImages?: Record<string, string>;
    dragImageSizes?: Record<string, { w: number; h: number }>;
    style: string;
    availableStyles?: string[];
    missingImageResources?: string[];
    /** Font that is actually in effect ("family,size") */
    font?: string;
    /** Whether a global style sheet was applied */
    styleSheet?: boolean;
    /**
     * Problems of the global style sheet setting (missing file, pasted C++ wrapper, broken
     * structure, a message Qt itself printed). The preview still renders: they are shown in
     * the warning strip, never as a render error.
     */
    styleSheetIssues?: StyleSheetIssue[];
    root: HelperWidget;
    customWidgets: Record<string, string>;
    elapsedMs: number;
}

type PaletteTable = NonNullable<HelperProp['palette']>;
function expandPropertySchemas(root: HelperWidget, schemas: Record<string, (Partial<HelperProp> | null)[]>, tables: PaletteTable[] = []): void {
    const pending = [root];
    while (pending.length) {
        const widget = pending.pop()!;
        const schema = schemas[widget.class];
        if (schema) {
            for (const value of Object.values(widget.properties)) {
                if (!value.t && value.i !== undefined) { Object.assign(value, schema[value.i]); }
                const wire = value as HelperProp & {paletteId?: number; superPaletteId?: number};
                if (wire.paletteId !== undefined) { value.palette = tables[wire.paletteId]; delete wire.paletteId; }
                if (wire.superPaletteId !== undefined) { value.superPalette = tables[wire.superPaletteId]; delete wire.superPaletteId; }
            }
        }
        if (widget.children) { pending.push(...widget.children); }
    }
}

/** Flattened widget, used by the webview for hotspots and the tree */
export interface FlatWidget {
    name: string;
    cls: string;
    declaredClass?: string;
    depth: number;
    x: number;
    y: number;
    w: number;
    h: number;
    nameIndex: number;
    line?: number;
    path: number[];
    childCount: number;
    hoverFrames?: HoverFrame[];
    /** QTabWidget tab rects (root coordinates) */
    tabs?: TabRect[];
    pages?: PageInfo;
    /** Inside a layout: the layout owns the position, so no drag and no nudge */
    inLayout?: boolean;
    alignable?: boolean;
    /** New or existing widgets may be dropped into this widget. */
    acceptsDrop?: boolean;
    /** Children dropped here are positioned by a Qt layout. */
    laysOutChildren?: boolean;
    layoutClass?: string;
    layoutItemIndex?: number;
    layoutTrailingIndex?: number;
    gridDimensions?: { rows: number; columns: number };
    layoutItems?: Array<{
        rect?: WidgetRect;
        row: number;
        column: number;
        rows: number;
        columns: number;
    }>;
    layoutReverse?: boolean;
    layoutTracks?: LayoutTracks;
    layoutSpacing?: number;
    layoutRect?: WidgetRect;
    layoutContentsRect?: WidgetRect;
    emptyLayout?: boolean;
    spacer?: 'horizontal' | 'vertical';
    /** A design-time spacer that has not been added to a layout yet. */
    draftSpacer?: boolean;
    /** This layout item can be removed from its layout and put in another container. */
    canReparent?: boolean;
    /** Canvas interaction on the bare page targets its owning tab, stack or toolbox. */
    pageOwner?: number[];
    /** Internal child created by Qt (qt_tabwidget_stackedwidget and friends), hidden in the tree */
    internal?: boolean;
    /** Really visible in this frame: false on hidden pages, so no click hotspot */
    visible?: boolean;
    /** Page index inside the container (not the child index - see the helper) */
    page?: number;
}

export function flatten(root: HelperWidget, lines: Map<string, number[]>): FlatWidget[] {
    const out: FlatWidget[] = [];
    const used = new Map<string, number>();

    const walk = (w: HelperWidget, depth: number, pathArr: number[]): void => {
        let line: number | undefined;
        let nameIndex = 0;
        const candidates = w.name ? lines.get(w.name) : undefined;
        if (candidates && candidates.length > 0) {
            nameIndex = used.get(w.name) ?? 0;
            line = candidates[Math.min(nameIndex, candidates.length - 1)];
            used.set(w.name, nameIndex + 1);
        }
        out.push({
            name: w.name,
            cls: w.class,
            declaredClass: w.declaredClass,
            depth,
            x: w.geometry.x,
            y: w.geometry.y,
            w: w.geometry.w,
            h: w.geometry.h,
            line,
            nameIndex,
            path: pathArr,
            childCount: (w.children ?? []).length,
            hoverFrames: w.hoverFrames,
            layoutRect: w.layoutRect,
            layoutContentsRect: w.layoutContentsRect,
            layoutSpacing: w.layoutValues?.spacing,
            spacer: w.spacer,
            tabs: w.tabs,
            pages: w.pages,
            visible: w.visible !== false,
            page: w.page,
        });
        (w.children ?? []).forEach((c, i) => walk(c, depth + 1, [...pathArr, i]));
    };
    walk(root, 0, []);
    return out;
}

export function findWidget(root: HelperWidget, pathArr: number[]): HelperWidget | undefined {
    let cur: HelperWidget | undefined = root;
    for (const idx of pathArr) {
        const kids: HelperWidget[] = cur.children ?? [];
        cur = kids[idx];
        if (!cur) { return undefined; }
    }
    return cur;
}

/**
 * Global concurrency gate: every render spawns a Qt process (tens to hundreds of ms of CPU).
 * With several .ui tabs open, an unlimited gate easily starts a dozen processes at once.
 */
const MAX_CONCURRENT_RENDERS = 2;
let runningRenders = 0;
const renderWaiters: (() => void)[] = [];

async function acquireRenderSlot(): Promise<void> {
    if (runningRenders < MAX_CONCURRENT_RENDERS) {
        runningRenders++;
        return;
    }
    await new Promise<void>((resolve) => renderWaiters.push(resolve));
}

function releaseRenderSlot(): void {
    const next = renderWaiters.shift();
    if (next) { next(); } else { runningRenders--; }
}

type RenderLook = { style?: string; font?: string; qss?: string; paletteFrom?: string };

/**
 * Qt's DLLs live in QT_INSTALL_BINS; the Windows loader only searches the executable's own
 * directory and PATH, so a helper built against a local Qt dies with 0xC0000135 without this.
 */
function withQtRuntime(bins: string | undefined): NodeJS.ProcessEnv {
    // Linux resolves the Qt libraries through the normal system search path, so its preview
    // environment stays exactly as it was; Windows and macOS need the kit's bin directory.
    if (!bins || process.platform === 'linux') { return process.env; }
    const key = process.platform === 'win32' ? 'PATH' : 'DYLD_LIBRARY_PATH';
    const current = process.env[key] ?? '';
    const parts = current.split(path.delimiter).filter(Boolean);
    if (parts.some((p) => path.resolve(p) === path.resolve(bins))) { return process.env; }
    return { ...process.env, [key]: [bins, current].filter(Boolean).join(path.delimiter) };
}

interface ResidentRenderer {
    process: cp.ChildProcess;
    buffer: string;
    queue: Promise<unknown>;
    finish?: (line?: string) => void;
    pending: number;
    closed: boolean;
}

export class Renderer {
    private readonly workers = new Map<string, ResidentRenderer>();
    private readonly pendingUiWrites = new Map<string, Promise<void>>();
    private readonly styleResources = new Map<string, { signature: string; files: Promise<string[]> }>();
    private disposed = false;
    constructor(
        private readonly toolchain: Toolchain,
        private readonly storageDir: string,
        private readonly log: vscode.OutputChannel,
    ) { }

    private catalogCache?: { helper: string; result: Promise<PropertyCatalogs> };

    private catalogsFor(helper: string, bins: string): Promise<PropertyCatalogs> {
        if (this.catalogCache?.helper === helper) { return this.catalogCache.result; }
        const result = exec(helper, ['--property-catalogs'], undefined, 20000, withQtRuntime(bins)).then((res) => {
            if (res.code !== 0) { throw new Error(res.stderr || `exit ${res.code}`); }
            const catalog = JSON.parse(res.stdout) as PropertyCatalogs;
            if (!Array.isArray(catalog.fonts)) { throw new Error('Missing native font catalog'); }
            return catalog;
        }).catch((error) => {
            this.log.appendLine(`[properties] Could not read Qt property choices: ${String(error)}`);
            return { fonts: [] };
        });
        this.catalogCache = { helper, result };
        return result;
    }

    private lastPrune = 0;
    private readonly activeUiFiles = new Map<string, number>();

    /**
     * Keep only the most recent temp files.
     * Every render writes a new file named after the content hash, so without pruning they
     * pile up forever (the indentation bug once left 281 files / 3.2 GB, one of them 452 MB).
     *
     * Only `.ui` files are candidates: a `style-<hash>.qss` is the inline style sheet of the
     * current setting (inlineStyleSheet) and the render in flight may be loading it right now,
     * so deleting one would blank the preview of the next frame. They are tiny text files, one
     * per distinct sheet text.
     */
    private pruneTmp(dir: string): void {
        let files: string[];
        try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.ui')); } catch { return; }
        if (files.length <= 40) { return; }
        const now = Date.now();
        if (files.length < 200 && now - this.lastPrune < 30000) { return; }
        this.lastPrune = now;
        try {
            const stats = files.map((f) => {
                const full = path.join(dir, f);
                try { return { full, t: fs.statSync(full).mtimeMs }; } catch { return { full, t: 0 }; }
            }).sort((a, b) => b.t - a.t);
            let removed = 0;
            for (const s of stats.slice(40)) {
                if (this.activeUiFiles.has(s.full)) { continue; }
                try { fs.unlinkSync(s.full); removed++; } catch { /* ignore */ }
            }
            if (removed > 0) { this.log.appendLine(`[render] pruned ${removed} temp files`); }
        } catch { /* ignore */ }
    }

    /**
     * The global style sheet setting may hold the sheet text itself instead of a path; the
     * helper only ever opens a file, so the text is written out and named after its content hash.
     * Editing the setting therefore produces a new path, and a resident renderer keyed on the old
     * one is replaced exactly as it would be when a real .qss file is saved.
     * The text is never rewritten: the helper checks it (styleSheetDiagnostics in
     * qtui-render.cpp) and reports problems, so the preview renders exactly what the setting says.
     */
    inlineStyleSheet(css: string): string | undefined {
        const dir = path.join(this.storageDir, 'tmp');
        const hash = crypto.createHash('sha1').update(css).digest('hex').slice(0, 16);
        const file = path.join(dir, `style-${hash}.qss`);
        try {
            if (!fs.existsSync(file)) {
                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(file, css, 'utf8');
                this.log.appendLine(`[look] inline style sheet written to ${file}`);
            }
            this.pruneTmp(dir);
            return file;
        } catch (err) {
            this.log.appendLine(`[look] could not write the inline style sheet: ${err}`);
            return undefined;
        }
    }

    private ensureServer(helper: string, look?: RenderLook, bins?: string): ResidentRenderer | undefined {
        if (this.disposed) { return undefined; }
        // A resident process loads its stylesheet only at startup.
        let stylesheet: number[] | undefined;
        if (look?.qss) {
            try {
                const stat = fs.statSync(look.qss);
                stylesheet = [stat.mtimeMs, stat.size];
            } catch { /* The helper can still preview the form without the stylesheet. */ }
        }
        const key = JSON.stringify([helper, look?.style, look?.font, look?.qss, look?.paletteFrom, stylesheet]);
        const current = this.workers.get(key);
        if (current && !current.closed) {
            this.workers.delete(key);
            this.workers.set(key, current);
            return current;
        }
        if (this.workers.size >= MAX_CONCURRENT_RENDERS) {
            const oldestIdle = [...this.workers.values()].find((worker) => worker.pending === 0);
            if (!oldestIdle) { return undefined; }
            this.stopServer(oldestIdle);
        }
        const args = ['--server'];
        if (look?.style) { args.push('--style', look.style); }
        if (look?.font) { args.push('--font', look.font); }
        if (look?.qss) { args.push('--qss', look.qss); }
        if (look?.paletteFrom) { args.push('--palette-from', look.paletteFrom); }
        try {
            const proc = cp.spawn(helper, args,
                { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: withQtRuntime(bins) });
            const worker: ResidentRenderer = { process: proc, buffer: '', queue: Promise.resolve(), pending: 0, closed: false };
            this.workers.set(key, worker);
            proc.stdout?.setEncoding('utf8');
            proc.stdout?.on('data', (chunk: string) => {
                if (worker.closed) { return; }
                worker.buffer += chunk;
                const newline = worker.buffer.indexOf('\n');
                if (newline < 0) { return; }
                const line = worker.buffer.slice(0, newline);
                worker.buffer = worker.buffer.slice(newline + 1);
                worker.finish?.(line);
            });
            proc.stderr?.resume();
            const stop = () => this.stopServer(worker);
            proc.on('error', stop);
            proc.on('close', stop);
            proc.stdin?.on('error', stop);
            this.log.appendLine('[render] resident renderer started, pid=' + proc.pid);
            return worker;
        } catch (error) {
            this.log.appendLine('[render] failed to start the resident renderer: ' + String(error));
            return undefined;
        }
    }

    private stopServer(worker: ResidentRenderer): void {
        if (worker.closed) { return; }
        worker.closed = true;
        for (const [key, entry] of this.workers) {
            if (entry === worker) { this.workers.delete(key); break; }
        }
        worker.finish?.();
        try { worker.process.kill(); } catch { /* The process has already exited. */ }
    }

    /** Stop every resident renderer. */
    reset(): void {
        for (const worker of this.workers.values()) { this.stopServer(worker); }
    }

    dispose(): void {
        this.disposed = true;
        this.reset();
    }

    /** The qmake of the last successful toolchain check (already probed; runs no command). */
    get qmakeInfo(): QtInfo | undefined { return this.toolchain.detectedQt; }

    /** Keep requests in order within a process, while different looks can render independently. */
    private serverRequest(helper: string, look: RenderLook | undefined, req: Record<string, unknown>,
        bins?: string): Promise<string | undefined> {
        const worker = this.ensureServer(helper, look, bins);
        if (!worker) { return Promise.resolve(undefined); }
        worker.pending++;
        const next = worker.queue.then(() => new Promise<string | undefined>((resolve) => {
            const input = worker.process.stdin;
            if (worker.closed || !input || input.destroyed) { resolve(undefined); return; }
            worker.finish = (line) => {
                clearTimeout(timer);
                worker.finish = undefined;
                resolve(line);
            };
            const timer = setTimeout(() => {
                this.log.appendLine('[render] resident renderer timed out, restarting');
                this.stopServer(worker);
            }, 60000);
            try {
                input.write(JSON.stringify(req) + '\n');
            } catch {
                this.stopServer(worker);
            }
        })).finally(() => { worker.pending--; });
        worker.queue = next.catch(() => undefined);
        return next;
    }

    /**
     * Write the current editor buffer to a temp file: using a temp file instead of the real
     * path means unsaved changes render too. Async, because a synchronous write of tens of MB
     * would block the extension host (and with it the whole window).
     */
    private async writeTemp(file: string, text: string): Promise<void> {
        const dir = path.dirname(file);
        const pending = this.pendingUiWrites.get(file);
        if (pending) { return pending; }
        if (fs.existsSync(file)) {
            this.pruneTmp(dir);
            return;
        }
        const write = fs.promises.mkdir(dir, { recursive: true }).then(async () => {
            const staging = path.join(dir, `${crypto.randomUUID()}.pending`);
            try {
                await fs.promises.writeFile(staging, text, 'utf8');
                try {
                    await fs.promises.rename(staging, file);
                } catch (error) {
                    // Another extension host may already have installed the same content.
                    if (!fs.existsSync(file)) { throw error; }
                }
            } finally {
                await fs.promises.unlink(staging).catch(() => undefined);
            }
            this.pruneTmp(dir);
        });
        this.pendingUiWrites.set(file, write);
        try { await write; }
        finally { this.pendingUiWrites.delete(file); }
    }

    /**
     * Collect the .qrc files the .ui references (relative to it) plus the extra ones from the
     * settings. `scope` is the folder the setting is read from and the folder a relative entry
     * belongs to - the same scope imagePicker and the settings.json diagnostics use, so all three
     * agree about which file a relative entry names.
     */
    private collectQrc(uiDir: string, includes: string[], scope?: vscode.Uri): string[] {
        const out: string[] = [];
        for (const inc of includes) {
            const p = path.resolve(uiDir, inc);
            if (fs.existsSync(p) && p.endsWith('.qrc')) { out.push(p); }
        }
        // Read as unknown: a mixed array (numbers, nulls, blanks) must not throw, and every
        // usable entry is trimmed first - the static check of the same setting does the same.
        const configured = vscode.workspace.getConfiguration('qtDesigner', scope).get<unknown>('extraRcc');
        const extra: string[] = [];
        for (const item of Array.isArray(configured) ? configured : [configured]) {
            if (typeof item !== 'string') { continue; }
            const text = item.trim();
            if (text && !extra.includes(text)) { extra.push(text); }
        }
        const isFile = (p: string): boolean => {
            try { return fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; }
        };
        // The folder a relative entry belongs to. A document outside every folder (or a host that
        // cannot answer getWorkspaceFolder) falls back to the only folder of the window; with
        // several folders nothing is guessed, exactly like the settings.json diagnostics resolve a
        // relative path (baseDirectory in styleSheetSettings.ts).
        const folders = vscode.workspace.workspaceFolders ?? [];
        const base = scope ?? (folders.length === 1 ? folders[0].uri : undefined);
        for (const e of extra) {
            // An absolute entry stands on its own: it belongs to no folder, is used as it is and
            // only has to be a real file. (It used to be resolved inside the folder loop, so an
            // absolute .qrc outside every folder never reached the helper.)
            if (path.isAbsolute(e)) {
                if (isFile(e)) { out.push(e); }
                continue;
            }
            // A relative entry belongs to the folder the setting was read from. Resolving it
            // against every folder of the window picked up the file of another project in a
            // multi root window.
            if (!base) { continue; }
            const p = path.resolve(base.fsPath, e);
            if (isFile(p)) { out.push(p); }
        }
        return [...new Set(out)];
    }

    /** Application-wide QSS can use resources that a form does not import itself. */
    private async collectStyleQrc(uiDir: string, qss: string, refresh: boolean): Promise<string[]> {
        const folder = (vscode.workspace.workspaceFolders ?? []).filter(({ uri }) => {
            const relativeTo = path.relative(uri.fsPath, uiDir);
            return !path.isAbsolute(relativeTo) && relativeTo !== '..' && !relativeTo.startsWith('..' + path.sep);
        }).sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0];
        if (!folder || !vscode.workspace.getConfiguration('qtDesigner', folder.uri)
            .get<boolean>('autoDiscoverStyleResources', false)) { return []; }
        const stat = await fs.promises.stat(qss).catch(() => undefined);
        if (!stat?.isFile()) { return []; }
        const key = JSON.stringify([folder.uri.fsPath, qss]);
        const signature = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
        const cached = this.styleResources.get(key);
        if (!refresh && cached?.signature === signature) { return cached.files; }
        const files = this.findStyleQrc(folder, qss).catch((error) => {
            if (this.styleResources.get(key)?.files === files) { this.styleResources.delete(key); }
            this.log.appendLine(`[rcc] Could not discover style sheet resources: ${String(error)}`);
            return [];
        });
        this.styleResources.set(key, { signature, files });
        if (this.styleResources.size > 24) { this.styleResources.delete(this.styleResources.keys().next().value!); }
        return files;
    }

    private async findStyleQrc(folder: vscode.WorkspaceFolder, qss: string): Promise<string[]> {
        const css = (await fs.promises.readFile(qss, 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');
        const references = new Set<string>();
        for (const match of css.matchAll(/\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^\s)]+))\s*\)/gi)) {
            const url = match[1] ?? match[2] ?? match[3];
            if (url.startsWith(':')) { references.add(path.posix.normalize('/' + url.slice(1))); }
        }
        if (!references.size) { return []; }

        const manifests = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*.qrc'));
        const matches: string[] = [];
        // Limit concurrent opens and compile only manifests that supply a referenced asset.
        for (let i = 0; i < manifests.length; i += 32) {
            const entries = await Promise.all(manifests.slice(i, i + 32).map(async ({ fsPath }) => {
                const source = await fs.promises.readFile(fsPath, 'utf8').catch(() => '');
                const containsReference = qrcEntries(source).some(({ resource }) => {
                    const alias = resource.slice(1);
                    const extension = path.posix.extname(alias);
                    return references.has(alias) || (extension && references.has(alias.slice(0, -extension.length)));
                });
                return containsReference ? fsPath : undefined;
            }));
            for (const file of entries) { if (file) { matches.push(file); } }
        }
        return matches.sort();
    }

    async render(
        text: string,
        uiDir: string,
        index: UiIndex,
        overrides?: Record<string, Record<string, unknown>>,
        look?: RenderLook,
        opts?: { tree?: boolean; dragWidgets?: string[]; spriteOnly?: boolean; refreshResources?: boolean },
    ): Promise<RenderOutput> {
        const started = Date.now();
        const build = await this.toolchain.ensure();

        // The folder that owns the .ui is the scope of the resource settings, like everywhere else.
        // Optional call: a minimal host stub may not offer getWorkspaceFolder at all.
        const folder = vscode.workspace.getWorkspaceFolder?.(vscode.Uri.file(uiDir));
        const linkedQrcs = this.collectQrc(uiDir, index.qrcIncludes, folder?.uri);
        const styleQrcs = look?.qss ? await this.collectStyleQrc(uiDir, look.qss, !!opts?.refreshResources) : [];
        const qrcs = new Set([...linkedQrcs, ...styleQrcs]);
        const rccs: string[] = [];
        for (const qrc of qrcs) {
            const rcc = await this.toolchain.buildRcc(qrc, build.qt, opts?.refreshResources);
            if (rcc) { rccs.push(rcc); }
        }

        const hash = crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
        const tmp = path.join(this.storageDir, 'tmp', `${hash}.ui`);
        const args = ['--ui', tmp, '--ui-dir', uiDir];
        // Make the preview look like the real app: QStyle / font / global style sheet
        if (look?.style) { args.push('--style', look.style); }
        if (look?.font) { args.push('--font', look.font); }
        if (look?.qss) { args.push('--qss', look.qss); }
        if (look?.paletteFrom) { args.push('--palette-from', look.paletteFrom); }
        for (const r of rccs) { args.push('--rcc', r); }
        for (const name of opts?.dragWidgets ?? []) { args.push('--drag-widget', name); }
        if (opts?.spriteOnly) { args.push('--sprite-only'); }
        if (opts?.tree !== false) { args.push('--compact-properties'); }
        await acquireRenderSlot();
        let res: ExecResult;
        this.activeUiFiles.set(tmp, (this.activeUiFiles.get(tmp) ?? 0) + 1);
        try {
            await this.writeTemp(tmp, text);
            // Prefer the resident process: saves the ~60 ms Qt startup on every render
            const line = await this.serverRequest(build.helper, look, {
                ui: tmp,
                uiDir,
                rcc: rccs,
                overrides,
                tree: opts?.tree !== false,
                dragWidgets: opts?.dragWidgets,
                spriteOnly: opts?.spriteOnly,
                compactProperties: opts?.tree !== false,
            }, build.qt.bins);
            if (line !== undefined) {
                res = { code: 0, stdout: line, stderr: '' };
            } else {
                if (opts?.tree === false) { args.push('--no-tree'); }
                if (this.disposed) { throw new Error(vscode.l10n.t('The renderer has been shut down')); }
                const ovPath = overrides && Object.keys(overrides).length > 0
                    ? path.join(path.dirname(tmp), `${crypto.randomUUID()}.ov.json`) : undefined;
                try {
                    if (ovPath) {
                        await fs.promises.writeFile(ovPath, JSON.stringify(overrides), 'utf8');
                        args.push('--overrides', ovPath);
                    }
                    res = await exec(build.helper, args, undefined, 120000, withQtRuntime(build.qt.bins));
                } finally {
                    if (ovPath) { await fs.promises.unlink(ovPath).catch(() => undefined); }
                }
            }
        } finally {
            const remaining = (this.activeUiFiles.get(tmp) ?? 1) - 1;
            if (remaining > 0) { this.activeUiFiles.set(tmp, remaining); }
            else { this.activeUiFiles.delete(tmp); }
            releaseRenderSlot();
        }
        if (!res.stdout) {
            return {
                ok: false,
                error: vscode.l10n.t('The renderer produced no output (exit {0})', res.code)
                    + '\n' + res.stderr.slice(-2000),
                size: { w: 0, h: 0 }, png: '', style: '', root: emptyWidget(), customWidgets: {},
                elapsedMs: Date.now() - started,
            };
        }
        try {
            const parsed = JSON.parse(res.stdout) as RenderOutput & {
                propertySchemas?: Record<string, (Partial<HelperProp> | null)[]>;
                paletteTables?: PaletteTable[];
            };
            if (!parsed.ok) {
                return {
                    ok: false,
                    error: parsed.error ?? vscode.l10n.t('Unknown error'),
                    size: { w: 0, h: 0 }, png: '', style: '', root: emptyWidget(), customWidgets: {},
                    elapsedMs: Date.now() - started,
                };
            }
            if (parsed.propertySchemas) {
                expandPropertySchemas(parsed.root, parsed.propertySchemas, parsed.paletteTables);
                delete parsed.propertySchemas;
                delete parsed.paletteTables;
            }
            if (opts?.tree !== false && !opts?.spriteOnly) {
                parsed.catalogs = await this.catalogsFor(build.helper, build.qt.bins);
            }
            parsed.elapsedMs = Date.now() - started;
            return parsed;
        } catch (e) {
            this.log.appendLine(`[render] failed to parse the JSON: ${String(e)}\n${res.stdout.slice(0, 500)}`);
            return {
                ok: false,
                error: vscode.l10n.t('The renderer output could not be parsed: {0}', String(e)),
                size: { w: 0, h: 0 }, png: '', style: '', root: emptyWidget(), customWidgets: {},
                elapsedMs: Date.now() - started,
            };
        }
    }
}

function emptyWidget(): HelperWidget {
    return {
        name: '', class: '', geometry: { x: 0, y: 0, w: 0, h: 0 },
        sizeHint: { w: 0, h: 0 }, properties: {},
    };
}

/**
 * True when a QSS setting value is nothing but complete C-style comments — a disabled
 * entry such as a commented-out path to a dark theme. It carries no style sheet, so it
 * must not be treated as a path (which would warn about, or try to load, a file named
 * after the comment).
 */
export function commentOnlyStyleSheet(value: unknown): boolean {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text.startsWith('/*') || !text.endsWith('*/')) { return false; }
    return !/\S/.test(text.replace(/\/\*[\s\S]*?\*\//g, ''));
}
