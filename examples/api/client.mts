export async function call<T>(path: string, payload?: unknown): Promise<T> {
  const port = Number(process.env.PAPERSTUDIO_PORT || 17890);
  const token = process.env.PAPERSTUDIO_AGENT_TOKEN;
  if (!token || token.length < 32) throw new Error('Set PAPERSTUDIO_AGENT_TOKEN.');
  const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
    method: payload === undefined ? 'GET' : 'POST',
    headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`PaperStudio response: ${response.status}`);
  return response.json() as Promise<T>;
}

console.log(await call<{id: string; name: string}[]>('/projects'));
