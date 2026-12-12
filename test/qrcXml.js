#!/usr/bin/env node
/**
 * Qt resource file (.qrc) reading and editing (src/qrcXml.ts).
 *
 * The traps these tests pin down:
 *  - an edit is a minimal diff: comments, attribute order, indentation and the CRLF of
 *    everything else survive, and a repeated edit never grows the file;
 *  - a `<qresource lang="fr">` next to the untranslated group is a locale variant, not a
 *    duplicate - only a *new* collision inside one language is refused;
 *  - `removedQrcPaths` only reports a path once every language variant is gone;
 *  - `findResourceReferences` must not match `:/img/a.png` inside `:/img/a.png.bak`
 *    (a false negative would delete a referenced image).
 *
 * Usage: node test/qrcXml.js
 */
'use strict';

const qrc = require('../out/qrcXml.js');

let failures = 0;
function ok(name, cond, detail) {
    if (cond) { console.log(`  \u2713 ${name}`); }
    else { failures++; console.log(`  \u2717 ${name}${detail !== undefined ? ' \u2014 ' + detail : ''}`); }
}
function eq(name, actual, expected) {
    ok(name, JSON.stringify(actual) === JSON.stringify(expected),
        `expected ${JSON.stringify(expected)} actual ${JSON.stringify(actual)}`);
}
/** Build a fixture with LF line endings and a trailing newline. */
function lines(...rows) { return rows.join('\n') + '\n'; }
const crlf = (text) => text.replace(/\n/g, '\r\n');
const hasLoneLf = (text) => /[^\r]\n/.test(text);
/** Expected text of an expanded `<RCC/>` root: the source has no trailing newline. */
const expanded = (inner) => '<RCC>\n' + inner + '\n</RCC>';
const form = lines(
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<RCC>',
    '    <qresource prefix="/app">',
    '        <file alias="logo.png">images/logo.png</file>',
    '        <file>images/help.png</file>',
    '    </qresource>',
    '    <qresource prefix="/app" lang="fr">',
    '        <file alias="logo.png">images/logo_fr.png</file>',
    '    </qresource>',
    '</RCC>',
);

// ------------------------------------------------------------------------ readQrc

console.log('Reading a resource file');
{
    const doc = qrc.readQrc(form);
    ok('a well-formed RCC file is read', !!doc);
    eq('every group is listed', doc.groups.length, 2);
    eq('the first group keeps its prefix and has no language', [doc.groups[0].prefix, doc.groups[0].lang], ['/app', '']);
    eq('the second group keeps its language', [doc.groups[1].prefix, doc.groups[1].lang], ['/app', 'fr']);
    eq('an explicit alias is kept', doc.groups[0].files[0],
        { file: 'images/logo.png', alias: 'logo.png', resource: ':/app/logo.png' });
    eq('without an alias the file path is the alias', doc.groups[0].files[1],
        { file: 'images/help.png', alias: 'images/help.png', resource: ':/app/images/help.png' });
    eq('a locale variant reaches the same runtime path', doc.groups[1].files[0].resource, ':/app/logo.png');

    eq('a group without a prefix reaches the root', qrc.readQrc(lines('<RCC>', '    <qresource>',
        '        <file>a.png</file>', '    </qresource>', '</RCC>')).groups[0].files[0].resource, ':/a.png');
    eq('a prefix without a leading slash is resolved like Qt does', qrc.readQrc(lines('<RCC>',
        '    <qresource prefix="app">', '        <file>a.png</file>', '    </qresource>', '</RCC>'))
        .groups[0].files[0].resource, ':/app/a.png');
    eq('XML entities in an alias are decoded', qrc.readQrc('<RCC><qresource prefix="/i">'
        + '<file alias="a&amp;b.svg">images/x.svg</file></qresource></RCC>').groups[0].files[0],
    { file: 'images/x.svg', alias: 'a&b.svg', resource: ':/i/a&b.svg' });

    ok('a byte order mark is tolerated', !!qrc.readQrc('\uFEFF' + form));
    ok('comments and the XML declaration are skipped', !!qrc.readQrc(lines('<?xml version="1.0"?>',
        '<!-- generated -->', '<RCC version="1.0">', '    <!-- empty -->', '    <qresource prefix="/a"/>',
        '</RCC>')));
    eq('an empty RCC file has no groups', qrc.readQrc('<RCC/>').groups, []);
    eq('an empty group has no files', qrc.readQrc('<RCC><qresource prefix="/a"/></RCC>').groups[0].files, []);

    eq('malformed XML is rejected', qrc.readQrc('<RCC><qresource></RCC>'), undefined);
    eq('a foreign root is rejected', qrc.readQrc('<ui version="4.0"></ui>'), undefined);
    eq('an empty document is rejected', qrc.readQrc(''), undefined);
    eq('the standard Qt DOCTYPE is accepted', qrc.readQrc('<!DOCTYPE RCC>\n<RCC/>'), { groups: [] });
    eq('a DOCTYPE with external entities is rejected', qrc.readQrc('<!DOCTYPE RCC SYSTEM "custom.dtd">\n<RCC/>'), undefined);
    eq('unexpected text before the root is rejected', qrc.readQrc('oops<RCC/>'), undefined);
    eq('a truncated comment after the root is rejected', qrc.readQrc('<RCC/><!--'), undefined);
    eq('text that is not XML is rejected', qrc.readQrc('not xml at all'), undefined);
}

// ---------------------------------------------------------------------- addGroup

console.log('Adding a group');
{
    const added = qrc.editQrc(form, { kind: 'addGroup', prefix: '/images', lang: 'en' });
    eq('the group is appended after the last one', added.text, lines(
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<RCC>',
        '    <qresource prefix="/app">',
        '        <file alias="logo.png">images/logo.png</file>',
        '        <file>images/help.png</file>',
        '    </qresource>',
        '    <qresource prefix="/app" lang="fr">',
        '        <file alias="logo.png">images/logo_fr.png</file>',
        '    </qresource>',
        '    <qresource prefix="/images" lang="en"/>',
        '</RCC>',
    ));
    eq('the prefix gets its leading slash', qrc.editQrc('<RCC/>', { kind: 'addGroup', prefix: 'x', lang: '' }).text,
        expanded('    <qresource prefix="/x"/>'));
    eq('a trailing slash is dropped', qrc.editQrc('<RCC/>', { kind: 'addGroup', prefix: '/x/', lang: '' }).text,
        expanded('    <qresource prefix="/x"/>'));
    eq('an empty language writes no attribute', qrc.editQrc('<RCC/>', { kind: 'addGroup', prefix: '/x', lang: '' }).text,
        expanded('    <qresource prefix="/x"/>'));
    eq('an empty prefix writes no attribute', qrc.editQrc('<RCC/>', { kind: 'addGroup', prefix: '', lang: 'de' }).text,
        expanded('    <qresource lang="de"/>'));
    eq('the new group is readable', qrc.readQrc(qrc.editQrc('<RCC/>',
        { kind: 'addGroup', prefix: '/x', lang: 'de' }).text).groups, [{ prefix: '/x', lang: 'de', files: [] }]);

    const commented = lines('<?xml version="1.0"?>', '<!-- resources -->', '<RCC version="1.0">',
        '    <qresource prefix="/a">', '        <file>x.png</file>', '    </qresource>', '</RCC>');
    eq('comments and the version attribute survive', qrc.editQrc(commented,
        { kind: 'addGroup', prefix: '/b', lang: '' }).text, lines('<?xml version="1.0"?>',
        '<!-- resources -->', '<RCC version="1.0">', '    <qresource prefix="/a">',
        '        <file>x.png</file>', '    </qresource>', '    <qresource prefix="/b"/>', '</RCC>'));

    const windows = crlf(form);
    const addedCrlf = qrc.editQrc(windows, { kind: 'addGroup', prefix: '/b', lang: '' }).text;
    ok('CRLF is preserved in a new group', addedCrlf.includes('    <qresource prefix="/b"/>\r\n</RCC>\r\n')
        && !hasLoneLf(addedCrlf), JSON.stringify(addedCrlf.slice(-60)));
    ok('the byte order mark survives an edit', qrc.editQrc('\uFEFF' + form,
        { kind: 'addGroup', prefix: '/b', lang: '' }).text.startsWith('\uFEFF'));

    ok('an invalid language is refused', /language/.test(qrc.editQrc(form,
        { kind: 'addGroup', prefix: '/b', lang: 'e n' }).error));
    ok('a control character in the prefix is refused', !!qrc.editQrc(form,
        { kind: 'addGroup', prefix: '/b\u0007', lang: '' }).error);
}

// --------------------------------------------------------------------- editGroup

console.log('Editing a group');
{
    const renamed = qrc.editQrc(form, { kind: 'editGroup', group: 0, prefix: '/icons', lang: '' });
    eq('only the opening tag of that group changes', renamed.text,
        form.replace('<qresource prefix="/app">', '<qresource prefix="/icons">'));
    eq('an unchanged group is a no-op', qrc.editQrc(form, { kind: 'editGroup', group: 0, prefix: '/app', lang: '' }).text,
        form);
    eq('an unnormalized prefix counts as unchanged', qrc.editQrc(form,
        { kind: 'editGroup', group: 0, prefix: '/app/', lang: '' }).text, form);

    const lang = lines('<RCC>', '    <qresource prefix="/app" lang="fr">', '        <file>a.png</file>',
        '    </qresource>', '</RCC>');
    eq('a language can be added', qrc.editQrc(lang, { kind: 'editGroup', group: 0, prefix: '/app', lang: 'de' }).text,
        lines('<RCC>', '    <qresource prefix="/app" lang="de">', '        <file>a.png</file>',
            '    </qresource>', '</RCC>'));
    eq('an empty language removes the attribute', qrc.editQrc(lang,
        { kind: 'editGroup', group: 0, prefix: '/app', lang: '' }).text,
    lines('<RCC>', '    <qresource prefix="/app">', '        <file>a.png</file>', '    </qresource>', '</RCC>'));
    eq('the file entries are untouched by a group edit', qrc.readQrc(qrc.editQrc(lang,
        { kind: 'editGroup', group: 0, prefix: '/other', lang: 'fr' }).text).groups[0].files[0].file, 'a.png');

    ok('a stale group index is refused', /refresh/.test(qrc.editQrc(form,
        { kind: 'editGroup', group: 7, prefix: '/x', lang: '' }).error));
    ok('an invalid language is refused', /language/.test(qrc.editQrc(form,
        { kind: 'editGroup', group: 0, prefix: '/app', lang: 'fr FR' }).error));

    // Removing the language of the French group would collide with the untranslated one.
    ok('a group edit may not introduce a duplicate', /already exists/.test(qrc.editQrc(form,
        { kind: 'editGroup', group: 1, prefix: '/app', lang: '' }).error));
    eq('a language change that moves the path is allowed', qrc.readQrc(qrc.editQrc(form,
        { kind: 'editGroup', group: 1, prefix: '/app', lang: 'de' }).text).groups[1].lang, 'de');
}

// ------------------------------------------------------------------- removeGroup

console.log('Removing a group');
{
    const removed = qrc.editQrc(form, { kind: 'removeGroup', group: 0 });
    eq('the whole element and its lines are removed', removed.text, lines(
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<RCC>',
        '    <qresource prefix="/app" lang="fr">',
        '        <file alias="logo.png">images/logo_fr.png</file>',
        '    </qresource>',
        '</RCC>',
    ));
    ok('a stale group index is refused', /refresh/.test(qrc.editQrc(form, { kind: 'removeGroup', group: 9 }).error));
    const last = qrc.editQrc('<RCC>\n    <qresource prefix="/a">\n        <file>x.png</file>\n    </qresource>\n</RCC>\n',
        { kind: 'removeGroup', group: 0 });
    eq('the file stays valid when the last group goes', last.text, lines('<RCC>', '</RCC>'));
    ok('the result still parses', !!qrc.readQrc(last.text));
    eq('CRLF is preserved when a group is removed', qrc.editQrc(crlf(form), { kind: 'removeGroup', group: 1 }).text,
        crlf(lines('<?xml version="1.0" encoding="UTF-8"?>', '<RCC>', '    <qresource prefix="/app">',
            '        <file alias="logo.png">images/logo.png</file>', '        <file>images/help.png</file>',
            '    </qresource>', '</RCC>')));
}

// ---------------------------------------------------------------------- addFiles

console.log('Adding files');
{
    const added = qrc.editQrc(form, { kind: 'addFiles', group: 0, files: ['images/extra.png'] });
    eq('the file is appended inside the group', added.text, lines(
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<RCC>',
        '    <qresource prefix="/app">',
        '        <file alias="logo.png">images/logo.png</file>',
        '        <file>images/help.png</file>',
        '        <file>images/extra.png</file>',
        '    </qresource>',
        '    <qresource prefix="/app" lang="fr">',
        '        <file alias="logo.png">images/logo_fr.png</file>',
        '    </qresource>',
        '</RCC>',
    ));
    eq('several files are added at once', qrc.readQrc(qrc.editQrc(form,
        { kind: 'addFiles', group: 0, files: ['a.png', 'b.png'] }).text).groups[0].files.length, 4);
    eq('the new entry is readable', qrc.readQrc(added.text).groups[0].files[2].resource, ':/app/images/extra.png');
    eq('markup in a path is escaped', qrc.editQrc('<RCC><qresource prefix="/a"/></RCC>',
        { kind: 'addFiles', group: 0, files: ['a&b.png'] }).text,
    '<RCC><qresource prefix="/a">\n    <file>a&amp;b.png</file>\n</qresource></RCC>');
    eq('an empty file list is a no-op', qrc.editQrc(form, { kind: 'addFiles', group: 0, files: [] }).text, form);
    eq('blank entries are ignored', qrc.editQrc(form, { kind: 'addFiles', group: 0, files: ['  '] }).text, form);

    eq('a self-closing group is expanded', qrc.editQrc(lines('<RCC>', '    <qresource prefix="/app"/>',
        '</RCC>'), { kind: 'addFiles', group: 0, files: ['a.png'] }).text, lines('<RCC>',
        '    <qresource prefix="/app">', '        <file>a.png</file>', '    </qresource>', '</RCC>'));

    const crlfAdded = qrc.editQrc(crlf(form), { kind: 'addFiles', group: 0, files: ['images/extra.png'] }).text;
    ok('CRLF is preserved for a new file', crlfAdded.includes(
        '        <file>images/help.png</file>\r\n        <file>images/extra.png</file>\r\n    </qresource>')
        && !hasLoneLf(crlfAdded));

    ok('a stale group index is refused', /refresh/.test(qrc.editQrc(form,
        { kind: 'addFiles', group: 5, files: ['a.png'] }).error));
    ok('a control character in a path is refused', !!qrc.editQrc(form,
        { kind: 'addFiles', group: 0, files: ['a\nb.png'] }).error);

    // ------------------------------------------------------------ duplicate paths
    const sameLanguage = lines('<RCC>', '    <qresource prefix="/a">', '        <file>x.png</file>',
        '    </qresource>', '    <qresource prefix="/a">', '        <file>y.png</file>', '    </qresource>', '</RCC>');
    ok('a path of another group with the same language is refused', /already exists/.test(qrc.editQrc(
        sameLanguage, { kind: 'addFiles', group: 1, files: ['x.png'] }).error));
    ok('a path already in the group is refused', /already exists/.test(qrc.editQrc(
        sameLanguage, { kind: 'addFiles', group: 1, files: ['y.png'] }).error));
    ok('a path twice in one change is refused', /already exists/.test(qrc.editQrc(
        sameLanguage, { kind: 'addFiles', group: 0, files: ['z.png', 'z.png'] }).error));
    const variants = lines('<RCC>', '    <qresource prefix="/app">', '        <file>logo.png</file>',
        '    </qresource>', '    <qresource prefix="/app" lang="fr"/>', '</RCC>');
    ok('the same path in another language is a locale variant', !!qrc.editQrc(variants,
        { kind: 'addFiles', group: 1, files: ['logo.png'] }).text);
    ok('the same path in the same language is refused', /already exists/.test(qrc.editQrc(variants,
        { kind: 'addFiles', group: 0, files: ['logo.png'] }).error));

    // An established duplicate must not block an unrelated edit.
    const established = lines('<RCC>', '    <qresource prefix="/a">', '        <file>x.png</file>',
        '    </qresource>', '    <qresource prefix="/a">', '        <file>x.png</file>', '    </qresource>', '</RCC>');
    eq('an established duplicate does not block an unrelated edit', qrc.editQrc(established,
        { kind: 'addFiles', group: 0, files: ['z.png'] }).text, lines('<RCC>',
        '    <qresource prefix="/a">', '        <file>x.png</file>', '        <file>z.png</file>',
        '    </qresource>', '    <qresource prefix="/a">', '        <file>x.png</file>', '    </qresource>', '</RCC>'));
    eq('an established duplicate can be given a language', qrc.readQrc(qrc.editQrc(established,
        { kind: 'editGroup', group: 1, prefix: '/a', lang: 'de' }).text).groups[1].lang, 'de');
    eq('an established duplicate can be moved to another prefix', qrc.readQrc(qrc.editQrc(established,
        { kind: 'editGroup', group: 1, prefix: '/b', lang: '' }).text).groups[1].prefix, '/b');
}

// --------------------------------------------------------------------- editAlias

console.log('Editing an alias');
{
    const aliased = qrc.editQrc(form, { kind: 'editAlias', group: 0, file: 1, alias: 'help.png' });
    eq('the alias attribute is added to the file entry', aliased.text,
        form.replace('<file>images/help.png</file>', '<file alias="help.png">images/help.png</file>'));
    eq('the runtime path follows the alias', qrc.readQrc(aliased.text).groups[0].files[1].resource, ':/app/help.png');
    eq('the file path is untouched', qrc.readQrc(aliased.text).groups[0].files[1].file, 'images/help.png');
    eq('an empty alias removes the attribute', qrc.editQrc(aliased.text,
        { kind: 'editAlias', group: 0, file: 1, alias: '' }).text, form);
    eq('an unchanged alias is a no-op', qrc.editQrc(form,
        { kind: 'editAlias', group: 0, file: 1, alias: 'images/help.png' }).text, form);
    eq('the alias of a file without one can be reset to itself', qrc.editQrc(form,
        { kind: 'editAlias', group: 0, file: 1, alias: '' }).text, form);

    const quoted = qrc.editQrc(form, { kind: 'editAlias', group: 0, file: 1, alias: 'a"b.png' });
    ok('a quote in the alias is escaped', quoted.text.includes('<file alias="a&quot;b.png">'));
    eq('the escaped alias reads back', qrc.readQrc(quoted.text).groups[0].files[1].alias, 'a"b.png');

    const twice = qrc.editQrc(qrc.editQrc(form, { kind: 'editAlias', group: 0, file: 0, alias: 'x.png' }).text,
        { kind: 'editAlias', group: 0, file: 0, alias: 'x.png' });
    eq('a repeated alias edit does not grow the file', twice.text.length,
        qrc.editQrc(form, { kind: 'editAlias', group: 0, file: 0, alias: 'x.png' }).text.length);

    ok('a stale file index is refused', /refresh/.test(qrc.editQrc(form,
        { kind: 'editAlias', group: 0, file: 9, alias: 'x.png' }).error));
    ok('a stale group index is refused', /refresh/.test(qrc.editQrc(form,
        { kind: 'editAlias', group: 9, file: 0, alias: 'x.png' }).error));
    ok('an alias may not collide inside the group', /already exists/.test(qrc.editQrc(form,
        { kind: 'editAlias', group: 0, file: 1, alias: 'logo.png' }).error));
    ok('an alias in another language may collide', !!qrc.editQrc(form,
        { kind: 'editAlias', group: 1, file: 0, alias: 'logo_fr.png' }).text);
}

// ------------------------------------------------------------------- removeFiles

console.log('Removing files');
{
    eq('the exact line is removed', qrc.editQrc(form, { kind: 'removeFiles', group: 0, files: [0] }).text,
        form.replace('        <file alias="logo.png">images/logo.png</file>\n', ''));
    eq('several files are removed at once', qrc.readQrc(qrc.editQrc(form,
        { kind: 'removeFiles', group: 0, files: [0, 1] }).text).groups[0].files, []);
    eq('an empty index list is a no-op', qrc.editQrc(form, { kind: 'removeFiles', group: 0, files: [] }).text, form);
    eq('a repeated index removes the line once', qrc.editQrc(form,
        { kind: 'removeFiles', group: 0, files: [0, 0] }).text,
    form.replace('        <file alias="logo.png">images/logo.png</file>\n', ''));
    ok('a stale file index is refused', /refresh/.test(qrc.editQrc(form,
        { kind: 'removeFiles', group: 0, files: [4] }).error));
    eq('CRLF is preserved when a file is removed', qrc.editQrc(crlf(form),
        { kind: 'removeFiles', group: 0, files: [1] }).text,
    crlf(form.replace('        <file>images/help.png</file>\n', '')));
    ok('removing a file keeps the rest of the file intact', qrc.editQrc(form,
        { kind: 'removeFiles', group: 0, files: [0] }).text.includes('    <qresource prefix="/app" lang="fr">'));
}

// ---------------------------------------------------------------- removedQrcPaths

console.log('Paths that disappear');
{
    const withoutFirst = qrc.editQrc(form, { kind: 'removeGroup', group: 0 }).text;
    eq('a path that survives in another language is not reported',
        qrc.removedQrcPaths(form, withoutFirst), [':/app/images/help.png']);
    eq('removing only the localized group does not remove the shared path',
        qrc.removedQrcPaths(form, qrc.editQrc(form, { kind: 'removeGroup', group: 1 }).text), []);
    eq('a path gone from every language is reported once',
        qrc.removedQrcPaths(form, qrc.editQrc(withoutFirst, { kind: 'removeGroup', group: 0 }).text),
        [':/app/logo.png', ':/app/images/help.png']);
    eq('removing everything reports both paths in document order',
        qrc.removedQrcPaths(form, '<RCC/>'), [':/app/logo.png', ':/app/images/help.png']);
    eq('an unchanged file reports nothing', qrc.removedQrcPaths(form, form), []);
    eq('an unreadable result claims nothing', qrc.removedQrcPaths(form, 'broken'), []);
    eq('an unreadable source claims nothing', qrc.removedQrcPaths('broken', form), []);
    eq('an alias change keeps the old path reportable', qrc.removedQrcPaths(form,
        qrc.editQrc(form, { kind: 'editAlias', group: 0, file: 1, alias: 'other.png' }).text),
    [':/app/images/help.png']);
}

// ---------------------------------------------------------- findResourceReferences

console.log('Finding resource references');
{
    const qss = lines(
        'QPushButton#ok { image: url(:/app/logo.png); }',
        'QLabel { background-image: url(":/app/help.png"); }',
    );
    eq('QSS urls are found', qrc.findResourceReferences(qss, [':/app/logo.png', ':/app/help.png']),
        [':/app/logo.png', ':/app/help.png']);
    eq('the input order is kept', qrc.findResourceReferences(qss, [':/app/help.png', ':/app/logo.png']),
        [':/app/help.png', ':/app/logo.png']);
    eq('an unreferenced path is not reported', qrc.findResourceReferences(qss, [':/app/missing.png']), []);
    eq('a repeated path is reported once', qrc.findResourceReferences(qss, [':/app/logo.png', ':/app/logo.png']),
        [':/app/logo.png']);
    eq('a qrc: url is found', qrc.findResourceReferences(
        '<ui><resources><include location="qrc:/app/logo.png"/></resources></ui>', [':/app/logo.png']),
    [':/app/logo.png']);
    eq('a path given with the qrc: scheme is matched and returned as given', qrc.findResourceReferences(
        qss, ['qrc:/app/logo.png']), ['qrc:/app/logo.png']);
    eq('a .ui string property is found', qrc.findResourceReferences(
        '<property name="text"><string>:/app/logo.png</string></property>', [':/app/logo.png']),
    [':/app/logo.png']);

    // No substring matches: a longer name, a longer path or a foreign scheme is not a reference.
    eq('a longer file name is not a reference', qrc.findResourceReferences('url(:/app/logo.png.bak)',
        [':/app/logo.png']), []);
    eq('a longer file name is not a reference (2)', qrc.findResourceReferences('url(:/app/logo.pngx)',
        [':/app/logo.png']), []);
    eq('a deeper resource is not a reference to its path prefix', qrc.findResourceReferences('url(:/app/ui/a.png)',
        [':/app/ui']), []);
    eq('a path prefix is not a reference', qrc.findResourceReferences('url(:/app/logo.png)',
        [':/app/log']), []);
    eq('a foreign scheme is not a reference', qrc.findResourceReferences('url(myqrc:/app/logo.png)',
        [':/app/logo.png']), []);
    eq('a path of another directory is not a reference', qrc.findResourceReferences('url(:/app/sub/logo.png)',
        [':/app/logo.png']), []);
    eq('a bare relative path is not a reference', qrc.findResourceReferences('url(images/logo.png)',
        [':/app/logo.png']), []);

    // XML entities in the source are decoded before matching.
    eq('an escaped ampersand is decoded', qrc.findResourceReferences('<pixmap>:/img/a&amp;b.png</pixmap>',
        [':/img/a&b.png']), [':/img/a&b.png']);
    eq('a numeric entity is decoded', qrc.findResourceReferences('<pixmap>:/img/a&#38;b.png</pixmap>',
        [':/img/a&b.png']), [':/img/a&b.png']);
    eq('an entity in an attribute is decoded', qrc.findResourceReferences(
        '<pixmap resource=":/img/a&amp;b.png"/>', [':/img/a&b.png']), [':/img/a&b.png']);
    eq('an escaped quote is decoded', qrc.findResourceReferences('url(&quot;:/app/logo.png&quot;)',
        [':/app/logo.png']), [':/app/logo.png']);
    eq('an unknown entity is left alone', qrc.findResourceReferences('url(:/app/a&nbsp;b.png)',
        [':/app/a b.png']), []);

    eq('no paths means no work', qrc.findResourceReferences(qss, []), []);
    eq('an empty source reports nothing', qrc.findResourceReferences('', [':/app/logo.png']), []);
}

console.log('');
if (failures) {
    console.log(`x ${failures} failed`);
    process.exit(1);
}
console.log('ok');
