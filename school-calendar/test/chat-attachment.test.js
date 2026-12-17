'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { copyChatAttachment } = require('../chat-attachment');

async function sample(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'chat-copy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const inboxDir = path.join(root, 'inbox'), outputDir = path.join(root, 'work');
  const id = '0_202612170000000001_0', name = '가상 안내.txt';
  const base = path.join(inboxDir, 'files', id), source = path.join(base, name);
  await fs.mkdir(base, { recursive: true });
  await fs.mkdir(outputDir);
  const data = Buffer.from('가상 안내입니다.');
  await fs.writeFile(source, data);
  const item = { name, path: source, size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  const note = { id, title: '가상 쪽지', attachments: [{ name: '미수집.pdf', path: '' }, item] };
  const copy = overrides => copyChatAttachment({ inboxDir, outputDir, note, index: 1, ...overrides });
  return { root, inboxDir, outputDir, base, item, note, source, data, copy };
}
test('선택한 수집 첨부만 복사하고 원본·기존 작업 파일을 유지한다', async t => {
  const { outputDir, item, source, data, copy } = await sample(t);
  const result = await copy();
  assert.deepEqual(result, { ...item, path: path.join(outputDir, item.name) });
  assert.deepEqual(await fs.readFile(result.path), data);
  assert.deepEqual(await fs.readFile(source), data);
  await fs.writeFile(result.path, '기존 파일');
  await assert.rejects(copy(), { code: 'ATTACHMENT_EXISTS' });
  assert.equal(await fs.readFile(result.path, 'utf8'), '기존 파일');
});
test('번호 오류와 미수집·변경·삭제를 구별한다', async t => {
  const { outputDir, source, copy, data } = await sample(t);
  for (const index of [-1, 1.5, 2, '1']) await assert.rejects(copy({ index }), { code: 'ATTACHMENT_INVALID' });
  await assert.rejects(copy({ index: 0 }), { code: 'ATTACHMENT_UNAVAILABLE' });
  await fs.writeFile(source, Buffer.alloc(data.length, 65));
  await assert.rejects(copy(), { code: 'ATTACHMENT_CHANGED' });
  await fs.unlink(source);
  await assert.rejects(copy(), { code: 'ATTACHMENT_UNAVAILABLE' });
  assert.deepEqual(await fs.readdir(outputDir), []);
});
test('다른 쪽지, 바깥 파일, 파일명 위장, 실행 파일과 수집 폴더 출력은 거절한다', async t => {
  const { root, base, item, note, outputDir, copy } = await sample(t);
  const other = path.join(base, '..', 'other');
  await fs.mkdir(other);
  for (const dir of [other, root]) {
    const file = path.join(dir, item.name);
    await fs.writeFile(file, '다른 자료');
    await assert.rejects(copy({ note: { ...note, attachments: [{ name: item.name, path: file }] }, index: 0 }), { code: 'ATTACHMENT_UNSAFE' });
  }
  await assert.rejects(copy({ outputDir: other }), { code: 'ATTACHMENT_UNSAFE' });
  for (const name of ['../안내.txt', 'C:\\안내.txt', 'a.txt:복사.txt', 'NUL.txt', '다른.txt']) {
    await assert.rejects(copy({ note: { ...note, attachments: [{ ...item, name }] }, index: 0 }), { code: 'ATTACHMENT_UNSAFE' });
  }
  item.path = path.join(base, item.name = '문서.pdf.exe');
  await fs.writeFile(item.path, '가상');
  await assert.rejects(copy(), { code: 'ATTACHMENT_UNSAFE' });
  assert.deepEqual(await fs.readdir(outputDir), []);
});
test('하드 링크와 수집·출력 경로의 디렉터리 링크를 차단한다', async t => {
  const { root, source, base, copy, outputDir } = await sample(t);
  const alias = path.join(root, 'alias');
  await fs.link(source, alias);
  await assert.rejects(copy(), { code: 'ATTACHMENT_UNSAFE' });
  await fs.unlink(alias);
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.symlink(outputDir, alias, type);
  await assert.rejects(copy({ outputDir: alias }), { code: 'ATTACHMENT_UNSAFE' });
  const moved = path.join(root, 'moved');
  await fs.rename(base, moved);
  await fs.symlink(moved, base, type);
  await assert.rejects(copy(), { code: 'ATTACHMENT_UNSAFE' });
  assert.deepEqual(await fs.readdir(outputDir), []);
});
test('브리티가 중복 번호를 붙인 파일은 원래 첨부 이름으로 복사한다', async t => {
  const { base, item, source, copy } = await sample(t);
  item.path = path.join(base, '가상 안내 (1).txt');
  await fs.rename(source, item.path);
  assert.equal((await copy()).name, item.name);
});
