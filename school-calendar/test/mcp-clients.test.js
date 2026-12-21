'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { McpClients } = require('../mcp-clients');

const legacy = 'C:\\Users\\T\\AppData\\Local\\MessengerCalendar-MCP\\CalendarMcp.exe';
const target = { name: 'goe_calendar', command: 'C:\\Users\\T\\AppData\\Local\\MessengerCalendar-MCP\\CalendarMcp-Branded.exe', args: ['--edition=goe'], legacyCommand: legacy };

// 가짜 Codex·Claude Code: 등록 내용을 메모리에 두고 실제 CLI와 같은 꼴로 답한다.
function fakeCli() {
  const codex = new Map();
  const claude = new Map(); // name -> { scope, command, args }
  const calls = [];
  const run = async (file, args) => {
    calls.push([file.includes('claude') ? 'claude' : 'codex', ...args]);
    const [, verb, name] = args;
    if (file.includes('codex')) {
      if (verb === 'get') return codex.has(name)
        ? { code: 0, stdout: JSON.stringify({ name, transport: { type: 'stdio', ...codex.get(name) } }) }
        : { code: 1, stdout: '', stderr: `Error: No MCP server named '${name}' found.` };
      if (verb === 'remove') { codex.delete(name); return { code: 0, stdout: '' }; }
      if (verb === 'add') { const rest = args.slice(args.indexOf('--') + 1); codex.set(name, { command: rest[0], args: rest.slice(1) }); return { code: 0, stdout: '' }; }
    } else {
      if (verb === 'get') {
        const entry = claude.get(name);
        if (!entry) return { code: 1, stdout: '', stderr: `No MCP server named "${name}".` };
        return { code: 0, stdout: `${name}:\n  Scope: ${entry.scope === 'user' ? 'User config (available in all your projects)' : 'Local config'}\n  Type: stdio\n  Command: ${entry.command}\n  Args: ${entry.args.join(' ')}\n\nTo remove this server, run: claude mcp remove ${name} -s ${entry.scope}\n` };
      }
      if (verb === 'remove') { claude.delete(name); return { code: 0, stdout: '' }; }
      if (verb === 'add-json') {
        const config = JSON.parse(args.at(-1));
        claude.set(args.at(-2), { scope: args[args.indexOf('--scope') + 1], command: config.command, args: config.args });
        return { code: 0, stdout: '' };
      }
    }
    return { code: 2, stdout: '', stderr: 'unknown' };
  };
  return { codex, claude, calls, run };
}

const executables = { codex: 'C:\\x\\codex.exe', claude: 'C:\\x\\claude.exe' };

test('연결하면 두 앱에 등록하고, 옛 calendar와 local 범위 등록을 정리한다', async () => {
  const cli = fakeCli();
  cli.codex.set('calendar', { command: legacy, args: [] });
  cli.claude.set('calendar', { scope: 'local', command: legacy.toLowerCase(), args: [] });
  cli.claude.set('goe_calendar', { scope: 'local', command: 'C:\\old.exe', args: [] });
  const clients = new McpClients(target, executables, { run: cli.run });
  assert.deepEqual(await clients.status(), { codex: 'missing', claude: 'different' });
  assert.deepEqual(await clients.connect(), { codex: 'added', claude: 'updated' });
  assert.equal(cli.codex.has('calendar'), false);
  assert.equal(cli.claude.has('calendar'), false);
  assert.deepEqual(cli.claude.get('goe_calendar'), { scope: 'user', command: target.command, args: ['--edition=goe'] });
  assert.deepEqual(await clients.status(), { codex: 'connected', claude: 'connected' });
  const before = cli.calls.length;
  assert.deepEqual(await clients.connect(), { codex: 'same', claude: 'same' });
  assert.ok(!cli.calls.slice(before).some(call => ['add', 'add-json', 'remove'].includes(call[2])), '같으면 바꾸지 않는다');
});

test('다른 서버를 가리키는 calendar는 지우지 않는다', async () => {
  const cli = fakeCli();
  cli.codex.set('calendar', { command: 'C:\\other\\server.exe', args: [] });
  await new McpClients(target, executables, { run: cli.run }).connect();
  assert.ok(cli.codex.has('calendar'));
});

test('설치되지 않은 앱은 건너뛰고, 한쪽 실패가 다른 쪽을 막지 않는다', async () => {
  const cli = fakeCli();
  const failing = async (file, args) => file.includes('codex') && args[1] === 'add' ? { code: 1, stdout: '', stderr: 'config locked' } : cli.run(file, args);
  const result = await new McpClients(target, executables, { run: failing }).connect();
  assert.equal(result.codex, 'failed');
  assert.match(result.codexDetail, /config locked/);
  assert.equal(result.claude, 'added');
  assert.deepEqual(await new McpClients(target, { claude: executables.claude }, { run: cli.run }).status(), { claude: 'connected' });
});

test('앱을 지정하면 해당 앱의 기본 연결만 등록하고 현재 설치와 일치할 때만 해제한다',async()=>{
  const cli=fakeCli();
  const clients=new McpClients(target,executables,{run:cli.run});
  assert.deepEqual(await clients.connect('codex'),{codex:'added'});
  assert.equal(cli.claude.size,0);
  assert.deepEqual(await clients.connect('claude'),{claude:'added'});
  assert.equal(await clients.disconnectMatching('claude'),true);
  assert.equal(cli.codex.has(target.name),true);
  cli.codex.get(target.name).command='other.exe';
  assert.equal(await clients.disconnectMatching('codex'),false);
  assert.equal(cli.codex.get(target.name).command,'other.exe');
  assert.deepEqual(await clients.connect('other'),{});
});
