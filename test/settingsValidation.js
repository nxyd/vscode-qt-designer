'use strict';
// The static settings.json validation of styleSheetSettings.ts: the JSONC scan, the pure checks of
// font / colour / qmake / extraRcc / style sheet, and the manifest schema that backs the rest. No
// real VS Code and no Qt: the module is required from out/ like the other unit tests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    SETTING_KEYS,
    findStyleSheetSetting,
    findSettingValues,
    settingsProblems,
    settingIssueText,
    styleSheetTextIssues,
    styleSheetIssues,
    looksLikeStyleSheetPath,
    configuredShowGrid,
    qmakePathIssues,
    extraRccEntryIssues,
    fontSpecIssues,
    parseFontSpec,
    canvasColorIssue,
    registerStyleSheetSettingDiagnostics,
} = require('../out/styleSheetSettings.js');

const codes = (list) => list.map((issue) => issue.code);
const root = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qtui-settings-'));
const write = (name, text, mode) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    if (mode !== undefined) { fs.chmodSync(file, mode); }
    return file;
};

try {
    // ---------------------------------------------------------------- the scanner
    // The contract smoke.js relies on: the decoded value and the exact range of the value token.
    const plain = '{\n  "editor.tabSize": 4,\n  "qtDesigner.styleSheet": "themes/dark.qss"\n}\n';
    const hit = findStyleSheetSetting(plain);
    assert.equal(hit.value, 'themes/dark.qss');
    assert.equal(plain.slice(hit.start, hit.end), '"themes/dark.qss"');
    const commented = findStyleSheetSetting('{\n  /* the sheet of this project */\n'
        + '  "qtDesigner.styleSheet": "QCheckBox { background: #ff00ff; }",\n}\n');
    assert.equal(commented.value, 'QCheckBox { background: #ff00ff; }');
    assert.equal(findStyleSheetSetting('{\n  "notes": "qtDesigner.styleSheet is unset"\n}\n'), undefined);
    const twice = findStyleSheetSetting('{\n  "qtDesigner.styleSheet": "first.qss",\n'
        + '  "qtDesigner.styleSheet": "second.qss"\n}\n');
    assert.equal(twice.value, 'second.qss', 'a duplicated key keeps the last value, like JSON.parse');
    assert.equal(findStyleSheetSetting('{\n  "qtDesigner.styleSheet": 42\n}\n'), undefined,
        'a value that is not a string is not the setting');
    assert.equal(findStyleSheetSetting('not json at all'), undefined);
    // an escaped quote never ends the value
    const escaped = findStyleSheetSetting('{"qtDesigner.styleSheet": "QLabel { content: \\"a\\"; }"}');
    assert.equal(escaped.value, 'QLabel { content: "a"; }');
    assert.equal(escaped.end - escaped.start, 'QLabel { content: \\"a\\"; }'.length + 2);

    // One pass over all eleven settings, including the values a check has to look inside.
    const document = [
        '{',
        '  // the look of this project',
        '  "editor.fontSize": 13,',
        '  "qtDesigner.qmakePath": "/opt/qt/bin/qmake",',
        '  "qtDesigner.liveUpdate": false,',
        '  "qtDesigner.autoDiscoverStyleResources": true,',
        '  "qtDesigner.extraRcc": ["res/app.qrc", "res/built.rcc"],',
        '  "qtDesigner.canvasColor": "#102030",',
        '  "qtDesigner.showGrid": false,',
        '  "qtDesigner.gridSize": 12,',
        '  "qtDesigner.style": "Fusion",',
        '  "qtDesigner.font": "Segoe UI, 10",',
        '  "qtDesigner.styleSheet": "QCheckBox { color: red; }",',
        '  "qtDesigner.paletteFrom": "Plastique",',
        '}',
    ].join('\n');
    const values = findSettingValues(document, SETTING_KEYS);
    assert.equal(values.size, SETTING_KEYS.length, 'every setting is found in one scan');
    assert.equal(values.get('qtDesigner.liveUpdate').kind, 'boolean');
    assert.equal(values.get('qtDesigner.gridSize').kind, 'number');
    assert.equal(values.get('qtDesigner.gridSize').raw, '12');
    assert.equal(values.get('qtDesigner.font').text, 'Segoe UI, 10');
    const rcc = values.get('qtDesigner.extraRcc');
    assert.equal(rcc.kind, 'array');
    assert.deepEqual(rcc.items.map((item) => item.text), ['res/app.qrc', 'res/built.rcc']);
    assert.equal(document.slice(rcc.items[1].start, rcc.items[1].end), '"res/built.rcc"',
        'each array entry keeps its own range');
    assert.equal(values.get('editor.fontSize'), undefined, 'a key that is not asked for is skipped');

    // ---------------------------------------------------------------- font
    assert.deepEqual(parseFontSpec('Segoe UI, 10'), { family: 'Segoe UI', pointSize: 10 });
    assert.deepEqual(parseFontSpec('Arial'), { family: 'Arial', pointSize: 0 },
        'family only keeps the default size');
    assert.deepEqual(parseFontSpec(''), { family: '', pointSize: 0 });
    // QString::toInt reads a whole number only: a fraction, a unit or a sign falls back to 0
    assert.deepEqual(parseFontSpec('Arial,12.5'), { family: 'Arial', pointSize: 0 });
    assert.deepEqual(parseFontSpec('Arial,12pt'), { family: 'Arial', pointSize: 0 });
    assert.deepEqual(parseFontSpec('Arial,0'), { family: 'Arial', pointSize: 0 });
    assert.deepEqual(parseFontSpec('Arial,-3'), { family: 'Arial', pointSize: 0 });

    assert.deepEqual(fontSpecIssues(''), [], 'empty means the Qt default font');
    assert.deepEqual(fontSpecIssues('Arial'), []);
    assert.deepEqual(fontSpecIssues('Segoe UI, 10'), []);
    assert.deepEqual(codes(fontSpecIssues(',10')), ['fontFamily']);
    assert.deepEqual(codes(fontSpecIssues('Arial,0')), ['fontSize']);
    assert.deepEqual(codes(fontSpecIssues('Arial,-3')), ['fontSize']);
    assert.deepEqual(codes(fontSpecIssues('Arial,12.5')), ['fontSize']);
    assert.deepEqual(codes(fontSpecIssues('Arial,12pt')), ['fontSize']);
    assert.deepEqual(codes(fontSpecIssues('Arial,')), ['fontSizeMissing']);
    assert.deepEqual(codes(fontSpecIssues('Arial,12,bold')), ['fontParts']);
    // A trailing empty field is not a part the helper ignores: "Arial,10," reads exactly like
    // "Arial,10", so only a non empty part after the size is reported
    assert.deepEqual(fontSpecIssues('Arial,10,'), [], 'an empty third field is not an ignored part');
    assert.deepEqual(fontSpecIssues('Arial,10, '), []);
    assert.deepEqual(fontSpecIssues('Arial,10,,'), []);
    assert.deepEqual(codes(fontSpecIssues('"Arial",12')), ['fontFamilyQuoted']);

    // ---------------------------------------------------------------- canvasColor
    for (const good of ['', '   ', '#fff', '#ffff', '#ff0000', '#ff000080', 'RED', 'RebeccaPurple',
        'currentColor', 'transparent', 'inherit', 'rgb(0, 0, 0)', 'rgba(0,0,0,0.5)',
        'rgb(0 0 0 / 50%)', 'hsl(0 0% 0%)', 'hwb(0 0% 0%)', 'color(display-p3 1 0 0)',
        'color-mix(in srgb, red 50%, blue)', 'var(--qtui-canvas)',
        // the CSS system colours: the browser resolves them, they are not a typo
        'CanvasText', 'ButtonFace', 'Field', 'Highlight', 'GrayText', 'LinkText', 'AccentColor',
        'canvas', 'buttontext', 'WindowText', 'ThreeDFace']) {
        assert.equal(canvasColorIssue(good), undefined, 'a colour must not be reported: ' + good);
    }
    const colourCode = (value) => (canvasColorIssue(value) || {}).code;
    assert.equal(colourCode('notacolor'), 'colorName');
    assert.equal(colourCode('CanvasTextt'), 'colorName', 'a typo of a system colour is still a typo');
    assert.equal(colourCode('#12345'), 'colorHex');
    assert.equal(colourCode('#gggggg'), 'colorHex');
    assert.equal(colourCode('color: red'), 'colorSyntax');
    assert.equal(colourCode('red;'), 'colorSyntax');
    assert.equal(colourCode('"red"'), 'colorSyntax');
    assert.equal(colourCode('rgb(0, 0, 0'), 'colorSyntax');
    assert.equal(colourCode('rgb(0,0,0))'), 'colorSyntax');
    assert.equal(colourCode('var(foo)'), 'colorSyntax');
    assert.equal(colourCode('rbg(0,0,0)'), 'colorFunction');
    assert.equal(colourCode('red blue'), 'colorSyntax');

    // ---------------------------------------------------------------- qmakePath
    const qmake = write('bin/qmake', '#!/bin/sh\nexit 0\n', 0o755);
    const plainFile = write('bin/notes.txt', 'x\n', 0o644);
    const folder = path.join(dir, 'bin', 'qt');
    fs.mkdirSync(folder, { recursive: true });
    assert.deepEqual(qmakePathIssues(''), [], 'empty means qmake is discovered on PATH');
    assert.deepEqual(qmakePathIssues('   '), []);
    assert.deepEqual(qmakePathIssues(qmake), [], 'an absolute path to a real file is fine');
    // The setting is documented as the full path (package.nls.json), so a relative value is a
    // warning even when the folder that owns the settings.json has a file of that name: the
    // runtime resolves it against its own working directory, not against the workspace folder
    assert.deepEqual(codes(qmakePathIssues('bin/qmake')), ['qmakeAbsolute'],
        'a relative path is reported, even when the workspace already has that file');
    assert.deepEqual(codes(qmakePathIssues('qmake')), ['qmakeAbsolute'],
        'a bare file name is a relative path too');
    assert.equal(codes(qmakePathIssues(path.join(dir, 'nope', 'qmake')))[0], 'qmakeMissing');
    assert.equal(codes(qmakePathIssues(folder))[0], 'qmakeNotFile');
    if (process.platform !== 'win32') {
        assert.equal(codes(qmakePathIssues(plainFile))[0], 'qmakeNotExecutable');
    }

    // ---------------------------------------------------------------- extraRcc
    write('res/app.qrc', '<RCC/>\n');
    write('res/built.RCC', 'binary\n');
    fs.mkdirSync(path.join(dir, 'res', 'folder.qrc'), { recursive: true });
    assert.deepEqual(extraRccEntryIssues('res/app.qrc', dir), []);
    assert.deepEqual(extraRccEntryIssues('res/built.RCC', dir), [], 'the extension is case insensitive');
    assert.deepEqual(extraRccEntryIssues(path.join(dir, 'res', 'app.qrc'), dir), [],
        'an absolute path is allowed');
    assert.equal(codes(extraRccEntryIssues('', dir))[0], 'rccEmpty');
    assert.equal(codes(extraRccEntryIssues('   ', dir))[0], 'rccEmpty');
    assert.equal(codes(extraRccEntryIssues('res/style.txt', dir))[0], 'rccExtension');
    assert.equal(codes(extraRccEntryIssues('res/app.css', dir))[0], 'rccExtension');
    assert.equal(codes(extraRccEntryIssues('res/missing.qrc', dir))[0], 'rccMissing');
    assert.equal(codes(extraRccEntryIssues('res/folder.qrc', dir))[0], 'rccNotFile');
    assert.deepEqual(extraRccEntryIssues('res/app.qrc', undefined), []);

    // ---------------------------------------------------------------- style sheet
    assert.deepEqual(styleSheetTextIssues('1QCheckBox {}'), [{ code: 'invalidSelector', detail: '1QCheckBox' }],
        'a selector that starts with a digit can make Qt reject the whole sheet');
    for (const good of ['QCheckBox { color: red; }', '#id { color: red; }', '.cls { color: red; }',
        '* { color: red; }', 'QCheckBox:hover { color: red; }', 'QLabel[text="1"] { color: red; }',
        'QCheckBox { qproperty-text: "1Q"; }', '/* 1QCheckBox {} */ QCheckBox { color: red; }',
        'QCheckBox { background-image: url(":/ui/1.png"); }']) {
        assert.deepEqual(styleSheetTextIssues(good), [], 'a valid sheet must stay quiet: ' + good);
    }
    assert.deepEqual(codes(styleSheetTextIssues('QCheckBox, 1QLabel { color: red; }')), ['invalidSelector']);
    assert.deepEqual(codes(styleSheetTextIssues('QCheckBox { color: red; }\n1QLabel { }')), ['invalidSelector']);
    // the checks that were there before, unchanged
    assert.deepEqual(codes(styleSheetTextIssues('"QCheckBox { color: red; }"')), ['quotedWrapper']);
    assert.deepEqual(codes(styleSheetTextIssues('ui->button->setStyleSheet("x")')), ['setStyleSheetCall']);
    assert.deepEqual(codes(styleSheetTextIssues('QLabel { color: red;')), ['unclosedBrace']);
    assert.deepEqual(codes(styleSheetTextIssues('QLabel }')), ['unexpectedBrace']);
    assert.deepEqual(codes(styleSheetTextIssues('QLabel { background: url(:/a.png; }')), ['unclosedUrl']);
    assert.deepEqual(styleSheetTextIssues(''), []);

    write('themes/dark.qss', 'QCheckBox { color: red; }\n');
    assert.deepEqual(styleSheetIssues('themes/dark.qss', dir), []);
    assert.deepEqual(codes(styleSheetIssues('themes/missing.qss', dir)), ['missingPath']);
    assert.deepEqual(codes(styleSheetIssues('themes', dir)), [], 'a folder without an extension is not a path');
    assert.deepEqual(styleSheetIssues('themes/dark.qss', undefined), [],
        'a relative path without a folder is not guessed');

    // A path may contain parentheses: "Program Files (x86)" is a folder like any other
    write('Program Files (x86)/Qt/dark.qss', 'QCheckBox { color: red; }\n');
    assert.deepEqual(styleSheetIssues(path.join(dir, 'Program Files (x86)', 'Qt', 'dark.qss'), dir), [],
        'a path with parentheses is a path');
    assert.deepEqual(codes(styleSheetIssues(path.join(dir, 'Program Files (x86)', 'Qt', 'gone.qss'), dir)),
        ['missingPath'], 'a missing path with parentheses is still reported');
    // ...but a url(...) token and a sheet that is nothing but comments name no file: sheet text
    for (const text of ['url(themes/dark.qss)', 'url(themes/missing.qss)', 'url( themes/missing.qss )',
        '/* themes/dark.qss */', '/* themes/missing.qss */', '/* a */ /* themes/missing.qss */',
        '/* QCheckBox { color: red; } */']) {
        assert.deepEqual(styleSheetIssues(text, dir), [], 'sheet text, not a file: ' + text);
    }

    // The one predicate the preview (lookConfig in panel.ts) and this module share: a value with a
    // separator or an extension is a file in both places, a declaration or a sheet is text in both.
    for (const value of ['themes/dark', 'dark.txt', 'themes\\dark', 'C:\\themes\\dark.qss',
        path.join(dir, 'themes', 'dark.qss')]) {
        assert.equal(looksLikeStyleSheetPath(value), true, 'a path, in both places: ' + value);
    }
    for (const value of ['', '   ', 'red', 'color: red', 'QCheckBox { color: red; }', 'QLabel{}',
        'url(themes/dark.qss)', '/* themes/dark.qss */']) {
        assert.equal(looksLikeStyleSheetPath(value), false, 'sheet text, not a path: ' + value);
    }
    // ...and the file check reaches the same verdict for the two values the review compared
    assert.deepEqual(codes(styleSheetIssues('themes/dark', dir)), ['missingPath'],
        'a value with a separator is a path here too');
    assert.deepEqual(codes(styleSheetIssues('dark.txt', dir)), ['missingPath'],
        'a name with any extension is a path here too');

    // qtDesigner.showGrid out of a hand-typed settings.json: only the four spellings of "off" are
    // off, everything else (a missing key, null, a typo) keeps the grid on like the schema default.
    const gridCfg = (value) => ({ get: (key, fallback) => (value === undefined ? fallback : value) });
    for (const on of [undefined, null, true, 'true', 'yes', 1, {}]) {
        assert.equal(configuredShowGrid(gridCfg(on)), true, 'not "off": ' + String(on));
    }
    for (const off of [false, 'false', 0, '0']) {
        assert.equal(configuredShowGrid(gridCfg(off)), false, '"off": ' + String(off));
    }

    // ---------------------------------------------------------------- the whole document
    const clean = JSON.stringify({
        'qtDesigner.qmakePath': '',
        'qtDesigner.liveUpdate': true,
        'qtDesigner.autoDiscoverStyleResources': false,
        'qtDesigner.extraRcc': ['res/app.qrc', 'res/built.RCC'],
        'qtDesigner.canvasColor': '#102030',
        'qtDesigner.showGrid': true,
        'qtDesigner.gridSize': 10,
        'qtDesigner.style': 'Fusion',
        'qtDesigner.font': 'Segoe UI, 10',
        'qtDesigner.styleSheet': 'QCheckBox { color: red; }',
        'qtDesigner.paletteFrom': 'Plastique',
    }, null, 2);
    assert.deepEqual(settingsProblems(clean, dir), [], 'a correct settings.json is silent');

    const broken = JSON.stringify({
        'qtDesigner.qmakePath': path.join(dir, 'nope', 'qmake'),
        'qtDesigner.liveUpdate': 'yes',
        'qtDesigner.autoDiscoverStyleResources': false,
        'qtDesigner.extraRcc': ['res/app.qrc', 'res/notes.txt', ''],
        'qtDesigner.canvasColor': 'notacolor',
        'qtDesigner.showGrid': true,
        'qtDesigner.gridSize': 10,
        'qtDesigner.style': 'NoSuchStyle',
        'qtDesigner.font': 'Arial,0',
        'qtDesigner.styleSheet': '1QCheckBox {}',
        'qtDesigner.paletteFrom': '',
    }, null, 2);
    const problems = settingsProblems(broken, dir);
    const of = (key) => problems.filter((problem) => problem.key === key);
    assert.deepEqual(codes(of('qtDesigner.qmakePath')), ['qmakeMissing']);
    assert.deepEqual(codes(of('qtDesigner.extraRcc')), ['rccExtension', 'rccEmpty'],
        'only the broken entries are reported');
    assert.deepEqual(codes(of('qtDesigner.canvasColor')), ['colorName']);
    assert.deepEqual(codes(of('qtDesigner.font')), ['fontSize']);
    assert.deepEqual(codes(of('qtDesigner.styleSheet')), ['invalidSelector']);
    // A style name is decided by the runtime (Qt lists the styles it really has), never here
    assert.deepEqual(of('qtDesigner.style'), []);
    assert.deepEqual(of('qtDesigner.paletteFrom'), []);
    // liveUpdate is a string here: the manifest schema marks it, not this module
    assert.deepEqual(of('qtDesigner.liveUpdate'), []);
    assert.deepEqual(of('qtDesigner.gridSize'), []);
    for (const problem of problems) {
        assert.ok(Number.isInteger(problem.start) && problem.start < problem.end, JSON.stringify(problem));
        const text = settingIssueText(problem.key, problem);
        assert.ok(typeof text === 'string' && text.length > 0 && text !== problem.code,
            'every problem has a message: ' + problem.code);
    }
    const entry = of('qtDesigner.extraRcc')[0];
    assert.equal(broken.slice(entry.start, entry.end), '"res/notes.txt"',
        'the squiggle sits on the broken array entry, not on the whole array');

    // The same through the whole document: a relative qmakePath is reported even though the
    // folder of the settings.json really has bin/qmake, because the runtime does not resolve the
    // value against that folder
    const relativeText = JSON.stringify({ 'qtDesigner.qmakePath': 'bin/qmake' }, null, 2);
    const relative = settingsProblems(relativeText, dir);
    assert.deepEqual(codes(relative), ['qmakeAbsolute'], 'a relative qmakePath is reported');
    assert.equal(relative[0].key, 'qtDesigner.qmakePath');
    assert.equal(relativeText.slice(relative[0].start, relative[0].end), '\"bin/qmake\"',
        'the squiggle sits on the value');
    assert.ok(settingIssueText(relative[0].key, relative[0]).length > 0);

    // ---------------------------------------------------------------- the diagnostics collection
    // A small stub of the few VS Code APIs the registration touches: a broken value gets one
    // Warning on its token, a clean document none, and dispose drops the collection again.
    const Module = require('node:module');
    const loadModule = Module._load;
    const docText = '{\n  "qtDesigner.canvasColor": "notacolor"\n}\n';
    const docUri = { scheme: 'file', fsPath: path.join(dir, '.vscode', 'settings.json'), toString: () => 'file:///settings.json' };
    const settingsDoc = {
        languageId: 'jsonc',
        uri: docUri,
        getText: () => docText,
        positionAt: (offset) => {
            const before = docText.slice(0, offset).split('\n');
            return { line: before.length - 1, character: before[before.length - 1].length };
        },
    };
    const shown = new Map();
    const stub = {
        DiagnosticSeverity: { Warning: 1 },
        Range: class { constructor(start, end) { this.start = start; this.end = end; } },
        Diagnostic: class {
            constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; }
        },
        languages: {
            createDiagnosticCollection: () => ({
                set: (uri, list) => { shown.set(uri.toString(), list); },
                delete: (uri) => { shown.delete(uri.toString()); },
                dispose: () => { shown.clear(); },
            }),
        },
        workspace: {
            getWorkspaceFolder: () => ({ uri: { fsPath: dir } }),
            workspaceFolders: [{ uri: { fsPath: dir } }],
            onDidChangeTextDocument: () => ({ dispose() {} }),
            onDidOpenTextDocument: () => ({ dispose() {} }),
            onDidCloseTextDocument: () => ({ dispose() {} }),
        },
        window: { visibleTextEditors: [{ document: settingsDoc }] },
    };
    Module._load = function (request, ...rest) {
        return request === 'vscode' ? stub : loadModule.call(this, request, ...rest);
    };
    try {
        const registration = registerStyleSheetSettingDiagnostics();
        assert.ok(registration, 'the registration is returned when the host has diagnostics');
        const reported = shown.get(docUri.toString()) || [];
        assert.deepEqual(reported.map((diagnostic) => diagnostic.code), ['qtDesigner.canvasColor']);
        assert.equal(reported[0].severity, stub.DiagnosticSeverity.Warning);
        const line = docText.split('\n')[reported[0].range.start.line];
        assert.equal(line.slice(reported[0].range.start.character, reported[0].range.end.character),
            '"notacolor"', 'the squiggle sits on the value token');
        assert.ok(reported[0].message.length > 0, 'the diagnostic has a message');
        registration.dispose();
        assert.equal(shown.size, 0, 'dispose drops the collection');
    } finally {
        Module._load = loadModule;
    }

    // ---------------------------------------------------------------- the manifest and l10n
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const properties = manifest.contributes.configuration.properties;
    for (const key of SETTING_KEYS) {
        assert.ok(properties[key], 'the schema declares the setting the scan reads: ' + key);
    }
    assert.equal(properties['qtDesigner.gridSize'].type, 'integer');
    assert.equal(properties['qtDesigner.gridSize'].minimum, 1);
    assert.equal(properties['qtDesigner.gridSize'].maximum, 200);
    for (const key of ['qtDesigner.liveUpdate', 'qtDesigner.showGrid', 'qtDesigner.autoDiscoverStyleResources']) {
        assert.equal(properties[key].type, 'boolean', key);
    }
    assert.equal(properties['qtDesigner.extraRcc'].type, 'array');
    assert.equal(properties['qtDesigner.extraRcc'].items.type, 'string');
    // The renderer reads extraRcc with the folder of the .ui as scope (render.ts collectQrc), so the
    // manifest has to declare the same scope - otherwise VS Code only ever hands out the value of
    // the window and a per-folder entry is silently ignored.
    assert.equal(properties['qtDesigner.extraRcc'].scope, 'resource');

    const en = JSON.parse(fs.readFileSync(path.join(root, 'l10n', 'bundle.l10n.json'), 'utf8'));
    const zh = JSON.parse(fs.readFileSync(path.join(root, 'l10n', 'bundle.l10n.zh-cn.json'), 'utf8'));
    const source = fs.readFileSync(path.join(root, 'src', 'styleSheetSettings.ts'), 'utf8');
    const messages = [...source.matchAll(/localize\('([^']*)'/g)].map((match) => match[1]);
    assert.ok(messages.length >= 20, 'the module localizes its messages: ' + messages.length);
    for (const message of messages) {
        assert.ok(en[message] !== undefined, 'missing English translation: ' + message);
        assert.ok(zh[message] !== undefined, 'missing Chinese translation: ' + message);
    }
    // every literal message of the other modules is translated too (a missing key shows the raw
    // English text in a Chinese UI; the morph/promote errors once fell through this way)
    for (const file of ['panel.ts', 'uiXml.ts', 'designerActions.ts', 'toolchain.ts', 'qrcXml.ts', 'resourceEditor.ts']) {
        const text = fs.readFileSync(path.join(root, 'src', file), 'utf8');
        const calls = file === 'resourceEditor.ts' ? /\bt\(\s*'((?:[^'\\]|\\.)*)'/g
            : /(?:l10n\.t|localize)\(\s*'((?:[^'\\]|\\.)*)'/g;
        for (const match of text.matchAll(calls)) {
            const message = match[1].replace(/\\(['"\\])/g, '$1');
            assert.ok(en[message] !== undefined, `missing English translation in ${file}: ${message}`);
            assert.ok(zh[message] !== undefined, `missing Chinese translation in ${file}: ${message}`);
        }
    }
    // the heading of the warning strip of the preview, translated with the same batch
    for (const heading of ['Qt Designer setting problems', 'Qt Designer setting problems ({0})']) {
        assert.ok(en[heading] && zh[heading], 'missing translation: ' + heading);
    }
    assert.equal(Object.keys(zh).filter((key) => en[key] === undefined).length, 0,
        'every Chinese key exists in the default bundle');

    // ---------------------------------------------------------------- the widget class menu
    // The menu needs a whole panel session (a webview, a document, a renderer), so the two
    // regressions the review found are pinned on the source of panel.ts: a container that holds a
    // layout keeps its class menu, and the class pattern accepts the namespace qualified names
    // uiXml.isWidgetClassName accepts - otherwise the menu builds promote:acme::Button and the
    // action then silently refuses it.
    const panelSource = fs.readFileSync(path.join(root, 'src', 'panel.ts'), 'utf8');
    const guard = /private promotionTargets\([\s\S]*?\n    \}/.exec(panelSource);
    assert.ok(guard, 'the promotion guard of the context menu is found');
    assert.ok(!/flat\.layoutClass/.test(guard[0]),
        'a QGroupBox with a layout keeps Change into / Promote to: only a <layout> node is refused');
    const classPattern = /const PROMOTION_CLASS = \/(.+)\/;/.exec(panelSource);
    assert.ok(classPattern, 'PROMOTION_CLASS is found');
    const promotionClass = new RegExp(classPattern[1]);
    for (const name of ['MyButton', 'acme::Button', 'acme::ui::Button']) {
        assert.ok(promotionClass.test(name), 'a promote: entry is executable for ' + name);
    }
    for (const bad of ['', '1Button', 'acme::', '::Button', 'acme::1Button', 'my button']) {
        assert.ok(!promotionClass.test(bad), 'not a class name: ' + JSON.stringify(bad));
    }
} finally {
    fs.rmSync(dir, { recursive: true, force: true });
}

console.log('Settings validation: JSONC scan of all eleven keys, font, canvas colour (including the '
    + 'CSS system colours), qmake path, extraRcc entries, style sheet selectors and paths, ranges, '
    + 'diagnostic collection lifecycle, manifest schema and translations passed.');
