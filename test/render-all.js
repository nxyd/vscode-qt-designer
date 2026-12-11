#!/usr/bin/env node
/**
 * Full render regression:
 *   1. build the C++ renderer with the local Qt (same path as the extension on first use)
 *   2. render every .ui file of the project
 *   3. check: no crash, size matches the geometry declared in the .ui, widget tree not empty,
 *      every named widget maps to a line in the XML
 *
 * Usage: node test/render-all.js [project root]
 * Environment variables:
 *   QTUI_HELPER            skip the build and use an existing renderer
 *   QTUI_UITOOLS_INCLUDE   QtUiTools include directory
 *   QTUI_UITOOLS_LIB       QtUiTools library
 */
'use strict';

const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const uiXml = require('../out/uiXml.js');

const projectRoot = path.resolve(process.argv[2] || path.join(__dirname, 'fixtures'));
const extRoot = path.join(__dirname, '..');

/** Qt's DLLs live in QT_INSTALL_BINS; the Windows loader only searches the exe dir and PATH. */
let qtBins = '';
function qtEnv() {
    if (!qtBins) { return process.env; }
    const key = process.platform === 'win32' ? 'PATH'
        : process.platform === 'darwin' ? 'DYLD_LIBRARY_PATH' : 'LD_LIBRARY_PATH';
    const current = process.env[key] ?? '';
    return { ...process.env, [key]: [qtBins, current].filter(Boolean).join(path.delimiter) };
}

function run(cmd, args, cwd, env = qtEnv()) {
    const r = cp.spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** Mirror of src/toolchain.ts findUiTools: MinGW links libQt5UiTools.a, MSVC the .lib. */
function findUiTools(qmake) {
    const query = (key) => run(qmake, ['-query', key]).stdout.trim();
    const major = parseInt(query('QT_VERSION').split('.')[0], 10) || 5;
    const headers = query('QT_INSTALL_HEADERS');
    const libs = query('QT_INSTALL_LIBS');
    const include = path.join(headers, 'QtUiTools');
    const names = process.platform === 'win32'
        ? [`libQt${major}UiTools.a`, `Qt${major}UiTools.lib`]
        : [`libQt${major}UiTools.so`, `libQt${major}UiTools.dylib`, `libQt${major}UiTools.a`];
    const lib = names.map((n) => path.join(libs, n)).find((p) => fs.existsSync(p));
    return {
        include: fs.existsSync(path.join(include, 'quiloader.h')) ? include : undefined,
        lib,
    };
}

/** qmake's release/debug targets put the binary in a subdirectory (release/ on MinGW). */
function resolveHelper(buildDir, exe) {
    for (const p of [path.join(buildDir, exe), path.join(buildDir, 'release', exe),
        path.join(buildDir, 'debug', exe)]) {
        if (fs.existsSync(p)) { return p; }
    }
    return undefined;
}

/** Same layout rules as src/toolchain.ts: <version>/<kit>/bin and the flat Qt<version>/bin. */
function scanQtRoots(roots) {
    const out = [];
    const exe = process.platform === 'win32' ? 'qmake.exe' : 'qmake';
    for (const root of roots) {
        let vers = [];
        try { vers = fs.readdirSync(root); } catch { continue; }
        for (const ver of vers) {
            if (!/^(?:qt)?\d/i.test(ver)) { continue; }
            const base = path.join(root, ver);
            const flat = path.join(base, 'bin', exe);
            if (fs.existsSync(flat)) { out.push(flat); }
            let kits = [];
            try { kits = fs.readdirSync(base); } catch { continue; }
            for (const kit of kits) {
                const p = path.join(base, kit, 'bin', exe);
                if (fs.existsSync(p)) { out.push(p); }
            }
        }
    }
    return out;
}

function findQmake() {
    const roots = process.platform === 'win32'
        ? ['C:\\Qt', 'D:\\Qt', 'C:\\Program Files\\Qt']
        : [path.join(os.homedir(), 'Qt'), '/opt/Qt'];
    const candidates = [process.env.QTUI_QMAKE, 'qmake', 'qmake6', '/usr/bin/qmake',
        ...scanQtRoots(roots)];
    for (const c of candidates) {
        if (!c) { continue; }
        const r = run(c, ['-query', 'QT_VERSION']);
        if (r.code === 0) { return c; }
    }
    throw new Error('qmake was not found');
}

function buildHelper() {
    if (process.env.QTUI_HELPER && fs.existsSync(process.env.QTUI_HELPER)) {
        return process.env.QTUI_HELPER;
    }
    const qmake = findQmake();
    qtBins = run(qmake, ['-query', 'QT_INSTALL_BINS']).stdout.trim();
    const ver = run(qmake, ['-query', 'QT_VERSION']).stdout.trim();
    const fingerprint = crypto.createHash('sha1').update(qmake);
    for (const source of fs.readdirSync(path.join(extRoot, 'helper')).filter((name) => /\.(?:cpp|h|pro)$/.test(name)).sort()) {
        fingerprint.update(source);
        fingerprint.update(fs.readFileSync(path.join(extRoot, 'helper', source)));
    }
    const buildDir = path.join(os.tmpdir(), 'qtui-test-' + ver + '-' + fingerprint.digest('hex').slice(0, 12));
    const exe = process.platform === 'win32' ? 'qtui-render.exe' : 'qtui-render';
    const existing = resolveHelper(buildDir, exe);
    if (existing) {
        return existing;
    }
    fs.mkdirSync(buildDir, { recursive: true });
    const pro = path.join(extRoot, 'helper', 'qtui-render.pro');
    const uitools = findUiTools(qmake);
    const args = [pro];
    const uitoolsInclude = process.env.QTUI_UITOOLS_INCLUDE || uitools.include;
    const uitoolsLib = process.env.QTUI_UITOOLS_LIB || uitools.lib;
    if (uitoolsInclude) { args.push(`QTUI_UITOOLS_INCLUDE=${uitoolsInclude}`); }
    if (uitoolsLib) { args.push(`QTUI_UITOOLS_LIB=${uitoolsLib}`); }
    const q = run(qmake, args, buildDir);
    if (q.code !== 0) {
        throw new Error(`qmake failed:\n${q.stderr || q.stdout}`);
    }
    const mk = run(process.platform === 'win32' ? 'mingw32-make' : 'make', ['-j', '4'], buildDir);
    const built = resolveHelper(buildDir, exe);
    if (mk.code !== 0 || !built) {
        throw new Error(`make failed:\n${(mk.stderr || mk.stdout).slice(-3000)}`);
    }
    return built;
}

function collectUiFiles(dir) {
    const out = [];
    const walk = (d) => {
        for (const name of fs.readdirSync(d)) {
            if (name === 'node_modules' || name === 'build' || name === '.git') { continue; }
            const p = path.join(d, name);
            const st = fs.statSync(p);
            if (st.isDirectory()) { walk(p); } else if (name.endsWith('.ui')) { out.push(p); }
        }
    };
    walk(dir);
    return out.sort();
}

function countWidgets(node) {
    return 1 + (node.children || []).reduce((n, c) => n + countWidgets(c), 0);
}

function checkContainerOutlines(helper) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'qtui-container-outline-'));
    const file = path.join(folder, 'outlines.ui');
    const rect = (x, width, height) =>
        `<property name="geometry"><rect><x>${x}</x><y>0</y><width>${width}</width><height>${height}</height></rect></property>`;
    const classes = { frame: 'QFrame', container: 'QWidget', label: 'QLabel' };
    const names = Object.keys(classes);
    try {
        fs.writeFileSync(file, `<ui version="4.0"><class>Form</class><widget class="QWidget" name="Form">${rect(0, 200, 80)}
            ${names.map((name, i) => `<widget class="${classes[name]}" name="${name}">${rect(10 + 60 * i, 40, 30)}</widget>`).join('')}
            </widget></ui>`);
        const result = run(helper, ['--ui', file, '--style', 'Fusion', '--no-tree',
            ...names.flatMap((name) => ['--drag-widget', name])], undefined, {
            ...qtEnv(), QT_SCALE_FACTOR: '2',
        });
        if (result.code !== 0) { return result.stderr || 'could not render the outline fixture'; }
        const output = JSON.parse(result.stdout);
        const { frame, container, label } = output.dragImages ?? {};
        if (!frame || !container || !label || frame !== container || frame === label) {
            return 'the empty Frame and Widget must share an outline that an empty Label does not have';
        }
        const dimensions = (png) => {
            const bytes = Buffer.from(png, 'base64');
            return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
        };
        const [w, h] = dimensions(output.png);
        const [fw, fh] = dimensions(frame);
        const logical = output.dragImageSizes?.frame;
        if (output.size.w !== 200 || output.size.h !== 80 || w < 400 || h < 160
            || logical?.w !== 40 || logical.h !== 30 || fw < 80 || fh < 60) {
            return 'Qt must preserve device pixels while reporting logical form and drag sizes at 2×';
        }
        return undefined;
    } finally {
        fs.unlinkSync(file);
        fs.rmdirSync(folder);
    }
}

function checkImageResourceHints(helper) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'qtui-resource-hints-'));
    try {
        const ui = path.join(folder, 'hints.ui');
        const bundle = path.join(folder, 'images.rcc');
        // rcc --binary --format-version 1: a 1x1 PBM aliased to :/hint-test/ok.pbm.
        fs.writeFileSync(bundle, Buffer.from('cXJlcwAAAAEAAABLAAAAFAAAACEAAAAJUDEKMSAxCjEKAAkFdHKkAGgAaQBuAHQALQB0AGUAcwB0AAYHXlaNAG8AawAuAHAAYgBtAAAAAAACAAAAAQAAAAEAAAAAAAIAAAABAAAAAgAAABgAAAAAAAEAAAAA', 'base64'));
        fs.writeFileSync(ui, `<ui version="4.0"><class>Form</class><widget class="QLabel" name="Form">
            <property name="pixmap"><pixmap>:/hint-test/ok.pbm</pixmap></property>
            <property name="windowIcon"><iconset theme="unused-theme"><normaloff>local.png</normaloff>
                <disabledon>:/missing-icon</disabledon></iconset></property>
            <property name="spritePath"><string>:/missing-sprite</string></property>
            <property name="text"><string>:/literal-text</string></property></widget></ui>`);
        const input = [[bundle], []].map((rcc) => JSON.stringify({ ui, rcc })).join('\n') + '\n';
        const run = cp.spawnSync(helper, ['--server'], { env: qtEnv(), encoding: 'utf8', input });
        if (run.status !== 0) { throw new Error(run.stderr || 'resource test renderer failed'); }
        const outputs = run.stdout.trim().split('\n').map((line) => JSON.parse(line));
        const expected = [':/missing-icon', ':/missing-sprite'];
        require('node:assert/strict').deepEqual(outputs.map((o) => o.missingImageResources?.sort()),
            [expected, [':/hint-test/ok.pbm', ...expected]]);
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

function main() {
    console.log(`Project root: ${projectRoot}`);
    const helper = buildHelper();
    console.log(`Renderer: ${helper}`);

    const files = collectUiFiles(projectRoot);
    if (files.length === 0) {
        console.error('No .ui file found');
        process.exit(1);
    }
    console.log(`.ui files: ${files.length}\n`);

    let ok = 0;
    const failures = [];
    const warnings = [];
    let totalMs = 0;
    let maxMs = 0;
    let totalWidgets = 0;
    let mappedWidgets = 0;

    const outlines = checkContainerOutlines(helper);
    if (outlines) { failures.push('Designer container outlines: ' + outlines); }
    else { console.log('Designer container outlines: passed'); }
    // A display label containing spaces must never be serialized as the .ui enum token.
    const catalogRun = run(helper, ['--property-catalogs']);
    const assert = require('node:assert/strict');
    assert.equal(catalogRun.code, 0, catalogRun.stderr);
    const { locales, fonts } = JSON.parse(catalogRun.stdout);
    assert.ok(Array.isArray(fonts)); // Headless CI need not have a particular system font.
    assert.ok(locales.countriesFor.English.includes('UnitedStates') && locales.countriesFor.German.includes('Germany'));
    assert.ok(!locales.countriesFor.German.includes('UnitedStates'));
    const inspectorRun = run(helper, ['--ui', path.join(extRoot, 'test', 'fixtures', 'PropertyEditors.ui')]);
    assert.equal(inspectorRun.code, 0, inspectorRun.stderr);
    const frame = JSON.parse(inspectorRun.stdout);
    const inspector = frame.root;
    const table = frame.paletteTables[inspector.properties.palette.paletteId];
    const brush = (t, group) => frame.paletteRecords[t[group].ButtonText].color;
    assert.deepEqual(brush(table,'active'), {r:17,g:34,b:51,a:255});
    assert.deepEqual(brush(table,'disabled'), {r:119,g:119,b:119,a:128});
    const button = inspector.children.find(w => w.name === 'first');
    assert.equal(button.properties.cursor.parts.shape, 'PointingHandCursor');
    assert.deepEqual(button.properties.locale.parts, { country: 'Germany', language: 'German' });
    const flags = inspector.children.find(w => w.name === 'flagsLabel').properties.textInteractionFlags;
    assert.equal(flags.flagBits, flags.enumValues['Qt::TextSelectableByMouse'] | flags.enumValues['Qt::LinksAccessibleByMouse']);
    checkImageResourceHints(helper);
    console.log('Native image resource hints: passed');

    for (const file of files) {
        const rel = path.relative(projectRoot, file);
        const text = fs.readFileSync(file, 'utf8');
        const started = Date.now();
        const r = run(helper, ['--ui', file]);
        const ms = Date.now() - started;
        totalMs += ms;
        maxMs = Math.max(maxMs, ms);

        if (r.code !== 0) {
            failures.push(`${rel}: exit code ${r.code} ${r.stderr.slice(0, 200)}`);
            continue;
        }
        let data;
        try {
            data = JSON.parse(r.stdout);
        } catch (e) {
            failures.push(`${rel}: JSON parse failed ${String(e).slice(0, 120)}`);
            continue;
        }
        if (!data.ok) {
            failures.push(`${rel}: ${data.error}`);
            continue;
        }

        // the size must match the geometry of the root widget declared in the .ui
        const index = uiXml.indexUi(uiXml.parseXml(text));
        const rootWidget = index.ordered[0];
        const geom = rootWidget && rootWidget.props.get('geometry');
        if (geom) {
            const [w, h] = geom.value.split(',').slice(2).map(Number);
            if (Number.isFinite(w) && Number.isFinite(h) && (data.size.w !== w || data.size.h !== h)) {
                failures.push(`${rel}: size ${data.size.w}x${data.size.h} != declared ${w}x${h}`);
                continue;
            }
        }
        if (!data.png || data.png.length < 100) {
            failures.push(`${rel}: PNG data is empty`);
            continue;
        }

        const n = countWidgets(data.root);
        if (n < 1) {
            failures.push(`${rel}: widget tree is empty`);
            continue;
        }
        totalWidgets += n;

        // coverage of the widget -> source line mapping
        const names = new Set(index.ordered.filter((w) => w.name).map((w) => w.name));
        const check = (node) => {
            if (node.name && names.has(node.name)) { mappedWidgets++; }
            (node.children || []).forEach(check);
        };
        check(data.root);

        // the line number must really point at that line
        for (const w of index.ordered.slice(0, 3)) {
            const lineText = text.split('\n')[w.line - 1] || '';
            if (!lineText.includes('<widget')) {
                warnings.push(`${rel}: line ${w.line} of ${w.name} points at "${lineText.trim().slice(0, 40)}"`);
                break;
            }
        }
        ok++;
    }

    console.log(`Rendered: ${ok}/${files.length}`);
    console.log(`Average: ${(totalMs / files.length).toFixed(1)}ms, slowest: ${maxMs}ms`);
    console.log(`Widgets: ${totalWidgets}, mapped to a line: ${mappedWidgets}`);
    if (warnings.length) {
        console.log(`\nWarnings (${warnings.length}):`);
        for (const w of warnings.slice(0, 8)) { console.log('  ' + w); }
    }
    if (failures.length) {
        console.log(`\nFailures (${failures.length}):`);
        for (const f of failures.slice(0, 20)) { console.log('  ' + f); }
        process.exit(1);
    }
    if (ok !== files.length) {
        process.exit(1);
    }
    console.log('\nAll passed');
}

main();
