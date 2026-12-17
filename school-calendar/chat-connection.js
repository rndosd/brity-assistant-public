'use strict';

// The ordinary shared-card bridge is independent. Only an explicit choice in
// Settings creates a search registration, one grant per installation + client.
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomBytes, createHash } = require('node:crypto');
const { CalendarError } = require('./store');
const { McpClients } = require('./mcp-clients');

const clients = ['codex', 'claude'];
const digest = text => createHash('sha256').update(text).digest('hex');
function check(ok, message = '캘린더 설정에서 채팅 연결을 다시 적용해 주세요.') {
  if (!ok) throw new CalendarError(message);
}

async function readGrant(file) {
  const stat = await fs.lstat(file);
  check(stat.isFile() && stat.nlink === 1 && stat.size < 32768);
  const { info, proof } = JSON.parse(await fs.readFile(file, 'utf8'));
  check(info && clients.includes(info.client) && ['goe', 'brity'].includes(info.edition) &&
    ['read', 'edit', 'send'].includes(info.level) && (info.level !== 'send' || info.edition === 'brity') &&
    [info.dataDir, info.inboxDir].every(v => typeof v === 'string' && path.isAbsolute(v)) &&
    /^[a-f0-9]{64}$/.test(info.token) && typeof proof === 'string');
  return { info, proof, hash: digest(JSON.stringify(info)) };
}

// Never put the app's local editing key in argv, a prompt or an agent config.
// Recheck at each tool call so switching off also invalidates open sessions.
async function managedOptions(file) {
  check(path.isAbsolute(file));
  const { info, hash } = await readGrant(file);
  const { edition, dataDir, inboxDir, level, token } = info;
  const authorize = async () => {
    try { return (await readGrant(file)).hash === hash; } catch { return false; }
  };
  const live = level === 'read' ? null : require('./chat-live').connectLive({ edition, dataDir, token });
  return { edition, dataDir, inboxDir, live, allowSend: level === 'send', authorize };
}

class ChatConnection {
  constructor({ folder, store, edition, executables, protect, unprotect, start, command = process.execPath, run }) {
    this.store = store;
    this.edition = edition;
    this.folder = path.join(folder, 'chat-v1', edition + '-' + digest(store.dataDir).slice(0, 20));
    this.executables = executables;
    this.protect = protect;
    this.unprotect = unprotect;
    this.start = start;
    this.command = command;
    this.run = run;
    this.active = new Map();
    this.closed = false;
    this.busy = false;
  }

  file(client) {
    check(clients.includes(client));
    return path.join(this.folder, client + '.json');
  }

  config(client) {
    const command = this.command;
    const args = [path.join(__dirname, 'chat-mcp.js'), '--managed', this.file(client)];
    const name = this.edition + '_calendar_search';
    return new McpClients({ name, command, args, managed: true }, { [client]: this.executables()[client] }, { run: this.run });
  }

  closeOne(client) {
    this.active.get(client)?.server?.close();
    this.active.delete(client);
  }

  close() {
    this.closed = true;
    for (const client of clients) this.closeOne(client);
  }

  async activate(info) {
    const server = info.level === 'read' ? null :
      await this.start({ token: info.token, allowSend: info.level === 'send' });
    if (this.closed) {
      server?.close();
      throw new CalendarError('캘린더가 종료 중입니다.');
    }
    this.active.set(info.client, { server, level: info.level, inboxDir: info.inboxDir });
  }

  async restore() {
    for (const client of clients) {
      try {
        const { info, proof, hash } = await readGrant(this.file(client));
        check(info.client === client && info.edition === this.edition && info.dataDir === this.store.dataDir &&
          info.inboxDir === this.store.inboxDir && this.unprotect(proof) === hash);
        if (!this.closed) await this.activate(info);
      } catch (error) {
        if (error.code !== 'ENOENT') this.active.set(client, { level: 'error' });
      }
    }
  }

  status() {
    return Object.fromEntries(clients.map(client => {
      const state = this.active.get(client);
      return [client, !state ? 'off' : state.inboxDir === this.store.inboxDir ? state.level : 'error'];
    }));
  }

  async apply(client, level, allowSend = false) {
    check(clients.includes(client) && ['off', 'read', 'edit'].includes(level) && typeof allowSend === 'boolean' &&
      (!allowSend || (this.edition === 'brity' && level === 'edit')));
    check(!this.closed && !this.busy, '다른 채팅 연결을 변경하고 있습니다. 잠시 뒤 다시 눌러 주세요.');
    this.busy = true;
    try {
      const file = this.file(client);
      if (level === 'off') {
        // Revoke before invoking the CLI. A missing or broken CLI must not
        // leave the old grant usable in running chats.
        await fs.unlink(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
        this.closeOne(client);
        let removed = false;
        try { removed = await this.config(client).disconnectManaged(client); } catch { /* Locally revoked. */ }
        return { status: this.status(), removed };
      }
      // Revoking edit or send must still work when the CLI is no longer installed.
      // The registered executable and its arguments are identical across levels.
      const prior = this.status()[client];
      const downgrade = (prior === 'send' && !allowSend) || (prior === 'edit' && level === 'read');
      const config = downgrade ? null : this.config(client);
      check(downgrade || config.clients[client], '선택한 AI 앱을 찾지 못했습니다. 설치 상태를 확인해 주세요.');
      const info = { client, edition: this.edition, dataDir: this.store.dataDir, inboxDir: this.store.inboxDir,
        level: allowSend ? 'send' : level, token: randomBytes(32).toString('hex') };
      const proof = this.protect(digest(JSON.stringify(info)));
      await fs.mkdir(this.folder, { recursive: true, mode: 0o700 });
      check((await fs.lstat(this.folder)).isDirectory());
      const tmp = file + '.' + randomBytes(10).toString('hex') + '.tmp';
      await fs.writeFile(tmp, JSON.stringify({ info, proof }), { mode: 0o600, flag: 'wx' });
      try {
        // Keep previous permissions until the client registration succeeds.
        if (config) {
          const result = await config.connect();
          check(['added', 'same', 'updated'].includes(result[client]),
            'AI 앱 등록을 확인하지 못했습니다. 같은 이름의 다른 연결이 있는지 확인해 주세요.');
        }
        check(!this.closed);
        await fs.rename(tmp, file);
        this.closeOne(client);
        try { await this.activate(info); }
        catch (error) {
          await fs.unlink(file);
          throw error;
        }
      } finally {
        await fs.unlink(tmp).catch(() => {});
      }
      return { status: this.status() };
    } finally {
      this.busy = false;
    }
  }
}

module.exports = { ChatConnection, managedOptions };
