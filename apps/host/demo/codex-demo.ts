// Demo mode for trying Sotdae without an agent account: runs sotdae-host with
// the real, unmodified Codex CLI, whose model is a local stand-in that replies
// from a fixed script. Codex reaches it through its documented custom model
// provider setting (`model_providers` in config.toml), in a CODEX_HOME of its
// own, so the user's Codex login and settings are never read. The host gets
// only an allow-listed environment (no vendor keys or tokens) and offers only
// Codex and a shell.
//
//   node apps/host/demo/codex-demo.ts [--dir /tmp/sotdae-demo] [--name demo-mac]
//                                     [--port 7311] [--model-port 18080]
//
// The scripted turn asks to run a command outside the sandbox, which needs
// approval (answer on the phone or in the terminal), then edits a file inside
// the project, which shows as a diff. Later prompts get a short canned reply.
// See docs/adapters.md.
import { spawn } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/sotdae-demo' },
    name: { type: 'string', default: 'demo-mac' },
    port: { type: 'string', default: '7311' },
    'model-port': { type: 'string', default: '18080' },
  },
});
const modelPort = Number(values['model-port']);
if (!Number.isInteger(modelPort) || modelPort < 1 || modelPort > 65535) throw new Error('--model-port must be 1-65535');

// One step per model request of the first turn, chosen by how many tool calls
// the turn has made so far.
type Step = { say?: string; command?: string; why?: string };
const PATCH = [
  "apply_patch <<'PATCH'",
  '*** Begin Patch',
  '*** Update File: hello.py',
  '@@',
  ' def hello():',
  "-    return 'hi'",
  "+    return 'hello, world'",
  '*** End Patch',
  'PATCH',
].join('\n');
const FIRST_TURN: Step[] = [
  { say: 'I will add a notes file and update the greeting in hello.py.', command: 'touch NOTES.md', why: 'Create NOTES.md in the project?' },
  { command: PATCH },
  { say: "Done. I created `NOTES.md` and changed `hello()` to return `'hello, world'`." },
];

// --- The project, the Codex home, and the host's state, all under --dir. ---
const dir = resolve(values.dir);
for (const sub of ['project', 'codex-home', 'state']) mkdirSync(join(dir, sub), { recursive: true });
// Codex reports paths with symlinks resolved (macOS /tmp is /private/tmp).
const project = realpathSync(join(dir, 'project'));
writeFileSync(join(project, 'hello.py'), "def hello():\n    return 'hi'\n");
const codexHome = join(dir, 'codex-home');
writeFileSync(
  join(codexHome, 'config.toml'),
  `# Written by apps/host/demo/codex-demo.ts.
model = "demo-model"
model_provider = "sotdae-demo"
approval_policy = "on-request"
sandbox_mode = "workspace-write"

[model_providers.sotdae-demo]
name = "Sotdae demo script"
base_url = ${JSON.stringify(`http://127.0.0.1:${modelPort}/v1`)}
env_key = "SOTDAE_DEMO_KEY"
request_max_retries = 0
stream_max_retries = 0

[projects.${JSON.stringify(project)}]
trust_level = "trusted"
`,
);

// --- The scripted model: the streaming Responses API, as Codex calls it. ---
interface InputItem {
  type?: string;
  role?: string;
  content?: { text?: string }[];
}

function event(res: ServerResponse, type: string, data: object): void {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}

let responses = 0;
function reply(input: InputItem[], res: ServerResponse): void {
  const text = (item: InputItem) => item.content?.[0]?.text ?? '';
  // Prompts the user typed; Codex's own context arrives as tagged user messages.
  const prompts = input.filter((item) => item.type === 'message' && item.role === 'user' && !text(item).startsWith('<'));
  const last = prompts.at(-1);
  const callsSince = last ? input.slice(input.lastIndexOf(last)).filter((item) => item.type === 'function_call').length : 0;
  let step: Step;
  if (last && text(last).startsWith('Generate a concise, single-line task title')) step = { say: 'Demo task' };
  else if (prompts.length <= 1) step = FIRST_TURN[Math.min(callsSince, FIRST_TURN.length - 1)]!;
  else step = { say: 'This is the Sotdae demo model; it only knows the first scripted turn. Restart the demo to run it again.' };

  const id = `resp_${++responses}`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  event(res, 'response.created', { response: { id, status: 'in_progress', output: [] } });
  const output: object[] = [];
  if (step.say) {
    const message = { type: 'message', id: `msg_${responses}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: step.say, annotations: [] }] };
    event(res, 'response.output_item.added', { output_index: output.length, item: { ...message, status: 'in_progress', content: [] } });
    for (const delta of step.say.match(/.{1,16}/gs) ?? []) {
      event(res, 'response.output_text.delta', { output_index: output.length, content_index: 0, item_id: message.id, delta });
    }
    event(res, 'response.output_item.done', { output_index: output.length, item: message });
    output.push(message);
  }
  if (step.command) {
    const args = { cmd: step.command, ...(step.why ? { sandbox_permissions: 'require_escalated', justification: step.why } : {}) };
    const call = { type: 'function_call', id: `fc_${responses}`, call_id: `call_${responses}`, name: 'exec_command', arguments: JSON.stringify(args), status: 'completed' };
    event(res, 'response.output_item.added', { output_index: output.length, item: call });
    event(res, 'response.output_item.done', { output_index: output.length, item: call });
    output.push(call);
  }
  const usage = { input_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 0 };
  event(res, 'response.completed', { response: { id, status: 'completed', output, usage } });
  res.end();
}

const model = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk: Buffer) => (body += chunk.toString()));
  req.on('end', () => {
    if (req.method !== 'POST' || !req.url?.endsWith('/responses')) return void res.writeHead(404).end('{}');
    try {
      reply((JSON.parse(body) as { input?: InputItem[] }).input ?? [], res);
    } catch (error) {
      res.writeHead(400).end(JSON.stringify({ error: { message: String(error) } }));
    }
  });
});
model.listen(modelPort, '127.0.0.1');

// --- The host, with the demo project as its home directory. ---
const cli = new URL('../bin/sotdae-host.js', import.meta.url).pathname;
const state = join(dir, 'state');
// Only what a terminal and Codex need: no API keys, tokens, or other settings
// of the user's own shell reach the demo host or its sessions.
const KEPT_ENV = /^(PATH|TERM|COLORTERM|LANG|LC_[A-Z]+|TZ|TMPDIR|USER|LOGNAME|SHELL)$/;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => KEPT_ENV.test(key)));
const host = spawn(
  process.execPath,
  [cli, 'start', '--state-dir', state, '--name', values.name, '--port', values.port, '--presets', 'codex,shell'],
  { stdio: 'inherit', env: { ...env, HOME: project, CODEX_HOME: codexHome, SOTDAE_DEMO_KEY: 'demo' } },
);
console.log(`Demo project: ${project}
The demo host listens on all interfaces, like a real one, and a paired phone
can run commands in its shell sessions as you.
Pair a phone from another terminal:
  node ${cli} pair --state-dir ${state}
Then start a Codex session and send any prompt.`);

const stop = () => host.kill('SIGINT');
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
host.on('exit', (code) => {
  model.close();
  process.exit(code ?? 0);
});
