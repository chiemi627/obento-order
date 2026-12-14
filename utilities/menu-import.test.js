const test = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');
const { parseMenuWorkbook, emfTextLines, guessWeekDates, makeFigureMenuCsv } = require('./menu-import');

function extTextOutW(text, y = 20) {
  const textBytes = Buffer.from(text, 'utf16le');
  const stringOffset = 76;
  const size = stringOffset + textBytes.length + (textBytes.length % 4);
  const record = Buffer.alloc(size);
  record.writeUInt32LE(84, 0);
  record.writeUInt32LE(size, 4);
  record.writeInt32LE(10, 36);
  record.writeInt32LE(y, 40);
  record.writeUInt32LE(text.length, 44);
  record.writeUInt32LE(stringOffset, 48);
  textBytes.copy(record, stringOffset);
  const end = Buffer.alloc(8);
  end.writeUInt32LE(14, 0);
  end.writeUInt32LE(8, 4);
  return Buffer.concat([record, end]);
}

function emfWithLines(lines) {
  const records = lines.map((line, index) => extTextOutW(line, 20 + index * 20).subarray(0, -8));
  const end = Buffer.alloc(8);
  end.writeUInt32LE(14, 0);
  end.writeUInt32LE(8, 4);
  return Buffer.concat([...records, end]);
}

function extTextOutA(text, y = 20) {
  const textBytes = Buffer.from(text, 'ascii');
  const stringOffset = 76;
  const size = stringOffset + textBytes.length + ((4 - textBytes.length % 4) % 4);
  const record = Buffer.alloc(size);
  record.writeUInt32LE(83, 0);
  record.writeUInt32LE(size, 4);
  record.writeInt32LE(10, 36);
  record.writeInt32LE(y, 40);
  record.writeUInt32LE(textBytes.length, 44);
  record.writeUInt32LE(stringOffset, 48);
  textBytes.copy(record, stringOffset);
  const end = Buffer.alloc(8);
  end.writeUInt32LE(14, 0);
  end.writeUInt32LE(8, 4);
  return Buffer.concat([record, end]);
}

function emfPlusDrawString(text) {
  const textBytes = Buffer.from(text, 'utf16le');
  const dataSize = 12 + textBytes.length + 16;
  const plusSize = 12 + dataSize;
  const plusRecord = Buffer.alloc(plusSize);
  plusRecord.writeUInt16LE(0x401c, 0);
  plusRecord.writeUInt32LE(plusSize, 4);
  plusRecord.writeUInt32LE(dataSize, 8);
  plusRecord.writeUInt32LE(text.length, 20);
  textBytes.copy(plusRecord, 24);
  const commentData = Buffer.alloc(12 + plusRecord.length);
  commentData.writeUInt32LE(0x2b464d45, 0);
  commentData.writeUInt32LE(0x00010000, 4);
  plusRecord.copy(commentData, 12);
  const comment = Buffer.alloc(12 + commentData.length);
  comment.writeUInt32LE(70, 0);
  comment.writeUInt32LE(comment.length, 4);
  comment.writeUInt32LE(commentData.length, 8);
  commentData.copy(comment, 12);
  const end = Buffer.alloc(8);
  end.writeUInt32LE(14, 0);
  end.writeUInt32LE(8, 4);
  return Buffer.concat([comment, end]);
}

test('extracts EMR_EXTTEXTOUTW text from UTF-16LE', () => {
  const emf = extTextOutW('カツカレー ¥700');
  assert.deepEqual(emfTextLines(emf), ['カツカレー ¥700']);
});

test('extracts EMR_EXTTEXTOUTA and EMF+ DrawString text', () => {
  assert.deepEqual(emfTextLines(extTextOutA('HELLO')), ['HELLO']);
  assert.deepEqual(emfTextLines(emfPlusDrawString('弁当')), ['弁当']);
});

test('uses drawing position to infer weekday and excludes phonetic runs', async () => {
  const zip = new JSZip();
  zip.file('xl/sharedStrings.xml', `<?xml version="1.0"?><sst><si><r><t>月</t></r><rPh sb="0" eb="1"><t>ゲツ</t></rPh></si><si><t>火</t></si><si><t>水</t></si><si><t>木</t></si><si><t>金</t></si></sst>`);
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="B1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c><c r="D1" t="s"><v>2</v></c><c r="E1" t="s"><v>3</v></c><c r="F1" t="s"><v>4</v></c></row></sheetData><drawing r:id="rId1"/></worksheet>`);
  zip.file('xl/worksheets/_rels/sheet1.xml.rels', `<Relationships><Relationship Id="rId1" Target="../drawings/drawing1.xml" Type="drawing"/></Relationships>`);
  zip.file('xl/drawings/drawing1.xml', `<xdr:wsDr><xdr:twoCellAnchor><xdr:from><xdr:col>2</xdr:col><xdr:row>1</xdr:row></xdr:from><xdr:pic><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic></xdr:twoCellAnchor></xdr:wsDr>`);
  zip.file('xl/drawings/_rels/drawing1.xml.rels', `<Relationships><Relationship Id="rId1" Target="../media/image1.emf" Type="image"/></Relationships>`);
  zip.file('xl/media/image1.emf', emfWithLines([
    '・カツカレー(80g)(月・水・金)550円',
    '・唐揚げ弁当(火・木)700円',
  ]));

  const parsed = await parseMenuWorkbook(await zip.generateAsync({ type: 'nodebuffer' }), {
    referenceDate: '2026-12-14',
  });
  assert.equal(parsed.contentKind, '画像（EMF文字あり）');
  assert.match(parsed.rawText, /図（火）: ・カツカレー/);
  assert.match(parsed.menuCsv, /カツカレー80g,,月水金,550/);
  assert.match(parsed.menuCsv, /唐揚げ弁当,,火木,700/);
  assert.doesNotMatch(parsed.rawText, /ゲツ/);
  const debug = JSON.parse(parsed.debugInfo);
  assert.equal(debug.figures[0].weekday, '火');
  assert.ok(debug.archiveFiles.includes('xl/media/image1.emf'));
});

test('ignores dates on holiday lines and honors mail-date fallback', () => {
  assert.deepEqual(
    guessWeekDates('12月29日～１月４日までお休みになります。', '2026-12-14'),
    { startDate: '2026-12-14', endDate: '2026-12-18' },
  );
  assert.deepEqual(
    guessWeekDates('', '2026-12-14', '2026-12-14'),
    { startDate: '2026-12-21', endDate: '2026-12-25' },
  );
  assert.deepEqual(
    guessWeekDates('', '2026-12-15'),
    { startDate: '2026-12-21', endDate: '2026-12-25' },
  );
  assert.deepEqual(
    guessWeekDates('12月16日まで営業', '2026-12-14'),
    { startDate: '2026-12-14', endDate: '2026-12-18' },
  );
  assert.deepEqual(
    guessWeekDates('12／14～12／18', '2026-12-14'),
    { startDate: '2026-12-14', endDate: '2026-12-18' },
  );
  assert.deepEqual(
    guessWeekDates('12／30～1／4', '2026-12-14'),
    { startDate: '2026-12-30', endDate: '2027-01-04' },
  );
});

test('builds menu rows from the real multi-line figure format', () => {
  const menuCsv = makeFigureMenuCsv([
    { weekday: '', text: 'エフアイ\n営業所／茨城県土浦市' },
    { weekday: '', text: '日替弁当550円\n12／14～12／18' },
    {
      weekday: '火',
      text: [
        '・チキンカツカレー(80g)(火・木)550円',
        '・チキンカツカレー(120g)(火・木)700円',
        '・酢豚弁当(火・木)700円',
        '・あんかけ焼きそば(火・木)700円',
        '・ロコモコ丼(火・木)700円',
        '(エビフライ、ハンバーグ、目玉焼き,',
        '青味)',
        '・ジャンボとんかつ弁当(220g)900円',
        '(焼芋付)(火・木)',
      ].join('\n'),
    },
    {
      weekday: '月',
      text: [
        '・カツカレー(80g)(月・水・金)550円',
        '・カツカレー(120g)(月・水・金)700円',
        '・唐揚げ弁当(月・水・金)700円',
        '(玉子入りタルタルソースがけ)',
        '・和風きのこスパゲティ―(月・水・金)700円',
        '(唐揚げ、ポテト、ブロッコリー付)',
        '・かつ丼(80g)(月・水・金)700円',
        '・かつ丼(120g)(月・水・金)800円',
        '・エビチリ弁当(焼芋付)800円',
        '(月・水・金)',
        '※1サイズ大きめのエビに変更,',
        '５尾入りになります。',
      ].join('\n'),
    },
    ...Array.from({ length: 10 }, (_, index) => ({
      weekday: index % 2 ? '火' : '月',
      text: '・日替弁当のおかず名',
    })),
  ]);

  assert.equal(menuCsv.split('\n').length - 1, 14);
  assert.match(menuCsv, /^カツカレー80g,,月水金,550$/m);
  assert.match(menuCsv, /^かつ丼120g,,月水金,800$/m);
  assert.match(menuCsv, /^和風きのこスパゲティー,唐揚げ、ポテト、ブロッコリー付,月水金,700$/m);
  assert.match(menuCsv, /^ジャンボとんかつ弁当220g,焼芋付,火木,900$/m);
  assert.match(menuCsv, /^唐揚げ弁当,玉子入りタルタルソースがけ,月水金,700$/m);
  assert.match(menuCsv, /^ロコモコ丼,エビフライ、ハンバーグ、目玉焼き、 青味,火木,700$/m);
  assert.match(menuCsv, /^エビチリ弁当,焼芋付 ※1サイズ大きめのエビに変更、 ５尾入りになります。,月水金,800$/m);
  assert.match(menuCsv, /^日替弁当,,月火水木金,550$/m);
  assert.doesNotMatch(menuCsv, /日替弁当のおかず名|エフアイ/);
});

test('accepts a price on the next line of a menu item', () => {
  const menuCsv = makeFigureMenuCsv([{
    weekday: '',
    text: '・テスト弁当(120g)(月・火)\n600円\n(副菜付き)',
  }]);
  assert.match(menuCsv, /^テスト弁当120g,副菜付き,月火,600$/m);
});
