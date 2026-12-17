'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { CalendarError, writeJson } = require('./store');
const { normalizeProposals } = require('./memo');
const lessonModel = require('./renderer/lesson-model');

const BRIDGE = 'CalendarMcp.exe';
const BRANDED_BRIDGE = 'CalendarMcp-Branded.exe';
const MCP_IDENTITIES = {
  brity: { calendarName: '브리티 캘린더', calendarServer: 'brity_calendar' },
  goe: { calendarName: 'GOE 캘린더', calendarServer: 'goe_calendar' }
};
const MANIFEST_LIMIT = 256 * 1024;
const SHARE_ID = /^[a-f0-9]{32}$/;
const SUBMISSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const INBOX_FILE_LIMIT = 64 * 1024;
const run = promisify(execFile);

async function folder(file, create = false) {
  if (create) await fs.mkdir(file, { recursive: true });
  if (!(await fs.lstat(file)).isDirectory()) throw new CalendarError('AI 공유 폴더를 확인해 주세요.');
  return file;
}

class McpShare {
  constructor(root, edition, product) {
    this.root = path.resolve(root);
    this.receipts = new Map();
    this.edition = edition;
    const identity = MCP_IDENTITIES[product];
    this.calendarName = identity?.calendarName ?? '메신저 캘린더';
    this.calendarServer = identity?.calendarServer ?? 'calendar';
    this.serverArgs = identity ? [`--edition=${product}`] : [];
    this.inboxRoot = identity && path.join(this.root, 'ai-inbox-v1', product);
    this.legacyCommand = path.join(this.root, BRIDGE);
    this.shares = path.join(this.root, 'shares');
    this.index = path.join(this.root, 'share-v1.json');
    this.command = identity ? path.join(this.root, BRANDED_BRIDGE) : this.legacyCommand;
    const key = createHash('sha256').update(this.root.toLowerCase()).digest('hex');
    this.pipe = '\\\\.\\pipe\\calendar-mcp-share-' + key;
  }

  async exclusive(operation) {
    // Both editions use the same share. The OS releases the pipe if either app exits mid-write.
    const listener = net.createServer(socket => socket.destroy());
    await new Promise((resolve, reject) => {
      listener.once('error', error => reject(error.code === 'EADDRINUSE'
        ? new CalendarError('다른 캘린더에서 공유를 바꾸는 중입니다. 잠시 뒤 다시 눌러 주세요.') : error));
      listener.listen(this.pipe, resolve);
    });
    try {
      return await operation();
    } finally {
      await new Promise(resolve => listener.close(resolve));
    }
  }

  async status() {
    const share = await this.readShare();
    return { share: this.serverArgs.length && share?.edition !== this.edition ? null : share };
  }

  async readShare() {
    try {
      await folder(this.root);
      const stat = await fs.lstat(this.index);
      if (!stat.isFile() || stat.size > MANIFEST_LIMIT) throw new Error('Invalid share-v1.json');
      const share = JSON.parse(await fs.readFile(this.index, 'utf8'));
      if (typeof share.id !== 'string' || !SHARE_ID.test(share.id) || typeof share.title !== 'string' ||
          typeof share.sharedAt !== 'string' || !Array.isArray(share.attachments)) throw new Error('Invalid share');
      return share;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async clearBundle(id) {
    if (!SHARE_ID.test(id)) return;
    await folder(this.shares);
    const candidate = await folder(path.join(this.shares, id));
    const [parent, bundle] = await Promise.all([fs.realpath(this.shares), fs.realpath(candidate)]);
    if (path.relative(parent, bundle) !== id) return;
    await fs.rm(bundle, { recursive: true, force: true, maxRetries: 2, retryDelay: 80 });
  }

  async publish(store, taskId, selection) {
    if (!Array.isArray(selection) || selection.some(item => !item || !Number.isSafeInteger(item.index) ||
      item.index < 0 || typeof item.name !== 'string') || new Set(selection.map(item => item.index)).size !== selection.length) {
      throw new CalendarError('공유할 첨부를 다시 골라 주세요.');
    }
    return this.publishCard(taskId, destination => store.prepareMcpWork(taskId, selection, destination));
  }

  async publishBatch(store, ids, selections, launch) {
    if (!Array.isArray(selections)) throw new CalendarError('공유할 쪽지를 골라 주세요.');
    let summary;
    const share = await this.publishCard(null, async folder => {
      const { manifest, ...result } = await store.prepareMcpBatch(ids, folder, selections);
      // CalendarMcp.ReadCard reads up to 256 KiB.
      if ((await fs.stat(path.join(folder, '업무.md'))).size > 256 * 1024) {
        throw new CalendarError('쪽지 본문이 너무 깁니다. 쪽지 수를 줄여 주세요.');
      }
      summary = result;
      return { title: '쪽지 ' + result.count + '개', attachments: manifest };
    }, launch && (card => launch({ ...summary, share: card })));
    return { share, ...summary };
  }

  async publishCard(taskId, prepare, launch) {
    return this.exclusive(async () => {
      const previous = await this.readShare();
      await folder(this.root, true);
      await folder(this.shares, true);
      const id = randomUUID().replaceAll('-', '');
      const destination = path.join(this.shares, id);
      await fs.mkdir(destination);
      let share;
      try {
        const content = await prepare(destination);
        share = { id, ...content, taskId, sharedAt: new Date().toISOString(), edition: this.edition };
        if (Buffer.byteLength(JSON.stringify(share, null, 2)) + 1 > MANIFEST_LIMIT) {
          throw new CalendarError('첨부 목록이 너무 깁니다. 파일 수를 줄여 다시 공유해 주세요.');
        }
        await writeJson(this.index, share);
      } catch (error) {
        await this.clearBundle(id).catch(() => {});
        throw error;
      }
      // Keep the previous files until the launcher accepts the request. Both
      // products use this writer lock. Readers can already resolve the new ID.
      if (launch) {
        try { await launch(share); }
        catch (error) {
          if (previous) await writeJson(this.index, previous);
          else await fs.unlink(this.index);
          await this.clearBundle(id).catch(() => {});
          throw error;
        }
      }
      if (previous) await this.clearBundle(previous.id).catch(() => {});
      return share;
    });
  }

  async current(id) {
    const { share } = await this.status();
    if (!share || share.id !== id) throw new CalendarError('공유한 업무가 바뀌었습니다. 창을 다시 열어 주세요.');
    return share;
  }

  async revoke(id) {
    return this.exclusive(async () => {
      const share = await this.current(id);
      await fs.unlink(this.index);
      await this.clearBundle(share.id).catch(() => {});
    });
  }

  async bundle(id) {
    await this.current(id);
    await folder(this.shares);
    return folder(path.join(this.shares, id));
  }

  async inboxFolder() {
    if (!this.inboxRoot) throw new CalendarError('브리티나 GOE 캘린더 연결을 골라 주세요.');
    await folder(this.root);
    await folder(path.dirname(this.inboxRoot));
    return folder(this.inboxRoot);
  }

  // Completed receipts are immutable in the MCP protocol. Keep only file metadata,
  // never a task or a lesson body. Re-open replaced files even for the same ID.
  receiptVersion(file, stat) {
    const version = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('/');
    return this.receipts.get(file) === version ? null : version;
  }

  rememberReceipt(file, version) {
    if (this.receipts.size < 4096 || this.receipts.has(file)) this.receipts.set(file, version);
  }

  async readInboxEntry(dir, id) {
    if (typeof id !== 'string' || !SUBMISSION_ID.test(id)) throw new CalendarError('받은 업무 파일 이름을 확인해 주세요.');
    const file = path.join(dir, id + '.json');
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > INBOX_FILE_LIMIT) throw new CalendarError('받은 업무 파일을 읽을 수 없습니다.');
    const version = this.receiptVersion(file, stat);
    if (!version) return null;
    const input = await fs.open(file, 'r');
    let record;
    try {
      const buffer = Buffer.alloc(INBOX_FILE_LIMIT + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await input.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > INBOX_FILE_LIMIT) throw new CalendarError('받은 업무 파일을 읽을 수 없습니다.');
      record = JSON.parse(buffer.toString('utf8', 0, length));
    } finally {
      await input.close();
    }
    if (record?.id !== id || !/^[a-f0-9]{64}$/.test(record.fingerprint) || !['queued', 'registered', 'dismissed'].includes(record.status)) {
      throw new CalendarError('받은 업무 파일을 읽을 수 없습니다.');
    }
    if (record.status !== 'queued') {
      this.rememberReceipt(file, version);
      return record;
    }
    if (typeof record.source !== 'string' || !record.source.trim() || record.source.length > 120 ||
      typeof record.receivedAt !== 'string' || !Number.isFinite(Date.parse(record.receivedAt))) {
      throw new CalendarError('받은 업무 파일을 읽을 수 없습니다.');
    }
    const items = normalizeProposals(record.items);
    if (!items.length) throw new CalendarError('받은 업무 파일에 등록할 항목이 없습니다.');
    return { ...record, items };
  }



  async takeInbox(store) {
    const dir = await this.inboxFolder().catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!dir) return [];
    const ids = [];
    for await (const entry of await fs.opendir(dir)) {
      if (entry.isFile() && entry.name.endsWith('.json') && SUBMISSION_ID.test(entry.name.slice(0, -5))) ids.push(entry.name.slice(0, -5));
    }
    if (!ids.length) return [];
    return this.exclusive(async () => {
      const queued = [];
      for (const id of ids) {
        const record = await this.readInboxEntry(dir, id).catch(() => null);
        if (record?.status === 'queued') queued.push(record);
      }
      queued.sort((left, right) => Date.parse(left.receivedAt) - Date.parse(right.receivedAt) || left.id.localeCompare(right.id));
      const results = [];
      for (const record of queued) {
        const previous = store.registeredAiInbox(record.id);
        if (previous.length) {
          await this.finishInboxEntry(dir, record, 'registered', previous.length).catch(() => {});
          continue;
        }
        const referenceDate = new Date(Date.parse(record.receivedAt) + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const fresh = record.items.filter(item => !store.hasSimilarTask(item.title, item.kind === '기한 없음' ? '' : item.date));
        const skipped = record.items.length - fresh.length;
        const tasks = fresh.length
          ? await store.registerMemo({ draft: { id: record.id, text: record.source, referenceDate }, items: fresh }, { aiInbox: true }) : [];
        await this.finishInboxEntry(dir, record, tasks.length ? 'registered' : 'dismissed', tasks.length).catch(() => {});
        results.push({ source: record.source, tasks, skipped });
      }
      return results;
    });
  }




  lessonsFile() {
    return this.inboxRoot && path.join(this.root, 'lessons-v1', path.basename(this.inboxRoot) + '.json');
  }

  lessonView(store, today = new Date()) {
    const plan = store.lessons;
    const mode = lessonModel.lessonMode(store.settings.profile);
    const schedule = plan[mode];
    const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ((today.getDay() + 6) % 7) - 7);
    const day = offset => {
      const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset);
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    };
    const days = [];
    for (let offset = 0; offset < 42; offset++) {
      const date = day(offset);
      const lessons = lessonModel.lessonsOn(date, schedule, plan.term, { changes: plan.changes, mode }).map(({ period, cell, changed }) => {
        const id = lessonModel.recordKey(mode, date, period);
        const record = plan.records[id];
        const parts = lessonModel.partsOf(cell);
        const time = plan.periodTimes?.[period - 1];
        return { lesson_id: id, period, time: time ? `${time[0]}-${time[1]}` : '', ...(parts.cls && { class: parts.cls }), subject: parts.subject,
          ...(changed && { changed_today: true }), memo: record?.memo || '', files: (record?.files || []).map(file => ({ name: file.name, path: file.path })) };
      });
      if (lessons.length) days.push({ date, weekday: lessonModel.WEEKDAYS[(new Date(date + 'T00:00').getDay() + 6) % 7], lessons });
    }
    return { mode: mode === 'subject' ? '교과' : '담임', from: day(0), to: day(41), days };
  }

  // CalendarStore replaces the plan on each edit. Keep one view until a new plan,
  // a profile change or a different local day changes the export window.
  currentLessons(store, today = new Date()) {
    const day = today.toDateString();
    const mode = lessonModel.lessonMode(store.settings.profile);
    const cached = this.lessonCache;
    if (cached && cached.plan === store.lessons && cached.mode === mode && cached.day === day) return cached;
    const view = this.lessonView(store, today);
    this.lessonCache = { plan: store.lessons, day, mode, view, text: JSON.stringify(view) };
    return this.lessonCache;
  }

  async publishLessons(store, enabled = true) {
    const file = this.lessonsFile();
    if (!file) return;
    if (!enabled) { await fs.rm(file, { force: true }).catch(() => {}); this.lastLessons = null; this.lessonCache = null; return; }
    const { view, text } = this.currentLessons(store);
    if (text === this.lastLessons) return;
    await folder(this.root, true);
    await folder(path.dirname(file), true);
    await writeJson(file, { ...view, updatedAt: new Date().toISOString() });
    this.lastLessons = text;
  }

  // save_lesson_note로 남긴 메모·자료를 수업에 붙인다. 메모는 기존 메모 뒤에 'AI · '로 시작하는 문단으로 덧붙인다.
  async takeLessonNotes(store) {
    if (!this.inboxRoot) return [];
    const dir = path.join(this.root, 'lesson-inbox-v1', path.basename(this.inboxRoot));
    const names = [];
    try {
      for await (const entry of await fs.opendir(dir)) {
        if (entry.isFile() && entry.name.endsWith('.json') && SUBMISSION_ID.test(entry.name.slice(0, -5))) names.push(entry.name);
      }
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const done = [];
    for (const name of names.sort()) {
      const file = path.join(dir, name);
      let record;
      try {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.size > INBOX_FILE_LIMIT) continue;
        const version = this.receiptVersion(file, stat);
        if (!version) continue;
        record = JSON.parse(await fs.readFile(file, 'utf8'));
        if (record?.id !== name.slice(0, -5)) continue;
        if (record.status === 'applied' || record.status === 'failed') this.rememberReceipt(file, version);
      } catch { continue; }
      if (record.status !== 'queued') continue;
      let status = 'applied', detail = '';
      try {
        const id = String(record.lesson_id || '');
        const note = String(record.note || '').trim().slice(0, 2000);
        const current = store.lessonRecord(id);
        if (!this.currentLessons(store).view.days.some(entry => entry.lessons.some(lesson => lesson.lesson_id === id))) throw new Error('수업을 찾지 못했습니다.');
        const paths = Array.isArray(record.files) ? record.files.filter(item => typeof item === 'string').slice(0, 10) : [];
        if (note) await store.setLessonRecord(id, { memo: [current.memo.trim(), 'AI · ' + note].filter(Boolean).join('\n\n') });
        let skipped = 0;
        for (const filePath of paths) await store.addLessonFiles(id, [filePath]).catch(() => { skipped++; });
        const [, date, period] = id.split('|');
        done.push({ date, period: Number(period), memo: !!note, files: paths.length - skipped, skipped });
      } catch (error) {
        status = 'failed';
        detail = String(error?.message || error).slice(0, 200);
      }
      await writeJson(file, { id: record.id, lesson_id: record.lesson_id, status, ...(detail && { detail }) }).catch(() => {});
    }
    return done;
  }

  finishInboxEntry(dir, { id, fingerprint }, status, count) {
    return writeJson(path.join(dir, id + '.json'), { id, fingerprint, status, count });
  }

  // mcp-clients.js가 Codex·Claude Code에 등록할 내용. 판 구분 서버만 옛 `calendar`를 지운다.
  clientTarget() {
    return { name: this.calendarServer, command: this.command, args: this.serverArgs,
      legacyCommand: this.serverArgs.length ? this.legacyCommand : null };
  }

  async checkBridge() {
    await this.installBridge({ rebuildSource: true });
    const messages = [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'calendar-check', version: '1' } } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list', params: {} }
    ];
    const input = messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n';
    try {
      const child = run(this.command, this.serverArgs, { windowsHide: true, timeout: 5000, maxBuffer: 128 * 1024 });
      child.child.stdin.on('error', () => {}); // A failed launch can close the pipe before the write.
      child.child.stdin.end(input);
      const { stdout } = await child;
      const replies = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
      const server = replies.find(reply => reply.id === 1)?.result?.serverInfo;
      const tools = replies.find(reply => reply.id === 2)?.result?.tools || [];
      const expectedName = this.serverArgs.length ? this.calendarServer : 'school-calendar';
      const expectedTools = ['list_shared_work', 'get_shared_work', 'read_shared_attachment', 'save_work_result'];
      if (this.serverArgs.length) expectedTools.push('send_tasks_to_inbox', 'get_lessons', 'save_lesson_note');
      if (server?.name !== expectedName || (this.serverArgs.length && server.title !== this.calendarName) ||
        !expectedTools.every(name => tools.some(tool => tool.name === name))) throw new Error('Unexpected MCP response');
      return true;
    } catch {
      throw new CalendarError('MCP 연결 프로그램이 응답하지 않았습니다. 캘린더를 다시 열고 확인해 주세요.');
    }
  }

  async setup(format, executables = {}) {
    const command = JSON.stringify(this.command);
    const name = this.calendarServer;
    const args = this.serverArgs;
    const server = { command: this.command, args };
    const toml = () => `[mcp_servers.${name}]\ncommand = ${command}\nargs = ${JSON.stringify(args)}\n`;
    const jsonConfig = () => JSON.stringify({ mcpServers: { [name]: server } }, null, 2);
    const setupRequest = () => {
      // PowerShell single-quoted arguments also handle spaces, dollar signs and apostrophes in a user profile path.
      const quote = value => "'" + value.replace(/['‘’‚‛]/g, match => "'" + match) + "'";
      const executable = [this.command, ...args].map(quote).join(' ');
      const codex = executables.codex ? '& ' + quote(executables.codex) : 'codex';
      const claude = executables.claude ? '& ' + quote(executables.claude) : 'claude';
      return [
        `이 Windows PC에서 지금 사용 중인 AI 앱에 ${this.calendarName} MCP를 연결해 주세요. 아래에서 현재 앱에 해당하는 방법으로 직접 등록하고 확인해 주세요.`,
        `서버 이름: ${name} / 전송: stdio / 인자: ${args.join(' ') || '없음'}`,
        '실행 파일: ' + this.command,
        '',
        `먼저 이 파일이 있는지 확인하고, 현재 앱에 ${name}가 이미 등록돼 있는지 조회하세요. 실행 파일과 인자가 모두 같으면 연결 확인으로 넘어가고, 이 이름의 설정이 다르면 기존 설정을 바꾸기 전에 알려 주세요.`,
        '',
        'PowerShell에서 현재 앱에 해당하는 명령만 사용하세요.',
        'Codex에서 현재 사용자 설정을 조회하고, 없으면 등록하세요.',
        `${codex} mcp get ${name} --json`,
        `${codex} mcp add ${name} -- ${executable}`,
        'Claude Code에서 조회하고, 없으면 모든 폴더에서 쓰도록 사용자 범위에 등록하세요.',
        `${claude} mcp get ${name}`,
        `${claude} mcp add --scope user --transport stdio ${name} -- ${executable}`,
        '',
        `등록한 뒤 다시 조회해 실행 파일 경로와 stdio 설정 및 인자를 확인하세요. 현재 채팅에서 ${name}의 도구 목록에 list_shared_work, save_work_result${args.length ? ', send_tasks_to_inbox, get_lessons, save_lesson_note' : ''}가 보이는지 확인하세요. 등록과 연결 중 어디까지 확인했는지 알려 주고, 새 채팅이나 앱을 다시 열어야 하면 다음 동작을 한 줄로 안내하세요. 연결 시험은 도구 목록 확인까지만 진행하세요. 사용자가 “${this.calendarName}”라고 하면 이 서버를 사용하세요.`
      ].join('\n');
    };
    const configs = {
      'ai-request': setupRequest,
      json: jsonConfig,
      claude: jsonConfig,
      codex: toml,
      grok: toml,
      vscode: () => JSON.stringify({ servers: { [name]: { type: 'stdio', ...server } } }, null, 2)
    };
    if (!Object.hasOwn(configs, format)) throw new CalendarError('AI 앱의 설정 형식을 골라 주세요.');
    if (args.length) await this.checkBridge();
    else await this.installBridge({ rebuildSource: true });
    return configs[format]();
  }

  async refreshInstalledBridges() {
    for (const command of new Set([this.legacyCommand, this.command])) {
      const installed = await fs.lstat(command).catch(() => null);
      if (installed?.isFile()) await this.installBridge({ legacy: command === this.legacyCommand }).catch(() => {});
    }
  }

  async installBridge({ rebuildSource = false, legacy = false } = {}) {
    const command = legacy ? this.legacyCommand : this.command;
    return this.exclusive(async () => {
      await folder(this.root, true);
      const installed = await fs.lstat(command).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (installed && !installed.isFile()) throw new CalendarError('AI 연결 프로그램의 위치를 확인해 주세요.');
      const packaged = path.join(__dirname, BRIDGE);
      const content = await fs.readFile(packaged).catch(async error => {
        if (error.code !== 'ENOENT') throw error;
        if (installed && !rebuildSource) return null;
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'calendar-mcp-build-'));
        try {
          const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
          await run(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
            path.resolve(__dirname, '..', 'tools', 'launcher', 'build-mcp.ps1'), '-OutputDirectory', directory],
          { windowsHide: true, timeout: 20000 });
          return await fs.readFile(path.join(directory, BRIDGE));
        } catch {
          throw new CalendarError('AI 연결 프로그램을 준비하지 못했습니다. 전체 설치 ZIP으로 캘린더를 다시 열어 주세요.');
        } finally {
          await fs.rm(directory, { recursive: true, force: true });
        }
      });
      if (!content || (installed && content.equals(await fs.readFile(command)))) return;
      const staging = path.join(this.root, `CalendarMcp-${randomUUID()}.tmp`);
      try {
        await fs.writeFile(staging, content, { flag: 'wx' });
        await fs.rename(staging, command);
      } catch (error) {
        if (!installed || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      } finally {
        await fs.unlink(staging).catch(() => {});
      }
    });
  }
}

module.exports = { McpShare, MCP_IDENTITIES };
