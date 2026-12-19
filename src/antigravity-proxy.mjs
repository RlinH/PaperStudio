import {execFile} from 'node:child_process';
import {join} from 'node:path';

const googleOAuthUrl = 'https://oauth2.googleapis.com/token';
const readWindowsProxy = `
$ErrorActionPreference = 'Stop'
$proxy = [System.Net.WebRequest]::GetSystemWebProxy().GetProxy($destination)
if ($proxy -and $proxy -ne $destination) { [Console]::Write($proxy.AbsoluteUri) }
`;

export async function findWindowsSystemProxy(destination = googleOAuthUrl, signal) {
  if (process.platform !== 'win32') return '';

  const target = new URL(destination);
  const encoded = Buffer.from(target.href).toString('base64');
  const script = `$destination = [Uri]([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))\n${readWindowsProxy}`;
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const output = await new Promise(resolve => {
    execFile(executable, ['-NoProfile', '-NonInteractive', '-Command', script],
      {windowsHide: true, timeout: 5000, maxBuffer: 4096, signal},
      (error, stdout) => resolve(error ? '' : stdout.trim()));
  });
  const proxy = URL.parse(output);
  if (proxy && ['http:', 'https:'].includes(proxy.protocol) && !proxy.username && !proxy.password &&
      !proxy.search && !proxy.hash && proxy.pathname === '/' && proxy.host !== target.host) {
    return proxy.origin;
  }
  return '';
}

export {findWindowsSystemProxy as findAntigravitySystemProxy};
