'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');
const { createHash } = require('node:crypto');

// Same document types as CalendarStore, plus Markdown text. Never open the document.
const documents = new Set('hwp hwpx pdf txt md csv jpg jpeg png gif webp docx xlsx pptx odt ods odp'.split(' '));
const limit = 64 * 1024 * 1024;
const messages = {
  INVALID: '쪽지와 첨부 번호를 확인해 주세요.',
  UNAVAILABLE: '수집한 첨부가 없습니다.',
  UNSAFE: '안전한 문서와 작업 폴더만 사용할 수 있습니다.',
  CHANGED: '첨부가 바뀌었습니다. 쪽지를 다시 확인해 주세요.',
  EXISTS: '작업 폴더에 같은 이름이 있습니다.',
  IO: '첨부를 복사할 수 없습니다.'
};
function fail(kind) {
  throw Object.assign(new Error(messages[kind]), { code: 'ATTACHMENT_' + kind });
}
function segment(value) {
  return typeof value === 'string' && value.length > 0 &&
    !/[<>:"/\\|?*\x00-\x1f\u202a-\u202e\u2066-\u2069]|[ .]$/u.test(value) &&
    !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(value);
}
function local(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /^[\\/]{2}/.test(value) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value))) fail('UNSAFE');
  const root = path.parse(value).root;
  if (!value.slice(root.length).split(/[\\/]/).filter(Boolean).every(segment)) fail('UNSAFE');
  return path.resolve(value);
}
async function directory(dir) {
  let part = path.parse(dir).root;
  if (part === dir) fail('UNSAFE');
  for (const name of dir.slice(part.length).split(path.sep)) {
    part = path.join(part, name);
    if (!(await fs.lstat(part)).isDirectory()) fail('UNSAFE');
  }
  if (path.relative(dir, await fs.realpath(dir))) fail('UNSAFE');
}
function same(a, b) {
  return b.isFile() && b.nlink === 1 && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function matchingName(label, disk) {
  const ext = path.extname(label).toLowerCase();
  if (!documents.has(ext.slice(1)) || ext !== path.extname(disk).toLowerCase()) return false;
  const key = name => path.parse(name).name.normalize('NFC').toLowerCase().replace(/[\s_]/gu, '');
  // Brity can add a download number. GOE uses a GUID for name collisions.
  return key(label) === key(disk) || key(label) === key(disk).replace(/\(\d+\)$/, '') ||
    /^[0-9a-f]{32}$/i.test(path.parse(disk).name);
}

// Roots and normalized note come from the host, never from MCP tool arguments.
async function readChatAttachment({ inboxDir, note, index } = {}) {
  try {
    if (typeof note?.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(note.id) ||
        !segment(note.id) || note.verified === false || !Array.isArray(note.attachments) ||
        !Number.isSafeInteger(index) || index < 0 || index >= note.attachments.length) fail('INVALID');
    const item = note.attachments[index];
    if (!item?.path || item.available === false) fail('UNAVAILABLE');
    const inbox = local(inboxDir), source = local(item.path);
    const parent = path.join(inbox, 'files', note.id), name = item.name;
    if (path.dirname(source) !== parent || !segment(name) || !matchingName(name, path.basename(source))) fail('UNSAFE');
    await directory(parent);
    const before = await fs.lstat(source);
    if (!before.isFile() || before.nlink !== 1 || before.size > limit ||
        path.relative(source, await fs.realpath(source))) fail('UNSAFE');
    if ((item.size != null && item.size !== before.size) ||
        (item.mtimeMs != null && item.mtimeMs !== before.mtimeMs)) fail('CHANGED');
    const file = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const data = Buffer.alloc(before.size);
    try {
      if (!same(before, await file.stat())) fail('CHANGED');
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
        if (!bytesRead) fail('CHANGED');
        offset += bytesRead;
      }
      if (!same(before, await file.stat()) || !same(before, await fs.lstat(source))) fail('CHANGED');
    } finally { await file.close(); }
    const sha256 = createHash('sha256').update(data).digest('hex');
    if (item.sha256 != null && String(item.sha256).toLowerCase() !== sha256) fail('CHANGED');
    // Only this closure can write a verified attachment. Keep the bytes in memory
    // when the caller needs plain text or has a matching extraction.
    async function save(outputDir) {
      const out = local(outputDir);
      const relative = path.relative(inbox, out);
      if (!relative || (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep) && relative !== '..')) fail('UNSAFE');
      await directory(out);
      const target = path.join(out, name);
      await fs.writeFile(target, data, { flag: 'wx', mode: 0o600 });
      return { path:target, name, size:data.length, sha256 };
    }
    return { name, size:data.length, sha256, save, text:()=>data.toString('utf8').replace(/^\uFEFF/,'') };
  } catch (error) {
    if (error.code?.startsWith('ATTACHMENT_')) throw error;
    if (error.code === 'EEXIST') fail('EXISTS');
    if (error.code === 'ENOENT') fail('UNAVAILABLE');
    if (['EINVAL', 'ELOOP', 'ENOTDIR'].includes(error.code)) fail('UNSAFE');
    fail('IO');
  }
}

async function copyChatAttachment(options = {}) {
  try {
    const file = await readChatAttachment(options);
    return await file.save(options.outputDir);
  } catch (error) {
    if (error.code?.startsWith('ATTACHMENT_')) throw error;
    if (error.code === 'EEXIST') fail('EXISTS');
    if (error.code === 'ENOENT') fail('UNAVAILABLE');
    if (['EINVAL', 'ELOOP', 'ENOTDIR'].includes(error.code)) fail('UNSAFE');
    fail('IO');
  }
}

module.exports = { copyChatAttachment, readChatAttachment };
