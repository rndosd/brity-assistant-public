'use strict';





const os = require('node:os');
const { spawn } = require('node:child_process');
const { codexCommand } = require('./codex-cli');
const { claudeEnv } = require('./claude-cli');

const LEGACY_NAME = 'calendar';
const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
const sameArgs = (a, b) => (a || []).join(' ') === (b || []).join(' ');

function runCli(file, args, { env, timeoutMs = 60_000, verbatim = false } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(file, args, { windowsHide: true, cwd: os.homedir(), env, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: verbatim });
    } catch (error) { resolve({ code: -1, stdout: '', stderr: String(error?.message || error) }); return; }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { if (stdout.length < 256 * 1024) stdout += chunk; });
    child.stderr.on('data', chunk => { if (stderr.length < 64 * 1024) stderr += chunk; });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', error => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr || String(error?.message || error) }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
  });
}

// 실행 방법만 앱마다 다르다. run(args)는 { code, stdout, stderr }를 돌려준다.
function codexRunner(executable, run = runCli) {
  return args => {
    // The npm shim joins arguments for cmd.exe. Protect paths containing spaces or &.
    if (/\.cmd$/i.test(executable)) {
      if ([executable, ...args].some(value => /["%\r\n!]/.test(value))) throw new Error('실행 경로의 특수문자를 확인해 주세요.');
      args = args.map(value => /[\s&|<>()^]/.test(value) ? '"' + value + '"' : value);
    }
    const { file, args: full, verbatim } = codexCommand(executable, args);
    return run(file, full, { verbatim });
  };
}
function claudeRunner(executable, run = runCli) {
  return args => run(executable, args, { env: claudeEnv(process.env) });
}

// codex mcp get <name> --json: 없으면 종료 코드 1.
async function codexEntry(cli, name) {
  const result = await cli(['mcp', 'get', name, '--json']);
  if (result.code !== 0) return null;
  try {
    const entry = JSON.parse(result.stdout);
    return { command: entry.transport?.command, args: entry.transport?.args || [] };
  } catch { return null; }
}

// claude mcp get <name>: 사람이 읽는 글. "Scope: User config", "Command: …", "Args: …", "claude mcp remove <name> -s user".
async function claudeEntry(cli, name) {
  const result = await cli(['mcp', 'get', name]);
  if (result.code !== 0) return null;
  const line = label => result.stdout.match(new RegExp('^\\s*' + label + ':[ \\t]*(.*)$', 'm'))?.[1]?.trim() ?? '';
  const scope = result.stdout.match(/mcp remove \S+ -s (\w+)/)?.[1] || (/user config/i.test(line('Scope')) ? 'user' : '');
  const args = line('Args');
  return { command: line('Command'), args: args ? args.split(/\s+/) : [], scope };
}

class McpClients {
  // target: { name, command, args, legacyCommand }. executables: { codex, claude } (없으면 그 앱은 건너뜀).
  constructor(target, executables, { run = runCli } = {}) {
    this.target = target;
    this.clients = {};
    if (executables.codex) this.clients.codex = { cli: codexRunner(executables.codex, run), entry: codexEntry };
    if (executables.claude) this.clients.claude = { cli: claudeRunner(executables.claude, run), entry: claudeEntry };
  }

  matches(entry, claude) {
    return !!entry && same(entry.command, this.target.command) && sameArgs(entry.args, this.target.args) && (!claude || entry.scope === 'user');
  }

  // 앱마다 'connected' | 'missing' | 'different' | 'failed'. 설치되지 않은 앱은 빠진다.
  async status() {
    const result = {};
    await Promise.all(Object.entries(this.clients).map(async ([app, client]) => {
      try {
        const entry = await client.entry(client.cli, this.target.name);
        result[app] = this.matches(entry, app === 'claude') ? 'connected' : entry ? 'different' : 'missing';
      } catch { result[app] = 'failed'; }
    }));
    return result;
  }

  // 앱마다 'same' | 'added' | 'updated' | 'failed'(+ detail). 실패해도 다른 앱은 계속한다.
  async connect(selected) {
    const result = {};
    for (const [app, client] of Object.entries(this.clients)) {
      if (selected !== undefined && selected !== app) continue;
      try { result[app] = await this[app](client); }
      catch (error) { result[app] = 'failed'; result[app + 'Detail'] = String(error?.message || error).slice(0, 300); }
    }
    return result;
  }

  async disconnectManaged(app) {
    return this.target.managed ? this.disconnectMatching(app) : false;
  }

  async disconnectMatching(app) {
    if (!Object.hasOwn(this.clients,app)) return false;
    const { cli, entry: read } = this.clients[app];
    const { name } = this.target;
    const entry = await read(cli, name);
    if (!entry || !this.matches(entry, app === 'claude')) return false;
    await this.must(cli(['mcp', 'remove', name, ...(app === 'claude' ? ['-s', 'user'] : [])]));
    return !(await read(cli, name));
  }

  async codex({ cli, entry: read }) {
    const { name, command, args } = this.target;
    await this.dropLegacy(cli, read, entry => ['mcp', 'remove', LEGACY_NAME]);
    const entry = await read(cli, name);
    if (this.matches(entry)) return 'same';
    if (entry && this.target.managed) throw new Error('같은 이름의 다른 연결이 있습니다.');
    if (entry) await this.must(cli(['mcp', 'remove', name]));
    await this.must(cli(['mcp', 'add', name, ...(this.target.managed ? ['--env', 'ELECTRON_RUN_AS_NODE=1'] : []), '--', command, ...args]));
    if (!this.matches(await read(cli, name))) throw new Error('등록한 뒤 다시 조회했지만 설정이 다릅니다.');
    return entry ? 'updated' : 'added';
  }

  async claude({ cli, entry: read }) {
    const { name, command, args } = this.target;
    await this.dropLegacy(cli, read, entry => ['mcp', 'remove', LEGACY_NAME, ...(entry.scope ? ['-s', entry.scope] : [])]);
    const entry = await read(cli, name);
    if (this.matches(entry, true)) return 'same';
    if (entry && this.target.managed) throw new Error('같은 이름의 다른 연결이 있습니다.');

    if (entry) await this.must(cli(['mcp', 'remove', name, ...(entry.scope ? ['-s', entry.scope] : [])]));
    const config = JSON.stringify({ type: 'stdio', command, args,
      ...(this.target.managed && { env: { ELECTRON_RUN_AS_NODE: '1' } }) });
    await this.must(cli(['mcp', 'add-json', '--scope', 'user', name, config]));
    if (!this.matches(await read(cli, name), true)) throw new Error('등록한 뒤 다시 조회했지만 설정이 다릅니다.');
    return entry ? 'updated' : 'added';
  }

  // 옛 `calendar`는 이 캘린더의 옛 연결 프로그램을 가리킬 때만 지운다(같은 이름의 다른 서버는 두기).
  async dropLegacy(cli, read, removeArgs) {
    if (!this.target.legacyCommand) return;
    const entry = await read(cli, LEGACY_NAME).catch(() => null);
    if (entry && same(entry.command, this.target.legacyCommand)) await cli(removeArgs(entry));
  }

  async must(promise) {
    const result = await promise;
    if (result.code !== 0) throw new Error((result.stderr || result.stdout || '종료 코드 ' + result.code).trim());
    return result;
  }
}

module.exports = { McpClients, runCli, codexEntry, claudeEntry };
