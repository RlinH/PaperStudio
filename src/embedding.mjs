import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { serviceError } from './studio-db.mjs';

export function createEmbeddingWorker(modelPath) {
  const configured = typeof modelPath === 'string' && isAbsolute(modelPath) && !modelPath.startsWith('\\\\');
  let child;
  let pending;
  let sequence = 0;

  function disconnect(cause) {
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(cause);
      pending = undefined;
    }
    if (child) {
      const previous = child;
      child = undefined;
      previous.kill();
    }
  }

  function launch() {
    const bundled = fileURLToPath(new URL('./embedding.py', import.meta.url));
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(?:path|systemroot|windir|temp|tmp|tmpdir|userprofile|appdata|localappdata|home|lang|lc_all|ld_library_path|dyld_library_path)$/i.test(name)));
    const runner = spawn('python', ['-I', '-X', 'utf8', bundled, modelPath], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...inherited, USE_TF: '0', USE_FLAX: '0', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
    });
    child = runner;
    const failure = () => {
      if (runner === child) disconnect(serviceError('本地语义模型无法加载，请检查 Python、PyTorch、Transformers 和 safetensors 模型目录', 503, 'EMBEDDING_UNAVAILABLE'));
    };
    runner.once('error', failure);
    runner.once('close', failure);
    runner.stdin.on('error', failure);
    const lines = createInterface({ input: runner.stdout });
    lines.on('line', (line) => {
      if (runner !== child || !pending) return;
      const active = pending;
      try {
        const data = JSON.parse(line);
        if (data.id !== active.id || !/^[a-f\d]{64}$/.test(data.version) || !Number.isInteger(data.dimensions) ||
            data.dimensions < 1 || data.dimensions > 1024 || !Array.isArray(data.vectors) || data.vectors.length !== active.count) throw new Error();
        const vectors = data.vectors.map((vector) => Buffer.from(vector, 'base64'));
        if (vectors.some((vector) => vector.length !== data.dimensions * 4)) throw new Error();
        pending = undefined;
        clearTimeout(active.timer);
        active.resolve({ version: data.version, vectors });
      } catch {
        failure();
      }
    });
  }

  async function run(texts) {
    if (!configured) throw serviceError('语义检索需要设置 PAPERSTUDIO_EMBEDDING_MODEL 为本机模型绝对目录', 503, 'EMBEDDING_UNCONFIGURED');
    if (pending) throw serviceError('本机语义模型正在处理上一次请求', 429, 'EMBEDDING_BUSY');
    if (!child) launch();
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => disconnect(serviceError('本地语义模型处理超时', 504, 'EMBEDDING_TIMEOUT')), 30_000);
      pending = { id, count: texts.length, timer, resolve, reject };
      child.stdin.write(`${JSON.stringify({ id, texts })}\n`);
    });
  }

  return { configured, run, close: () => disconnect(serviceError('本地语义任务已取消', 409, 'CANCELLED')) };
}
