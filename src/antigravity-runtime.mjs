import {readFileSync, statSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, delimiter, dirname, isAbsolute, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {authenticateAntigravity, inspectAntigravity} from './antigravity-acp.mjs';
import {findAntigravitySystemProxy} from './antigravity-proxy.mjs';

const program = fileURLToPath(new URL('../', import.meta.url));
const binaryName = process.platform === 'win32' ? 'agy.exe' : 'agy';
const appDataName = 'antigravity-acp';
const envNames = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'LOCALAPPDATA', 'APPDATA',
  'HOME', 'USERPROFILE', 'HOMEPATH', 'HOMEDRIVE', 'USERNAME', 'LANG', 'LC_ALL', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']);

function findExecutable() {
  const override = process.env.PAPERSTUDIO_ANTIGRAVITY_EXE;
  const possible = override ? [override] : [
    join(program, 'antigravity', binaryName), join(program, 'dist', 'antigravity', binaryName),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'agy', 'bin', binaryName),
    process.env.HOME && join(process.env.HOME, '.local', 'bin', binaryName),
    ...(process.env.PATH || '').split(delimiter).filter(isAbsolute).map(folder => join(folder, binaryName)),
  ];
  return possible.find(file => {
    if (!file || !isAbsolute(file)) return false;
    try { return statSync(file).isFile(); } catch { return false; }
  });
}

export function createAntigravityRuntime(dataDir) {
  const profile = resolve(dataDir, 'antigravity-profile');
  const configDir = join(profile, appDataName);
  const readiness = join(profile, 'paperstudio-models.json');
  const settings = {auth: {type: 'oauth-personal'}, agentMode: '', allowNonWorkspaceAccess: false, enableTerminalSandbox: true, historySize: 0,
    toolPermission: 'strict', permissions: {deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)']}};
  let profileReady;
  let active;
  const anonymous = {signedIn: false, models: []};
  let result = anonymous;
  try {
    const saved = JSON.parse(readFileSync(readiness, 'utf8'));
    if (saved.signedIn === true && Array.isArray(saved.models) &&
      saved.models.every(model => typeof model?.id === 'string' && typeof model.name === 'string')) {
      result = {signedIn: true, models: saved.models, defaultModel: typeof saved.defaultModel === 'string' ? saved.defaultModel : undefined};
    }
  } catch { /* First launch or invalid cached model list. */ }
  let message = '';

  async function saveReadiness() {
    const temporary = `${readiness}.${randomUUID()}.tmp`;
    try {
      await mkdir(profile, {recursive: true});
      await writeFile(temporary, JSON.stringify(result), {mode: 0o600});
      await rename(temporary, readiness);
    } catch {
      await rm(temporary, {force: true}).catch(() => {});
    }
  }

  async function invalidate() {
    result = anonymous;
    message = '请先登录 Google 账号。';
    await saveReadiness();
  }

  function prepareProfile() {
    profileReady ??= (async () => {
      await mkdir(join(configDir, 'config'), {recursive: true});
      await Promise.all([
        writeFile(join(configDir, 'settings.json'), JSON.stringify(settings), {mode: 0o600}),
        writeFile(join(configDir, 'config', 'hooks.json'), JSON.stringify({hooks: {}}), {mode: 0o600}),
        writeFile(join(configDir, 'config', 'mcp_config.json'), JSON.stringify({mcpServers: {}}), {mode: 0o600}),
      ]);
    })().catch(error => {
      profileReady = undefined;
      throw error;
    });
    return profileReady;
  }

  function status() {
    const installed = Boolean(findExecutable());
    return {installed, signedIn: installed && result.signedIn, signingIn: active?.kind === 'login',
      checking: active?.kind === 'check', models: installed ? result.models : [],
      defaultModel: installed ? result.defaultModel : undefined, message};
  }

  async function options() {
    const executable = findExecutable();
    if (!executable) throw new Error('没有找到 Google Antigravity CLI。');
    await prepareProfile();
    const temp = await realpath(tmpdir());
    const scratch = await mkdtemp(join(temp, 'paperstudio-agy-'));
    const cwd = join(scratch, 'workspace');
    await mkdir(cwd);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => envNames.has(key.toUpperCase())));
    if (!Object.entries(env).some(([key, value]) => key.toUpperCase() === 'HTTPS_PROXY' && value)) {
      const proxy = await findAntigravitySystemProxy();
      if (proxy) env.HTTPS_PROXY = proxy;
    }
    Object.assign(env, process.platform === 'win32' ? {TEMP: scratch, TMP: scratch} : {TMPDIR: scratch});
    return {executable, args: ['acp', '--gemini-dir', profile, '--app-data-dir', appDataName, '--sandbox', '--disable-telemetry',
      '--include-default-customizations=false', '--log-file', join(scratch, 'acp.log')],
      cwd, env, cleanup: async () => {
        if (dirname(scratch) === temp && basename(scratch).startsWith('paperstudio-agy-')) {
          await rm(scratch, {recursive: true, force: true}).catch(() => {});
        }
      }};
  }

  function run(kind) {
    const controller = new AbortController();
    const task = {kind, controller};
    active = task;
    message = '';
    task.promise = (async () => {
      let invocation;
      try {
        invocation = await options();
        if (kind === 'login') await authenticateAntigravity({...invocation, timeoutMs: 5 * 60 * 1000}, controller.signal);
        result = await inspectAntigravity({...invocation, timeoutMs: 30_000}, controller.signal);
        if (!result.signedIn) message = '请先登录 Google 账号。';
        await saveReadiness();
      } catch {
        if (!controller.signal.aborted) {
          message = kind === 'login' ? 'Google 登录未完成，请重新打开登录。' : 'CLI 检查失败，请确认 Antigravity CLI 版本及网络。';
        }
      } finally {
        await invocation?.cleanup();
        if (active === task) active = undefined;
      }
      return status();
    })();
    return task;
  }

  async function check() {
    if (!findExecutable() || active?.kind === 'login') return status();
    return (active ?? run('check')).promise;
  }

  async function login() {
    if (!findExecutable()) throw new Error('没有找到 Google Antigravity CLI。');
    if (active?.kind === 'check') await active.promise;
    if (!active) run('login');
    return status();
  }

  async function close() {
    const task = active;
    task?.controller.abort();
    await task?.promise;
  }

  return {status, options, check, login, invalidate, close};
}
