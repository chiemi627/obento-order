const CFB = require('cfb');
const JSZip = require('jszip');
const WordExtractor = require('word-extractor');
const { XMLParser } = require('fast-xml-parser');

const xmlParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  processEntities: true,
});

function nodeName(node) {
  return Object.keys(node || {}).find((key) => key !== ':@' && key !== '#text') || '';
}

function childrenOf(node) {
  const name = nodeName(node);
  return name ? node[name] || [] : [];
}

function findNode(nodes, suffix) {
  for (const node of nodes || []) {
    const name = nodeName(node);
    if (name.endsWith(suffix)) return node;
    const found = findNode(childrenOf(node), suffix);
    if (found) return found;
  }
  return null;
}

function collectText(nodes) {
  let text = '';
  for (const node of nodes || []) {
    const name = nodeName(node);
    if (name.endsWith(':t') || name === 't') {
      text += (node[name] || []).map((part) => part['#text'] || '').join('');
    } else if (name.endsWith(':tab')) {
      text += '\t';
    } else if (name.endsWith(':br') || name.endsWith(':cr')) {
      text += '\n';
    } else {
      text += collectText(childrenOf(node));
    }
  }
  return text;
}

function extractDocumentXml(xml) {
  const parsed = xmlParser.parse(xml);
  const body = findNode(parsed, ':body') || findNode(parsed, 'body');
  if (!body) return { text: '', tables: [] };

  const paragraphs = [];
  const tables = [];
  for (const node of childrenOf(body)) {
    const name = nodeName(node);
    if (name.endsWith(':tbl')) {
      const rows = [];
      for (const row of childrenOf(node).filter((item) => nodeName(item).endsWith(':tr'))) {
        const cells = childrenOf(row)
          .filter((item) => nodeName(item).endsWith(':tc'))
          .map((cell) => collectText(childrenOf(cell)).replace(/\s+/g, ' ').trim());
        rows.push(cells);
      }
      if (rows.length) {
        tables.push(rows);
        paragraphs.push(rows.map((row) => row.join(' | ')).join('\n'));
      }
    } else if (name.endsWith(':p')) {
      const paragraph = collectText(childrenOf(node)).trim();
      if (paragraph) paragraphs.push(paragraph);
    }
  }
  return { text: paragraphs.join('\n'), tables };
}

function decodeSharedString(xml) {
  try {
    return collectText(xmlParser.parse(`<root>${xml}</root>`)).trim();
  } catch {
    return xml.replace(/<[^>]*>/g, '');
  }
}

function excelColumnIndex(cellRef) {
  const letters = (cellRef.match(/^[A-Z]+/i) || ['A'])[0].toUpperCase();
  let value = 0;
  for (const letter of letters) value = value * 26 + letter.charCodeAt(0) - 64;
  return value - 1;
}

async function extractWorkbookText(zip) {
  let sharedStrings = [];
  const stringsFile = zip.file('xl/sharedStrings.xml');
  if (stringsFile) {
    const xml = await stringsFile.async('string');
    sharedStrings = [...xml.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)]
      .map((match) => decodeSharedString(match[1]));
  }

  const sheetNames = Object.keys(zip.files)
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
    .sort();
  const lines = [];
  for (const name of sheetNames) {
    const xml = await zip.file(name).async('string');
    for (const rowMatch of xml.matchAll(/<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g)) {
      const rowXml = rowMatch[1];
      const cells = [];
      for (const cellMatch of rowXml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attributes = cellMatch[1];
        const inner = cellMatch[2] || '';
        const ref = (attributes.match(/\br="([^"]+)"/) || [])[1] || `A${cells.length + 1}`;
        const type = (attributes.match(/\bt="([^"]+)"/) || [])[1] || '';
        const rawValue = (inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/) || [])[1];
        let value = '';
        if (type === 's' && rawValue != null) value = sharedStrings[Number(rawValue)] || '';
        else if (type === 'inlineStr') value = decodeSharedString(inner);
        else if (rawValue != null) value = decodeSharedString(`<t>${rawValue}</t>`);
        const index = excelColumnIndex(ref);
        cells[index] = value;
      }
      if (cells.some((cell) => cell && cell.trim())) {
        lines.push(cells.map((cell) => (cell || '').trim()).join(' | ').replace(/\s*\|\s*$/, ''));
      }
    }
  }
  return lines;
}

function imageMimeType(name) {
  const extension = name.split('.').pop().toLowerCase();
  return {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    emf: 'image/emf',
  }[extension];
}

async function addZipImages(zip, images) {
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir || !/(?:^|\/)(?:media\/|image\d*\.)/i.test(name)) continue;
    const mime = imageMimeType(name);
    if (!mime) continue;
    const bytes = await entry.async('nodebuffer');
    images.push(`data:${mime};base64,${bytes.toString('base64')}`);
  }
}

function bufferLooksLikeZip(buffer) {
  return buffer && buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b;
}

function packageStreamAsZip(buffer) {
  if (bufferLooksLikeZip(buffer)) return buffer;
  const zipOffset = buffer.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  return zipOffset >= 0 ? buffer.subarray(zipOffset) : null;
}

function guessWeekDates(rawText, now = new Date()) {
  const dates = [...rawText.matchAll(/(\d{1,2})月\s*(\d{1,2})日/g)];
  if (!dates.length) return { startDate: '', endDate: '' };

  const todayParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now).reduce((acc, part) => {
    if (part.type !== 'literal') acc[part.type] = Number(part.value);
    return acc;
  }, {});
  const today = Date.UTC(todayParts.year, todayParts.month - 1, todayParts.day);
  const candidates = dates.map((match) => {
    const month = Number(match[1]);
    const day = Number(match[2]);
    let year = todayParts.year;
    let target = Date.UTC(year, month - 1, day);
    if (target < today) {
      year += 1;
      target = Date.UTC(year, month - 1, day);
    }
    return target;
  }).filter((stamp) => !Number.isNaN(stamp)).sort((a, b) => a - b);

  if (!candidates.length) return { startDate: '', endDate: '' };
  const date = new Date(candidates[0]);
  const monday = new Date(date);
  const weekday = monday.getUTCDay();
  monday.setUTCDate(monday.getUTCDate() - ((weekday + 6) % 7));
  const friday = new Date(monday);
  friday.setUTCDate(friday.getUTCDate() + 4);
  const toIsoDate = (value) => value.toISOString().slice(0, 10);
  return { startDate: toIsoDate(monday), endDate: toIsoDate(friday) };
}

function parseWeekdays(text) {
  const normalized = text.trim()
    .replace(/曜日/g, '')
    .replace(/曜/g, '')
    .replace(/[〜～−\-・、,，\s]/g, '');
  return /^[月火水木金]+$/.test(normalized) ? [...new Set(normalized)] : [];
}

function getPrice(text) {
  const match = text.match(/(?:[¥￥]\s*)?(\d{2,4})\s*円?/);
  return match ? Number(match[1]) : '';
}

function cleanMenuName(text) {
  return text
    .replace(/(?:[¥￥]\s*)?\d{2,4}\s*円?/g, '')
    .replace(/[○〇◯✓✔●◎・|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isHeaderOrNote(text) {
  return !text || /今週のメニュー|メニュー|大盛|料金|注意|月曜|火曜|水曜|木曜|金曜|販売曜日|価格|お?弁当名/.test(text);
}

function makeMenuCsv(text, tables) {
  const header = 'お弁当名,オプション,販売曜日（区切らない）,価格';
  const items = new Map();
  const addItem = (name, description, days, price) => {
    name = cleanMenuName(name);
    if (!name || isHeaderOrNote(name)) return;
    const key = `${name}\u0000${description}\u0000${price}`;
    const item = items.get(key) || { name, description: description || '', days: new Set(), price };
    for (const day of days) item.days.add(day);
    items.set(key, item);
  };

  for (const table of tables) {
    if (!table.length) continue;
    const headerCells = table.find((row) => row.some((cell) => parseWeekdays(cell).length === 1)) || [];
    const dayColumns = new Map();
    headerCells.forEach((cell, index) => {
      const days = parseWeekdays(cell);
      if (days.length === 1) dayColumns.set(index, days[0]);
    });

    for (const row of table) {
      const rowText = row.join(' ');
      if (isHeaderOrNote(rowText)) continue;
      const dayCellEntries = [];
      for (const [index, day] of dayColumns) {
        const cell = row[index] || '';
        if (!cell) continue;
        if (/^(?:○|〇|◯|✓|✔|●|◎|有|1|×|x)$/i.test(cell.trim())) continue;
        if (isHeaderOrNote(cell)) continue;
        const price = getPrice(cell) || getPrice(row.join(' '));
        dayCellEntries.push({ cell, day, price });
      }

      if (dayCellEntries.length) {
        for (const entry of dayCellEntries) {
          addItem(entry.cell, '', [entry.day], entry.price);
        }
        continue;
      }

      const markedDays = [...dayColumns].flatMap(([index, day]) =>
        /^(?:○|〇|◯|✓|✔|●|◎|有|1)$/i.test((row[index] || '').trim()) ? [day] : []
      );
      const nameCandidates = row.map((cell, index) => ({ cell, index })).filter(({ cell, index }) => {
        const trimmed = cell.trim();
        return trimmed && !dayColumns.has(index) &&
          !parseWeekdays(trimmed).length &&
          !/^(?:○|〇|◯|✓|✔|●|◎|有|1|×|x)$/i.test(trimmed);
      }).map(({ cell }) => cell);
      const price = getPrice(row.join(' '));
      const days = markedDays.length ? markedDays : [...new Set(row.flatMap(parseWeekdays))];
      const candidates = nameCandidates.filter((cell) => !isHeaderOrNote(cell));
      const name = candidates.find((cell) => !getPrice(cell)) || candidates[0] || '';
      const description = candidates.filter((cell) => cell !== name && !getPrice(cell)).join(' ');
      if (name) addItem(name, description, days, price);
    }
  }

  if (!items.size) {
    for (const line of text.split(/\r?\n/)) {
      const cells = line.split(/\s*\|\s*|\t|,/).map((cell) => cell.trim()).filter(Boolean);
      const price = getPrice(line);
      const name = cells.find((cell) => !getPrice(cell) && !isHeaderOrNote(cell));
      const days = [...new Set(cells.flatMap(parseWeekdays))];
      if (name && (price || days.length)) addItem(name, '', days, price);
    }
  }
  const rows = [...items.values()].map((item) =>
    [item.name, item.description, [...item.days].join(''), item.price].join(',')
  );
  return [header, ...rows].join('\n');
}

async function parseMenuWorkbook(buffer, now = new Date()) {
  const zip = await JSZip.loadAsync(buffer);
  const images = [];
  const tables = [];
  const textParts = [];
  let foundEmbeddedKind = '';
  let hasEmbeddedText = false;

  const workbookLines = await extractWorkbookText(zip);
  if (workbookLines.length) textParts.push(workbookLines.join('\n'));
  await addZipImages(zip, images);

  const embeddedFiles = Object.keys(zip.files)
    .filter((name) => /^xl\/embeddings\/[^/]+$/i.test(name))
    .sort();
  for (const name of embeddedFiles) {
    const embedded = await zip.file(name).async('nodebuffer');
    let docxBuffer = null;
    let kind = '';
    if (/\.docx$/i.test(name) || bufferLooksLikeZip(embedded)) {
      docxBuffer = embedded;
      kind = 'docx';
    } else if (/\.bin$/i.test(name)) {
      try {
        const ole = CFB.read(embedded, { type: 'buffer' });
        for (const entry of ole.FileIndex) {
          const mime = imageMimeType(entry.name || '');
          if (entry.type === 2 && mime && entry.content?.length) {
            images.push(`data:${mime};base64,${Buffer.from(entry.content).toString('base64')}`);
          }
        }
        const packageEntry = ole.FileIndex.find((entry) => /(?:^|\/)Package$/i.test(entry.name));
        if (packageEntry) {
          docxBuffer = packageStreamAsZip(Buffer.from(packageEntry.content));
          kind = 'ole内docx';
        } else if (ole.FileIndex.some((entry) => /^WordDocument$/i.test(entry.name))) {
          foundEmbeddedKind = '旧doc';
          const document = await new WordExtractor().extract(embedded);
          const body = document.getBody().trim();
          if (body) {
            textParts.push(body);
            hasEmbeddedText = true;
          }
        }
      } catch (err) {
        console.warn('Could not extract embedded OLE document:', err.message);
      }
    }

    if (docxBuffer) {
      try {
        const docx = await JSZip.loadAsync(docxBuffer);
        const documentFile = docx.file('word/document.xml');
        if (documentFile) {
          foundEmbeddedKind = kind;
          const document = extractDocumentXml(await documentFile.async('string'));
          if (document.text) {
            textParts.push(document.text);
            hasEmbeddedText = true;
          }
          tables.push(...document.tables);
        }
        await addZipImages(docx, images);
      } catch (err) {
        console.warn('Could not extract embedded DOCX:', err.message);
      }
    }
  }

  const rawText = [...new Set(textParts.map((part) => part.trim()).filter(Boolean))].join('\n\n');
  const contentKind = hasEmbeddedText
    ? foundEmbeddedKind
    : images.length ? '画像のみ' : foundEmbeddedKind || '何もなし';
  const dates = guessWeekDates(rawText, now);
  return {
    rawText,
    contentKind,
    images,
    startDate: dates.startDate,
    endDate: dates.endDate,
    menuCsv: makeMenuCsv(rawText, tables),
  };
}

module.exports = { parseMenuWorkbook };
