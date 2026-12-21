'use strict';

// 데이터 백업 ZIP 쓰기·읽기(7단계). 다른 설치물 없이 Node의 zlib만 쓴다.
// 백업 안: backup.json(판·만든 때), data/…(업무·설정·정리 기준·대화방), inbox/…(받은 쪽지·첨부).
const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { createReadStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');

const { createHash } = require('node:crypto');
const COPIES = 'attachment-copies.json';
const attachmentEntry = name => /^(inbox\/files|data\/working-attachments)\//.test(name);
const MANIFEST = 'backup.json';
const KIND = 'school-calendar-backup';
const MAX_ZIP_BYTES = 2 * 1024 ** 3;
class BackupLimitError extends Error {}
const ZIP_TOO_LARGE = '압축한 ZIP이 2GB(2,147,483,648바이트)를 넘어 저장하지 않았습니다. 쪽지 첨부 또는 수업 자료 선택을 줄여 다시 만들어 주세요.';
const MAX_ENTRIES = 50_000;
const MAX_TOTAL = 4 * 1024 ** 3;

function dosTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

// entries: [{ name: 'data/tasks.json', data: Buffer }]
function zipBuilder(now, limit) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  let directorySize = 22;
  const { time, day } = dosTime(now);
  function remaining(name) {
    return limit - offset - directorySize - 76 - 2 * Buffer.byteLength(name);
  }
  function add(name, plainSize, packedSize, method, crc, chunks) {
    if (packedSize > remaining(name)) throw new BackupLimitError(ZIP_TOO_LARGE);
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // 이름은 UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packedSize, 18);
    local.writeUInt32LE(plainSize, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes);
    for (const chunk of chunks) locals.push(chunk);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packedSize, 20);
    central.writeUInt32LE(plainSize, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + packedSize;
    directorySize += central.length + nameBytes.length;
  }
  function finish() {
    const directory = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(centrals.length / 2, 8);
    end.writeUInt16LE(centrals.length / 2, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, directory, end]);
  }
  return { remaining, add, finish };
}

function writeZip(entries, now = new Date()) {
  const zip = zipBuilder(now, MAX_ZIP_BYTES);
  for (const { name, data } of entries) {
    const packed = zlib.deflateRawSync(data);
    const stored = packed.length >= data.length;
    const body = stored ? data : packed;
    zip.add(name, data.length, body.length, stored ? 0 : 8, zlib.crc32(data), [body]);
  }
  return zip.finish();
}

// 큰 첨부는 조각 단위로 압축한다. 한도에는 파일 이름, 헤더, 마지막 디렉터리도 포함한다.
async function writeBackupZip(entries, limit = MAX_ZIP_BYTES, compact = false) {
  const originals = new Map(), aliases = [];
  const zip = zipBuilder(new Date(), limit);
  let total = 0;
  if (entries.length > MAX_ENTRIES) throw new BackupLimitError('복원 가능한 파일 개수를 넘었습니다.');
  for (const entry of entries) {
    const chunks = [];
    let size = 0, packed = 0, crc = 0;
    const room = zip.remaining(entry.name);
    const hash = compact && attachmentEntry(entry.name) ? createHash('sha256') : null;
    await pipeline(entry.path ? createReadStream(entry.path) : [entry.data], async function* checksum(input) {
      for await (const chunk of input) {
        total += chunk.length;
        size += chunk.length;
        if (total > MAX_TOTAL || size >= 2 ** 32) throw new BackupLimitError('압축 전 자료가 복원 한도를 넘었습니다. 파일 선택을 줄여 주세요.');
        hash?.update(chunk);
        crc = zlib.crc32(chunk, crc);
        yield chunk;
      }
    }, zlib.createDeflateRaw(), async output => {
      for await (const chunk of output) {
        packed += chunk.length;
        if (packed > room) throw new BackupLimitError(ZIP_TOO_LARGE);
        chunks.push(chunk);
      }
    });
    if (hash) {
      const key = hash.digest('hex');
      if (originals.has(key)) { aliases.push([entry.name, originals.get(key)]); continue; }
      originals.set(key, entry.name);
    }
    zip.add(entry.name, size, packed, 8, crc, chunks);
  }
  // Restore the same bytes into separate regular files, never as hard links.
  if (aliases.length) {
    const data = Buffer.from(JSON.stringify(aliases));
    if (total + data.length > MAX_TOTAL) throw new BackupLimitError('복원 가능한 파일 용량을 넘었습니다.');
    zip.add(COPIES, data.length, data.length, 0, zlib.crc32(data), [data]);
  }
  return zip.finish();
}

function safeEntryName(name) {
  if (typeof name !== 'string' || !name || name.length > 400 || name.includes('\\') || name.startsWith('/') || /[\u0000-\u001f:*?"<>|]/.test(name)) return false;
  const parts = name.split('/');
  return parts.every(part => part && part !== '.' && part !== '..' && !/[ .]$/.test(part));
}

function readZip(buffer, verifyOnly = false) {
  const seen = new Set(), sizes = new Map();
  const endAt = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (endAt < 0 || endAt + 22 > buffer.length) throw new Error('Not a zip file');
  const count = buffer.readUInt16LE(endAt + 10);
  const size = buffer.readUInt32LE(endAt + 12);
  let at = buffer.readUInt32LE(endAt + 16);
  if (count > MAX_ENTRIES || at + size > endAt) throw new Error('Invalid zip directory');
  const entries = [];
  let total = 0;
  for (let index = 0; index < count; index++) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('Invalid zip entry');
    const method = buffer.readUInt16LE(at + 10);
    const crc = buffer.readUInt32LE(at + 16);
    const packedSize = buffer.readUInt32LE(at + 20);
    const plainSize = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const localAt = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    if (seen.has(name.toLowerCase())) throw new Error("Duplicate entry name");
    seen.add(name.toLowerCase());
    if (!safeEntryName(name)) throw new Error('Unsafe entry name');
    if (buffer.readUInt32LE(localAt) !== 0x04034b50) throw new Error('Invalid local header');
    const start = localAt + 30 + buffer.readUInt16LE(localAt + 26) + buffer.readUInt16LE(localAt + 28);
    const packed = buffer.subarray(start, start + packedSize);
    total += plainSize;
    if (total > MAX_TOTAL) throw new Error('Backup is too large');
    let data;
    if (method === 0) data = Buffer.from(packed);
    else if (method === 8) data = zlib.inflateRawSync(packed, { maxOutputLength: Math.max(1, plainSize) });
    else throw new Error('Unsupported compression');
    if (data.length !== plainSize || zlib.crc32(data) !== crc) throw new Error('Damaged entry');
    sizes.set(name, plainSize);
    entries.push({ name, data: !verifyOnly || name === MANIFEST || name === COPIES ? data : undefined });
  }
  const index = entries.find(item => item.name === COPIES);
  if (index) {
    const aliases = JSON.parse(index.data);
    const original = new Map(entries.map(item => [item.name, item]));
    if (!Array.isArray(aliases) || entries.length + aliases.length - 1 > MAX_ENTRIES) throw new Error('Invalid attachment count');
    entries.splice(entries.indexOf(index), 1);
    for (const pair of aliases) {
      if (!Array.isArray(pair) || pair.length !== 2) throw new Error('Invalid attachment reference');
      const [name, source] = pair;
      if (!safeEntryName(name) || !attachmentEntry(name) || !original.has(source) ||
          !attachmentEntry(source) || seen.has(name.toLowerCase())) throw new Error('Invalid attachment reference');
      seen.add(name.toLowerCase());
      total += sizes.get(source);
      if (total > MAX_TOTAL) throw new Error('Backup is too large');
      entries.push({ name, data: original.get(source).data });
    }
  }

  return entries;
}

// 폴더 안 파일을 prefix/상대경로 이름으로 모은다. skip(이름)이 참이면 뺀다.
async function collectFolder(root, prefix, skip = () => false, filesByPath = false) {
  const entries = [];
  async function walk(folder, relative) {
    let items;
    try {
      items = await fs.readdir(folder, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const item of items) {
      const rel = relative ? `${relative}/${item.name}` : item.name;
      if (skip(rel, item)) continue;
      const full = path.join(folder, item.name);
      if (item.isDirectory()) await walk(full, rel);
      else if (item.isFile()) entries.push({ name: `${prefix}/${rel}`, ...(filesByPath ? { path: full, size: (await fs.stat(full)).size } : { data: await fs.readFile(full) }) });
    }
  }
  await walk(root, '');
  return entries;
}

module.exports = { BackupLimitError, MAX_ZIP_BYTES, writeBackupZip, writeZip, readZip, collectFolder, safeEntryName, MANIFEST, KIND };
