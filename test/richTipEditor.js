'use strict';
// The pure half of the rich tooltip dialog: address and style allowlists, escaping and the
// Qt written form. No DOM is needed (media/richTipEditor.js exports util for exactly this).
const assert = require('node:assert/strict');
const { util } = require('../media/richTipEditor');
const { safeHref, sanitizeStyle, escapeText, escapeAttr, sanitizeTree, serializeDoc, serializeNode, textParagraphs } = util;
const write = (nodes) => serializeDoc(Array.isArray(nodes) ? nodes : [nodes]);
const mk = (tag) => ({ tag, attrs: {}, kids: [] });

// addresses: listed schemes and relative paths survive, anything that can run or load is empty
for (const ok of ['http://a.example/x', 'https://a.example/x?y=1#z', 'mailto:a@b.c', 'tel:+123', 'qrc:/img.png', 'help:page', 'docs/x.html', ':/x.png']) {
    assert.equal(safeHref(ok), ok, ok);
}
for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html;base64,AA', 'file:///etc/passwd', 'vbscript:x', 'http://a b', 'http://a\tb', '']) {
    assert.equal(safeHref(bad), '', bad);
}
// style: listed properties with plain values only, url()/expression()/quotes/backslash gone
assert.equal(sanitizeStyle('color: red; font-weight:bold; margin: 5px'), 'color:red; font-weight:bold; margin:5px');
assert.equal(sanitizeStyle('color:red; background:url(http://a/x.png)'), 'color:red');
for (const bad of ['background:url(x.png)', 'width:expression(alert(1))', 'color:red\\', 'x:y', 'color:', '@import:x']) {
    assert.equal(sanitizeStyle(bad), '', bad);
}
// escaping of text and attribute values
assert.equal(escapeText('a < b & c > d \u00a0'), 'a &lt; b &amp; c &gt; d &nbsp;');
assert.equal(escapeAttr('p?a=1&b=2"x'), 'p?a=1&amp;b=2&quot;x');
// a written node keeps only the safe part of its attributes
assert.equal(write({ tag: 'span', attrs: { style: 'color:red; background:url(evil.png)' }, kids: [] }),
    '<html><head/><body><span style="color:red"/></body></html>');
assert.equal(write({ tag: 'a', attrs: { href: 'http://x/?a=1&b=2' }, kids: [{ tag: '#text', text: 'go' }] }),
    '<html><head/><body><a href="http://x/?a=1&amp;b=2">go</a></body></html>');
const brOut = []; serializeNode({ tag: 'br' }, brOut); assert.equal(brOut.join(''), '<br/>');
// text into the Qt document form: one line, "<p/>" when empty, markup stays text
assert.deepEqual(textParagraphs('one\ntwo', mk).map((p) => p.__text), ['one', 'two']);
assert.equal(write(textParagraphs('a\nb\r\nc', mk)), '<html><head/><body><p>a</p><p>b</p><p>c</p></body></html>');
assert.equal(write(sanitizeTree('').kids), '<html><head/><body><p/></body></html>');
const escaped = write(sanitizeTree('Tip <b>bold</b> & <script>alert(1)</script>').kids);
assert.equal(escaped, '<html><head/><body><p>Tip &lt;b&gt;bold&lt;/b&gt; &amp; &lt;script&gt;alert(1)&lt;/script&gt;</p></body></html>');
console.log('richTipEditor: ok');
