'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { readZip, MANIFEST, KIND } = require('./backup');
const { fileTrack, validTrack } = require('./file-track');
const { sameTrack } = require('./file-monitor');

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Verify the exact bytes that will replace the selected ZIP. Never truncate the previous one.
async function saveVerified(file, buffer) {
  const entries = readZip(buffer, true);
  const manifest = entries.find(e => e.name === MANIFEST);
  if (!manifest || JSON.parse(manifest.data).kind !== KIND || !entries.some(e => e.name === 'data/tasks.json')) {
    throw new Error('백업 내용을 확인할 수 없어 저장하지 않았습니다.');
  }
  const tmp = path.join(path.dirname(file), '.calendar-backup-' + randomUUID() + '.tmp');
  const handle = await fs.open(tmp, 'wx');
  try {
    try {
      await handle.writeFile(buffer);
      await handle.sync();
    } finally { await handle.close(); }
    if (await digest(tmp) !== createHash('sha256').update(buffer).digest('hex')) {
      throw new Error('저장한 백업이 원래 내용과 달라 교체하지 않았습니다.');
    }
    await fs.rename(tmp, file);
  } finally { await fs.unlink(tmp).catch(() => {}); }
}

async function cleanTemps(dir, names, now = Date.now()) {
  const suffix = /^(.+)\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/i;
  for (const item of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const match = suffix.exec(item.name);
    if (!item.isFile() || !match || !names.includes(match[1])) continue;
    const file = path.join(dir, item.name);
    const stat = await fs.lstat(file).catch(() => null);
    if (stat?.isFile() && stat.nlink === 1 && now - stat.mtimeMs > 7 * 86400000) {
      await fs.unlink(file).catch(() => {});
    }
  }
}

// Stage each replacement on the destination volume. A failed write never touches
// live files. Retain the original trees until the new store has been loaded.
async function replaceFiles(roots, units, entries, load, reload) {
  const dirs = {}, changes = [];
  let keep = false;
  try {
    for (const [key, root] of Object.entries(roots)) {
      await fs.mkdir(root, { recursive: true });
      dirs[key] = await fs.mkdtemp(path.join(root, '.calendar-restore-'));
    }
    for (const { name, data } of entries) {
      const [key, ...parts] = name.split('/');
      const target = path.join(dirs[key], 'next', ...parts);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, data, { flag: 'wx' });
    }
    for (const [key, list] of Object.entries(units)) {
      for (const rel of list) {
        const target = path.join(roots[key], rel);
        const staged = path.join(dirs[key], 'next', rel);
        const old = path.join(dirs[key], 'old-' + changes.length);
        let parent = roots[key];
        for (const part of rel.split('/').slice(0, -1)) {
          parent = path.join(parent, part);
          await fs.mkdir(parent).catch(e => { if (e.code !== 'EEXIST') throw e; });
          if (!(await fs.lstat(parent)).isDirectory()) throw new Error('복원 폴더를 확인해 주세요.');
        }
        const change = { target, old, staged };
        changes.push(change);
        try { await fs.rename(target, old); change.saved = true; }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
        try { await fs.rename(staged, target); change.installed = true; }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
    }
    await load();
  } catch (error) {
    const failures = [];
    for (const { target, old, staged, saved, installed } of changes.reverse()) {
      try {
        if (installed) await fs.rename(target, staged);
        else if (saved) {
          // init() may have recreated a default file that was absent from the ZIP.
          await fs.rename(target, old + '-generated').catch(e => { if (e.code !== 'ENOENT') throw e; });
        }
        if (saved) await fs.rename(old, target);
      } catch (e) { failures.push(e); }
    }
    if (failures.length) {
      keep = true;
      throw new Error('기존 자료를 모두 되돌리지 못했습니다. 복원 전 백업과 임시 폴더를 보관하세요. ' + Object.values(dirs).join(', '), {cause:error});
    }
    if (changes.length) await reload();
    throw error;
  } finally {
    if (!keep) for (const dir of Object.values(dirs)) await fs.rm(dir, {recursive:true, force:true}).catch(() => {});
  }
}

async function fingerprint(file, track, old) {
  const stat = await fs.lstat(file, {bigint:true}).catch(() => null);
  if (!stat?.isFile() || !stat.size) return null;
  if (validTrack(track) && !sameTrack(track, await fileTrack(file))) return null;
  const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
  if (old?.stamp === stamp) return old;
  const hash = await digest(file);
  const after = await fs.lstat(file, {bigint:true});
  if ([after.dev, after.ino, after.size, after.mtimeNs, after.ctimeNs].join('/') !== stamp) return null;
  return { stamp, size: String(stat.size), hash };
}

function signature(name, item) {
  return [path.extname(name).toLowerCase(), item.size, item.hash].join('/');
}

// Only descend into the folder explicitly selected by the user. A second
// matching file means the user must choose manually, even if its bytes match.
async function candidates(root, missing) {
  const sizes = new Set(missing.map(m => path.extname(m.path).toLowerCase() + '/' + m.print.size));
  const wanted = new Set(missing.map(m => signature(m.path, m.print)));
  const matches = new Map();
  let visited = 0;
  const folders = [await fs.realpath(root)];
  while (folders.length) {
    const dir = folders.pop();
    for (const entry of await fs.readdir(dir, {withFileTypes:true})) {
      if (++visited > 30000) throw new Error('파일이 많습니다. 자료가 있는 하위 폴더를 골라 주세요.');
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if ((await fs.lstat(file)).isDirectory()) folders.push(file);
        continue;
      }
      if (!entry.isFile() || entry.name.startsWith('~$')) continue;
      const stat = await fs.lstat(file);
      if (!stat.isFile() || !sizes.has(path.extname(file).toLowerCase() + '/' + stat.size)) continue;
      const print = await fingerprint(file);
      if (!print) continue;
      const key = signature(file, print);
      if (wanted.has(key)) matches.set(key, matches.has(key) ? null : {file, print});
    }
  }
  return matches;
}

module.exports = { digest, saveVerified, cleanTemps, replaceFiles, fingerprint, signature, candidates };
