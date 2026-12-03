/**
 * Ejecución de scripts remotos mediante el cliente SSH del sistema.
 *
 * Decisiones de seguridad:
 * - `BatchMode=yes`: nunca se queda esperando una contraseña o un passphrase.
 *   Si la clave no está disponible, falla de forma explícita.
 * - El script se envía por la entrada estándar (`sh -s`) en lugar de viajar como
 *   argumento, así no hay interpolación de shell en la parte remota.
 * - El destino se valida antes (ver config.ts) y se pasa tras `--` para que no
 *   pueda interpretarse como una opción de SSH.
 * - La salida se acota y el proceso se mata al superar el tiempo máximo.
 */

import { spawn } from 'node:child_process';

export interface SshTarget {
  host: string;
  port?: number;
}

export interface SshOptions {
  executable: string;
  connectTimeoutSeconds: number;
  commandTimeoutSeconds: number;
  maxOutputBytes: number;
}

export interface SshResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  durationMs: number;
}

export const DEFAULT_SSH_OPTIONS: SshOptions = {
  executable: 'ssh',
  connectTimeoutSeconds: 8,
  commandTimeoutSeconds: 30,
  maxOutputBytes: 512 * 1024,
};

export function buildSshArgs(target: SshTarget, options: SshOptions): string[] {
  const args = [
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${options.connectTimeoutSeconds}`,
    '-o',
    'ServerAliveInterval=10',
    '-o',
    'ServerAliveCountMax=2',
  ];
  if (target.port !== undefined) {
    args.push('-p', String(target.port));
  }
  // `--` evita que un destino con forma de opción se interprete como tal.
  args.push('--', target.host, 'sh', '-s');
  return args;
}

export function runRemoteScript(
  target: SshTarget,
  script: string,
  options: SshOptions = DEFAULT_SSH_OPTIONS,
  signal?: AbortSignal,
): Promise<SshResult> {
  return new Promise<SshResult>((resolve, reject) => {
    const startedAt = Date.now();
    const args = buildSshArgs(target, options);

    const child = spawn(options.executable, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, LC_ALL: 'C' },
    });

    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const finish = (result: Omit<SshResult, 'durationMs'>): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ ...result, durationMs: Date.now() - startedAt });
    };

    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    };

    const killChild = (): void => {
      if (!child.killed) {
        child.kill('SIGKILL');
      }
    };

    const onAbort = (): void => {
      cancelled = true;
      killChild();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, Math.max(1, options.commandTimeoutSeconds) * 1000);

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const collect = (chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
      const remaining = options.maxOutputBytes - bytes;
      if (remaining <= 0) {
        truncated = true;
        return;
      }
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      if (slice.length < chunk.length) {
        truncated = true;
      }
      bytes += slice.length;
      if (stream === 'stdout') {
        stdout += slice.toString('utf8');
      } else {
        stderr += slice.toString('utf8');
      }
    };

    child.stdout.on('data', (chunk: Buffer) => collect(chunk, 'stdout'));
    child.stderr.on('data', (chunk: Buffer) => collect(chunk, 'stderr'));

    // EPIPE si el proceso remoto cierra la entrada antes de escribir todo.
    child.stdin.on('error', () => undefined);
    child.stdin.end(script);

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        fail(new Error(`No se encontró el ejecutable SSH «${options.executable}».`));
        return;
      }
      fail(error);
    });

    child.on('close', (code) => {
      finish({
        stdout,
        stderr,
        exitCode: code,
        timedOut,
        cancelled,
        truncated,
      });
    });
  });
}
