'use strict';
// Exercise the same selection, edit, undo and reset messages as the webview, then reload with real Qt.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const xml = require('../out/uiXml');
module.exports = async function verifyPropertyEditors({ openUi, storageDir, docTexts }) {
    const fixture = path.join(storageDir, 'InspectorRoundTrip.ui');
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'PropertyEditors.ui'), fixture);
    const view = await openUi(fixture);
    try {
        const last = (type) => view._msgs.findLast((m) => m.type === type);
        const widgets = last('render').payload.widgets;
        const first = widgets.find((w) => w.name === 'first').path, second = widgets.find((w) => w.name === 'second').path;
        const rows = async (p) => {
            await view._receive({type:'select',path:p});
            return last('select').payload.props;
        };
        // render() is serialized: a refresh while a render is busy only queues and returns early,
        // so the rows read right after it can still be the previous run state. Trigger the reload
        // and poll (bounded) for the value Qt reports instead of reading it once.
        const rowsAfterReload = async (p,parent,field,expected) => {
            await view._receive({type:'refresh'});
            let found;
            for (let i=0;i<200;i++) {
                found = (await rows(p)).find(r=>r.parent===parent && r.field===field);
                if (found?.value===expected) { break; }
                await new Promise((r)=>setTimeout(r,25));
            }
            return found?.value;
        };
        const edit = async (p,row,value) => {
            assert.ok(row?.editable, row?.name);
            await view._receive({type:'setProp',path:p,prop:row.prop ?? row.name,field:row.field,kind:row.kind,value});
        };
        const source = () => docTexts.get(fixture) ?? fs.readFileSync(fixture,'utf8');
        const prop = (name,key) => xml.indexUi(xml.parseXml(source()),source()).widgets.get(name)[0].props.get(key);
        await view._receive({type:'openPalette',path:second,prop:'palette'});
        const palette = last('paletteDialog');
        assert.equal(palette.value,'');
        assert.deepEqual(palette.defaults.active.ButtonText.color,{r:17,g:34,b:51,a:255});
        assert.deepEqual(palette.inherited.disabled.ButtonText.color,{r:119,g:119,b:119,a:128});
        const custom = '<palette><active><colorrole role="Text"><brush brushstyle="SolidPattern"><color alpha="128"><red>1</red><green>2</green><blue>3</blue></color></brush></colorrole></active></palette>';
        await view._receive({type:'savePalette',token:palette.token,value:custom,close:false});
        assert.equal(last('paletteSaved').ok,true); assert.equal(prop('second','palette').rawValue,custom);
        await view._receive({type:'savePalette',token:palette.token,value:'',close:true});
        assert.equal(prop('second','palette'),undefined);
        const initial = await rows(first);
        for (const key of ['toolTip', 'whatsThis', 'statusTip']) {
            const row = initial.find(r => r.name === key);
            assert.equal(!!row.multiline, false);
            assert.equal(row.editor === 'richTip', key !== 'statusTip');
        }
        await edit(first, initial.find(r => r.name === 'toolTip.extracomment'), 'Keep this');
        await view._receive({type:'openRichTip',path:first,prop:'toolTip'});
        const tip = last('richTipDialog');
        const rich = '<p>Line 1<br/><b>Line 2</b></p>';
        await view._receive({type:'saveRichTip',token:tip.token,value:rich});
        assert.equal(last('richTipSaved').ok,true);
        assert.equal(prop('first','toolTip').value,rich);
        assert.equal(prop('first','toolTip').node.children[0].attrs.extracomment,'Keep this');
        const cursor = initial.find(r=>r.name==='cursor');
        assert.equal(cursor.value,'PointingHandCursor'); assert.ok(cursor.options.includes('WaitCursor'));
        await edit(first,cursor,'WaitCursor'); assert.equal(prop('first','cursor').node.children[0].text,'WaitCursor');
        const inherited = await rows(second);
        const language = inherited.find(r=>r.parent==='locale' && r.field==='language');
        const country = inherited.find(r=>r.parent==='locale' && r.field==='country');
        assert.equal(language.value,'German'); assert.ok(language.options.includes('English'));
        assert.equal(country.value,'Germany'); assert.ok(country.options.includes('Austria')); assert.ok(!country.options.includes('UnitedStates'));
        await edit(second,country,'Austria');
        assert.deepEqual({...prop('second','locale').node.children[0].attrs},{language:'German',country:'Austria'});
        assert.equal(await rowsAfterReload(second,'locale','country','Austria'),'Austria');
        await view._receive({type:'resetProp',path:second,name:'locale'});
        assert.equal(prop('second','locale'),undefined);
        assert.equal(await rowsAfterReload(second,'locale','country','Germany'),'Germany');
        assert.ok(source().includes('<stringlist notr="true">'));
        const flagsWidget = widgets.find(w => w.name === 'flagsLabel').path;
        const flagRows = await rows(flagsWidget);
        await edit(flagsWidget,flagRows.find(r=>r.field==='Qt::LinksAccessibleByKeyboard'),'true');
        assert.ok(prop('flagsLabel','textInteractionFlags').value.includes('Qt::LinksAccessibleByMouse'));
        assert.ok(prop('flagsLabel','textInteractionFlags').value.includes('Qt::LinksAccessibleByKeyboard'));
        const firstRows = await rows(first);
        assert.ok(firstRows.find(r=>r.name==='font.family').options.length > 0);
        assert.equal(firstRows.find(r=>r.name==='shortcut').editor,'keySequence');
        await edit(first,firstRows.find(r=>r.name==='text.extracomment'),'A "quoted" & useful hint');
        assert.deepEqual({...prop('first','text').node.children[0].attrs},{comment:'action',extracomment:'A "quoted" & useful hint'});
        console.log('Native property inspector: cursor edit, inherited locale choices, country edit, reload and reset passed');
    } finally { view.dispose(); }
};
