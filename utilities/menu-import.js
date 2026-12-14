const path = require('path');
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
  const withoutPhonetics = xml.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '');
  try {
    return collectText(xmlParser.parse(`<root>${withoutPhonetics}</root>`)).trim();
  } catch {
    return withoutPhonetics.replace(/<[^>]*>/g, '');
  }
}

function excelColumnIndex(cellRef) {
  const letters = (cellRef.match(/^[A-Z]+/i) || ['A'])[0].toUpperCase();
  let value = 0;
  for (const letter of letters) value = value * 26 + letter.charCodeAt(0) - 64;
  return value - 1;
}

async function extractWorkbookData(zip) {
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
  const sheets = [];
  for (const name of sheetNames) {
    const xml = (await zip.file(name).async('string')).replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '');
    const cellsData = [];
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
        const row = Number((ref.match(/\d+/) || [])[0] || 1) - 1;
        cellsData.push({ ref, row, col: index, text: value });
      }
      if (cells.some((cell) => cell && cell.trim())) {
        lines.push(cells.map((cell) => (cell || '').trim()).join(' | ').replace(/\s*\|\s*$/, ''));
      }
    }
    sheets.push({ name, xml, cells: cellsData });
  }
  return { lines, sheets };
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

async function addZipImages(zip, images, source = 'xlsx') {
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir || !/(?:^|\/)(?:media\/|image\d*\.)/i.test(name)) continue;
    const mime = imageMimeType(name);
    if (!mime) continue;
    const bytes = await entry.async('nodebuffer');
    images.push({
      name,
      source,
      mime,
      bytes,
      dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
      anchor: null,
      weekday: '',
    });
  }
}

function xmlAttributes(text) {
  const attributes = {};
  for (const match of text.matchAll(/([:\w-]+)\s*=\s*"([^"]*)"/g)) {
    attributes[match[1]] = match[2];
  }
  return attributes;
}

function resolveZipTarget(sourceFile, target) {
  if (!target) return '';
  if (target.startsWith('/')) return path.posix.normalize(target.slice(1));
  return path.posix.normalize(path.posix.join(path.posix.dirname(sourceFile), target));
}

function parseRelationships(xml, relsFile) {
  const relationships = new Map();
  for (const match of xml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const attrs = xmlAttributes(match[1]);
    if (attrs.Id && attrs.Target && attrs.TargetMode !== 'External') {
      relationships.set(attrs.Id, resolveZipTarget(relsFile.replace(/_rels\/([^/]+)\.rels$/, '$1'), attrs.Target));
    }
  }
  return relationships;
}

function anchorCoordinate(xml, tag) {
  const match = xml.match(new RegExp(`<(?:(?:xdr|x):)?${tag}>([\\s\\S]*?)<\\/(?:(?:xdr|x):)?${tag}>`));
  if (!match) return null;
  const col = Number((match[1].match(/<(?:xdr:|x:)?col>(\d+)</) || [])[1]);
  const row = Number((match[1].match(/<(?:xdr:|x:)?row>(\d+)</) || [])[1]);
  return Number.isFinite(col) && Number.isFinite(row) ? { col, row } : null;
}

function readAnchorObjects(drawingXml, relationships) {
  const objects = [];
  const anchorPattern = /<(?:xdr:)?(?:twoCellAnchor|oneCellAnchor)\b[^>]*>([\s\S]*?)<\/(?:xdr:)?(?:twoCellAnchor|oneCellAnchor)>/g;
  for (const match of drawingXml.matchAll(anchorPattern)) {
    const body = match[1];
    const from = anchorCoordinate(body, 'from') || { col: 0, row: 0 };
    const imageRel = (body.match(/<(?:a:)?blip\b[^>]*(?:r:embed|embed)="([^"]+)"/) || [])[1];
    const oleRel = (body.match(/<(?:xdr:)?oleObj\b[^>]*r:id="([^"]+)"/) || [])[1];
    const shape = (body.match(/<(?:xdr:)?cNvPr\b([^>]*)\/?>/) || [])[1] || '';
    const shapeId = xmlAttributes(shape).id || '';
    const relId = imageRel || oleRel;
    const target = relId ? relationships.get(relId) : '';
    if (target) objects.push({ target, col: from.col, row: from.row, kind: imageRel ? 'image' : 'ole', shapeId });
  }
  return objects;
}

function parseWeekdayLabels(sheets) {
  const labels = [];
  for (const sheet of sheets) {
    for (const cell of sheet.cells) {
      const text = cell.text.trim().replace(/曜(?:日)?/g, '');
      const day = /^[月火水木金]$/.test(text) ? text : '';
      if (day) labels.push({ ...cell, day, sheet: sheet.name });
    }
  }
  return labels;
}

async function readDrawingAnchors(zip, sheets, fileNames) {
  const positions = new Map();
  const embeddedPositions = new Map();
  const drawingFiles = fileNames.filter((name) => /^xl\/drawings\/drawing\d+\.xml$/i.test(name));
  for (const drawingName of drawingFiles) {
    const drawingRelsName = `${path.posix.dirname(drawingName)}/_rels/${path.posix.basename(drawingName)}.rels`;
    const drawingRelsFile = zip.file(drawingRelsName);
    if (!drawingRelsFile) continue;
    const relsXml = await drawingRelsFile.async('string');
    const relationships = parseRelationships(relsXml, drawingRelsName);
    const drawingXml = await zip.file(drawingName).async('string');
    for (const object of readAnchorObjects(drawingXml, relationships)) {
      if (object.kind === 'image') positions.set(object.target, object);
      else embeddedPositions.set(object.target, object);
    }
  }

  // Some Excel files keep the OLE relationship in the worksheet XML while
  // the object's visual anchor is represented by a drawing graphicFrame.
  for (const sheet of sheets) {
    const relsName = `${path.posix.dirname(sheet.name)}/_rels/${path.posix.basename(sheet.name)}.rels`;
    const relsFile = zip.file(relsName);
    if (!relsFile) continue;
    const sheetRels = parseRelationships(await relsFile.async('string'), relsName);
    const oleTags = [...sheet.xml.matchAll(/<oleObject\b([^>]*?)(?:\/>|>([\s\S]*?)<\/oleObject>)/g)];
    const shapeToTarget = new Map();
    for (const match of oleTags) {
      const attrs = xmlAttributes(match[1]);
      const target = attrs.id || attrs['r:id'] ? sheetRels.get(attrs.id || attrs['r:id']) : '';
      if (target && attrs.shapeId) shapeToTarget.set(attrs.shapeId, target);
      const objectAnchor = anchorCoordinate(match[2] || '', 'from');
      if (target && objectAnchor) {
        embeddedPositions.set(target, { target, ...objectAnchor, kind: 'ole', shapeId: attrs.shapeId || '' });
      }
    }
    if (shapeToTarget.size) {
      for (const drawingName of drawingFiles) {
        const drawingXml = await zip.file(drawingName).async('string');
        for (const match of drawingXml.matchAll(/<(?:xdr:)?(?:twoCellAnchor|oneCellAnchor)\b[^>]*>([\s\S]*?)<\/(?:xdr:)?(?:twoCellAnchor|oneCellAnchor)>/g)) {
          const shape = (match[1].match(/<(?:xdr:)?cNvPr\b([^>]*)\/?>/) || [])[1] || '';
          const shapeId = xmlAttributes(shape).id || '';
          const target = shapeToTarget.get(shapeId);
          if (target) {
            const from = anchorCoordinate(match[1], 'from') || { col: 0, row: 0 };
            embeddedPositions.set(target, { target, col: from.col, row: from.row, kind: 'ole', shapeId });
          }
        }
      }
    }
  }
  return { positions, embeddedPositions };
}

function weekdayForAnchor(anchor, labels) {
  if (!anchor || !labels.length) return '';
  const sameRow = labels.filter((label) => label.row === anchor.row);
  if (sameRow.length) {
    return sameRow.reduce((best, label) =>
      Math.abs(label.col - anchor.col) < Math.abs(best.col - anchor.col) ? label : best
    ).day;
  }
  const sameCol = labels.filter((label) => label.col === anchor.col);
  if (sameCol.length) {
    return sameCol.reduce((best, label) =>
      Math.abs(label.row - anchor.row) < Math.abs(best.row - anchor.row) ? label : best
    ).day;
  }
  return labels.reduce((best, label) => {
    const distance = Math.abs(label.col - anchor.col) + Math.abs(label.row - anchor.row);
    const bestDistance = Math.abs(best.col - anchor.col) + Math.abs(best.row - anchor.row);
    return distance < bestDistance ? label : best;
  }).day;
}

function emfTextRecords(buffer) {
  const records = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const type = buffer.readUInt32LE(offset);
    const size = buffer.readUInt32LE(offset + 4);
    if (size < 8 || offset + size > buffer.length) break;
    if ((type === 83 || type === 84) && size >= 76) {
      const y = buffer.readInt32LE(offset + 40);
      const count = buffer.readUInt32LE(offset + 44);
      const stringOffset = buffer.readUInt32LE(offset + 48);
      const bytesPerChar = type === 84 ? 2 : 1;
      const start = offset + stringOffset;
      const end = start + count * bytesPerChar;
      if (count && count < 100000 && stringOffset >= 8 && end <= offset + size) {
        let text = type === 84
          ? buffer.toString('utf16le', start, end)
          : new TextDecoder('shift_jis').decode(buffer.subarray(start, end));
        text = text.replace(/\0/g, '').trim();
        if (text) records.push({ y, text });
      }
    } else if (type === 70 && size >= 20) {
      const commentStart = offset + 12;
      const commentSize = Math.min(buffer.readUInt32LE(offset + 8), offset + size - commentStart);
      const commentEnd = commentStart + commentSize;
      if (commentSize >= 16 && buffer.readUInt32LE(commentStart) === 0x2b464d45) {
        let plusOffset = commentStart + 12;
        while (plusOffset + 12 <= commentEnd) {
          const plusType = buffer.readUInt16LE(plusOffset);
          const plusSize = buffer.readUInt32LE(plusOffset + 4);
          if (plusSize < 12 || plusOffset + plusSize > commentEnd) break;
          if (plusType === 0x401c && plusSize >= 36) {
            const count = buffer.readUInt32LE(plusOffset + 20);
            const textStart = plusOffset + 24;
            const textEnd = textStart + count * 2;
            if (count && count < 100000 && textEnd <= plusOffset + plusSize) {
              const text = buffer.toString('utf16le', textStart, textEnd).replace(/\0/g, '').trim();
              if (text) records.push({ y: null, text });
            }
          }
          plusOffset += plusSize;
        }
      }
    }
    offset += size;
  }
  return records;
}

function emfTextLines(buffer) {
  const records = emfTextRecords(buffer);
  const lines = [];
  for (const record of records) {
    let line = record.y == null ? null : lines.find((entry) => entry.y != null && Math.abs(entry.y - record.y) <= 3);
    if (!line) {
      line = { y: record.y, text: '' };
      lines.push(line);
    }
    line.text += record.text;
  }
  return lines.map((line) => line.text.trim()).filter(Boolean);
}

function emfContainsRasterOnly(buffer) {
  if (emfTextRecords(buffer).length) return false;
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const type = buffer.readUInt32LE(offset);
    const size = buffer.readUInt32LE(offset + 4);
    if (size < 8 || offset + size > buffer.length) break;
    if ([76, 77, 80, 81, 114].includes(type)) return true;
    offset += size;
  }
  return false;
}

function bufferLooksLikeZip(buffer) {
  return buffer && buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b;
}

function packageStreamAsZip(buffer) {
  if (bufferLooksLikeZip(buffer)) return buffer;
  const zipOffset = buffer.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  return zipOffset >= 0 ? buffer.subarray(zipOffset) : null;
}

function japanDateParts(value = new Date()) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split('-').map(Number);
    return { year, month, day };
  }
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(value).reduce((acc, part) => {
    if (part.type !== 'literal') acc[part.type] = Number(part.value);
    return acc;
  }, {});
}

function isValidIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function weekDatesFromDate(date, mode = 'weekOf') {
  const monday = new Date(Date.UTC(date.year, date.month - 1, date.day));
  const daysFromMonday = (monday.getUTCDay() + 6) % 7;
  const offset = mode === 'strictAfter'
    ? (daysFromMonday === 0 ? 7 : 7 - daysFromMonday)
    : mode === 'onOrAfter'
      ? (daysFromMonday === 0 ? 0 : 7 - daysFromMonday)
      : -daysFromMonday;
  monday.setUTCDate(monday.getUTCDate() + offset);
  const friday = new Date(monday);
  friday.setUTCDate(friday.getUTCDate() + 4);
  const toIsoDate = (value) => value.toISOString().slice(0, 10);
  return { startDate: toIsoDate(monday), endDate: toIsoDate(friday) };
}

function guessWeekDates(rawText, referenceDate = new Date(), mailDate = '') {
  const referenceParts = japanDateParts(referenceDate);
  const baseline = Date.UTC(referenceParts.year, referenceParts.month - 1, referenceParts.day);
  const candidateStamps = [];
  const eligibleLines = rawText.split(/\r?\n/)
    .filter((line) => !/(?:お?休み|休み|休業)/.test(line))
    .map((line) => line.replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0)));

  const resolveFutureDate = (month, day) => {
    let year = referenceParts.year;
    let date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
    if (date.getTime() < baseline) {
      year += 1;
      date = new Date(Date.UTC(year, month - 1, day));
    }
    return date;
  };
  const toIsoDate = (date) => date.toISOString().slice(0, 10);

  for (const line of eligibleLines) {
    const range = line.match(/(\d{1,2})\s*[\/／]\s*(\d{1,2})\s*(?:～|〜|−|-|–|—)\s*(?:(\d{1,2})\s*[\/／]\s*)?(\d{1,2})/);
    if (!range) continue;
    const start = resolveFutureDate(Number(range[1]), Number(range[2]));
    if (!start) continue;
    const endMonth = Number(range[3] || range[1]);
    const endDay = Number(range[4]);
    let end = new Date(Date.UTC(start.getUTCFullYear(), endMonth - 1, endDay));
    if (end.getUTCMonth() !== endMonth - 1 || end.getUTCDate() !== endDay) continue;
    if (end.getTime() < start.getTime()) {
      end = new Date(Date.UTC(start.getUTCFullYear() + 1, endMonth - 1, endDay));
    }
    return { startDate: toIsoDate(start), endDate: toIsoDate(end) };
  }

  for (const line of eligibleLines) {
    for (const match of line.matchAll(/(\d{1,2})\s*(?:月|[\/／])\s*(\d{1,2})\s*日?/g)) {
      const month = Number(match[1]);
      const day = Number(match[2]);
      let year = referenceParts.year;
      let date = new Date(Date.UTC(year, month - 1, day));
      if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) continue;
      if (date.getTime() < baseline) {
        year += 1;
        date = new Date(Date.UTC(year, month - 1, day));
      }
      candidateStamps.push(date.getTime());
    }
  }
  if (candidateStamps.length) {
    const date = new Date(candidateStamps.sort((a, b) => a - b)[0]);
    return weekDatesFromDate({
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
    });
  }
  if (isValidIsoDate(mailDate)) {
    return weekDatesFromDate(japanDateParts(mailDate), 'strictAfter');
  }
  return weekDatesFromDate(referenceParts, 'onOrAfter');
}

function parseWeekdays(text) {
  const normalized = text.trim()
    .replace(/曜日/g, '')
    .replace(/曜/g, '')
    .replace(/[〜～−\-・、,，\s]/g, '');
  return /^[月火水木金]+$/.test(normalized) ? [...new Set(normalized)] : [];
}

function getPrice(text) {
  const normalized = text.replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0));
  const match = normalized.match(/[¥￥]\s*(\d{2,4})|(\d{2,4})\s*円|(?:^|\s)(\d{2,4})(?=$|\s)/);
  return match ? Number(match[1] || match[2] || match[3]) : '';
}

function cleanMenuName(text) {
  const normalized = text.replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0));
  return normalized
    .replace(/(?:[¥￥]\s*\d{2,4}|\d{2,4}\s*円|(?:^|\s)\d{2,4}(?=$|\s))/g, '')
    .replace(/[（(]\s*[月火水木金](?:曜(?:日)?)?(?:[・,、\s]*[月火水木金](?:曜(?:日)?)?)*\s*[）)]/g, '')
    .replace(/\d{1,2}\s*[\/／]\s*\d{1,2}(?:\s*[～〜\-]\s*\d{1,2}\s*[\/／]\s*\d{1,2})?/g, '')
    .replace(/[○〇◯✓✔●◎・|]/g, ' ')
    .replace(/[―ｰ]/g, 'ー')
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

function makeFigureMenuCsv(figures) {
  const header = 'お弁当名,オプション,販売曜日（区切らない）,価格';
  const items = new Map();
  const dayOrder = '月火水木金';
  const inlineDays = (text) => {
    const days = [];
    for (const match of text.matchAll(/[（(]([^）)]*)[）)]/g)) {
      const contents = match[1].replace(/曜(?:日)?/g, '').replace(/[・、,，\s]/g, '');
      if (/^[月火水木金]+$/.test(contents)) days.push(...contents);
    }
    return [...new Set(days)];
  };
  const addItem = (name, descriptions, days, price, daily = false) => {
    const cleanedName = cleanMenuName(name);
    if (!cleanedName || isHeaderOrNote(cleanedName)) return null;
    const key = `${cleanedName}\u0000${price}`;
    const item = items.get(key) || { name: cleanedName, descriptions: [], price, days: new Set(), daily };
    for (const description of descriptions) {
      const normalized = description.replace(/[,，]/g, '、').replace(/\s+/g, ' ').trim();
      if (normalized && !item.descriptions.includes(normalized)) item.descriptions.push(normalized);
    }
    for (const day of days) item.days.add(day);
    item.daily ||= daily;
    items.set(key, item);
    return item;
  };

  for (const figure of figures) {
    if (!figure.text) continue;
    const lines = figure.text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const blocks = [];
    let block = [];
    for (const line of lines) {
      if (/^・/.test(line) || (!block.length && /^日替弁当/.test(line))) {
        if (block.length) blocks.push(block);
        block = [line];
      } else if (block.length) {
        block.push(line);
      }
    }
    if (block.length) blocks.push(block);

    for (const currentBlock of blocks) {
      const firstLine = currentBlock[0];
      const blockText = currentBlock.join('\n');
      const price = getPrice(blockText);
      if (!price) continue;

      if (/^日替弁当/.test(firstLine)) {
        addItem('日替弁当', [], [...dayOrder], price, true);
        continue;
      }

      const descriptions = [];
      const days = new Set(inlineDays(blockText));
      let nameText = firstLine.replace(/^・/, '');
      const takeParentheticals = (text, isNameLine = false) => text.replace(/[（(]([^）)]*)[）)]/g, (whole, contents) => {
        const dayGroup = contents.replace(/曜(?:日)?/g, '').replace(/[・、,，\s]/g, '');
        if (/^[月火水木金]+$/.test(dayGroup)) return '';
        if (/\d+(?:\.\d+)?\s*(?:g|ｇ|グラム|ml|ｍｌ|cc)/i.test(contents)) {
          return isNameLine ? contents.replace(/\s+/g, '') : whole;
        }
        descriptions.push(contents.trim());
        return '';
      });
      nameText = takeParentheticals(nameText, true);
      const continuationText = currentBlock.slice(1)
        .filter((line) => !/\d{1,2}\s*[\/／]\s*\d{1,2}/.test(line))
        .join(' ');
      const plainContinuation = takeParentheticals(continuationText)
        .replace(/(?:[¥￥]\s*\d{2,4}|\d{2,4}\s*円)/g, '')
        .trim();
      if (plainContinuation && !/^[0-9０-９\s]+$/.test(plainContinuation)) {
        descriptions.push(plainContinuation);
      }
      if (!days.size && figure.weekday) days.add(figure.weekday);
      addItem(nameText, descriptions, [...days], price);
    }
  }

  const sortedItems = [...items.values()].sort((a, b) => {
    if (a.daily !== b.daily) return a.daily ? 1 : -1;
    const aDay = dayOrder.split('').findIndex((day) => a.days.has(day));
    const bDay = dayOrder.split('').findIndex((day) => b.days.has(day));
    return aDay - bDay;
  });
  const rows = sortedItems.map((item) => [
    item.name,
    item.descriptions.join(' '),
    [...dayOrder].filter((day) => item.days.has(day)).join(''),
    item.price,
  ].join(','));
  return [header, ...rows].join('\n');
}

function safeEmfText(record) {
  return {
    file: record.name,
    text: record.textLines.join('\n'),
    lines: record.textLines,
    weekday: record.weekday || '',
    imageOnly: !record.textLines.length && record.rasterOnly,
    hasText: record.textLines.length > 0,
  };
}

async function parseMenuWorkbook(buffer, options = {}) {
  if (options instanceof Date) options = { referenceDate: options };
  const referenceDate = options.referenceDate || new Date();
  const mailDate = options.mailDate || '';
  const zip = await JSZip.loadAsync(buffer);
  const images = [];
  const tables = [];
  const textParts = [];
  const archiveFiles = Object.keys(zip.files).filter((name) => !zip.files[name].dir).sort();
  let foundEmbeddedKind = '';
  let hasEmbeddedText = false;

  const workbook = await extractWorkbookData(zip);
  const workbookLines = workbook.lines;
  if (workbookLines.length) textParts.push(workbookLines.join('\n'));
  const labels = parseWeekdayLabels(workbook.sheets);
  const { positions, embeddedPositions } = await readDrawingAnchors(zip, workbook.sheets, archiveFiles);
  await addZipImages(zip, images, 'xlsx');
  const embeddingDiagnostics = [];

  const embeddedFiles = Object.keys(zip.files)
    .filter((name) => /^xl\/embeddings\/[^/]+$/i.test(name))
    .sort();
  for (const name of embeddedFiles) {
    const embedded = await zip.file(name).async('nodebuffer');
    let docxBuffer = null;
    let kind = '';
    const streams = [];
    if (/\.docx$/i.test(name) || bufferLooksLikeZip(embedded)) {
      docxBuffer = embedded;
      kind = 'docx';
    } else if (/\.bin$/i.test(name)) {
      try {
        const ole = CFB.read(embedded, { type: 'buffer' });
        for (const entry of ole.FileIndex) {
          streams.push({ name: entry.name, type: entry.type, size: entry.size || entry.content?.length || 0 });
          const mime = imageMimeType(entry.name || '');
          if (entry.type === 2 && mime && entry.content?.length) {
            const bytes = Buffer.from(entry.content);
            images.push({
              name: `${name}:${entry.name}`,
              source: 'ole',
              mime,
              bytes,
              dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
              anchor: embeddedPositions.get(name) || null,
              weekday: weekdayForAnchor(embeddedPositions.get(name), labels),
            });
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
    embeddingDiagnostics.push({
      file: name,
      kind: kind || (streams.some((stream) => /^WordDocument$/i.test(stream.name)) ? '旧doc' : /\.bin$/i.test(name) ? 'OLE' : '不明'),
      streams,
    });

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
        await addZipImages(docx, images, `embedded:${name}`);
      } catch (err) {
        console.warn('Could not extract embedded DOCX:', err.message);
      }
    }
  }

  for (const image of images) {
    if (image.source === 'xlsx') image.anchor = positions.get(image.name) || null;
    image.weekday = weekdayForAnchor(image.anchor, labels);
    if (image.mime === 'image/emf') {
      image.textLines = emfTextLines(image.bytes);
      image.rasterOnly = emfContainsRasterOnly(image.bytes);
      if (image.textLines.length) {
        textParts.push(`図（${image.weekday || '曜日不明'}）: ${image.textLines.join('\n')}`);
      }
    }
  }

  const rawText = [...new Set(textParts.map((part) => part.trim()).filter(Boolean))].join('\n\n');
  const contentKind = hasEmbeddedText
    ? foundEmbeddedKind
    : images.some((image) => image.mime === 'image/emf' && image.textLines?.length)
      ? '画像（EMF文字あり）'
      : images.length ? '画像のみ' : foundEmbeddedKind || '何もなし';
  const dates = guessWeekDates(rawText, referenceDate, mailDate);
  const figures = images.filter((image) => image.mime === 'image/emf').map(safeEmfText);
  const debugInfo = {
    archiveFiles,
    embeddings: embeddingDiagnostics,
    figures,
    weekdayLabels: labels.map(({ day, row, col, ref }) => ({ day, row, col, ref })),
  };
  const emfMenuCsv = makeFigureMenuCsv(figures.map((figure) => ({
    ...figure,
    text: figure.text,
  })));
  return {
    rawText,
    contentKind,
    images: images.map((image) => image.dataUrl),
    startDate: dates.startDate,
    endDate: dates.endDate,
    menuCsv: emfMenuCsv.split('\n').length > 1 ? emfMenuCsv : makeMenuCsv(rawText, tables),
    debugInfo: JSON.stringify(debugInfo),
  };
}

module.exports = { parseMenuWorkbook, emfTextLines, guessWeekDates, makeFigureMenuCsv };
