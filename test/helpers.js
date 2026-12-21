import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Spawn `node src/main.ts` on an ephemeral port and resolve once it prints its port. */
export async function startServer(extraEnv = {}) {
  const env = { ...process.env };
  delete env.PORT;
  delete env.FORGE_ENV_URL;
  delete env.FORGE_SHOP_TOKEN;
  delete env.FORGE_EVALUATOR_TOKEN;
  Object.assign(env, extraEnv);

  const child = spawn(process.execPath, ['src/main.ts'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`server did not start within 10s\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 10_000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const match = /\[entry\] listening on port (\d+)/.exec(stdout);
      const ready = env.FORGE_ENV_URL ? Boolean(match) : Boolean(match && stdout.includes('standalone mode'));
      if (ready) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });

    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`server exited before listening (code=${code}, signal=${signal})\nstdout: ${stdout}\nstderr: ${stderr}`));
    });
  });

  const stop = async () => {
    if (child.exitCode !== null || child.killed) return;
    await new Promise((resolve) => {
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
    });
  };

  return {
    child,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    getOutput: () => ({ stdout, stderr }),
    stop,
  };
}
