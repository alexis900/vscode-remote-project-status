/**
 * Sistema de ficheros virtual de solo lectura sobre SSH.
 *
 * Permite añadir un proyecto remoto al Explorador de VS Code como carpeta del
 * espacio de trabajo y abrir sus ficheros en pestañas del editor, como si
 * fueran locales. Nunca escribe: todas las operaciones de escritura se rechazan.
 *
 * Cada operación es una conexión SSH independiente. El listado de directorios
 * rellena la caché de `stat` para evitar una conexión por entrada.
 */

import * as vscode from 'vscode';

import type { ProjectRef } from './config';
import {
  MAX_FILE_BYTES,
  RemotePathError,
  buildListingScript,
  buildReadScript,
  buildStatScript,
  joinRemotePath,
  parseListing,
  parseStatOutput,
} from './remote-fs';

export const REMOTE_FS_SCHEME = 'rps-remote';

const STAT_TTL_MS = 15_000;

export interface RemoteExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

export type RemoteExecutor = (
  ref: ProjectRef,
  script: string,
  maxOutputBytes?: number,
) => Promise<RemoteExecResult>;

export interface RemoteFileSystemDeps {
  resolve(authority: string): ProjectRef | undefined;
  exec: RemoteExecutor;
}

interface CacheEntry {
  stat: vscode.FileStat;
  expires: number;
}

/** Autoridad del URI: `hostId.projectId` (los ids no admiten puntos). */
export function authorityFor(ref: Pick<ProjectRef, 'host' | 'project'>): string {
  return `${ref.host.id}.${ref.project.id}`;
}

/** URI de carpeta raíz de un proyecto dentro del esquema virtual. */
export function folderUriFor(ref: Pick<ProjectRef, 'host' | 'project'>): vscode.Uri {
  return vscode.Uri.from({ scheme: REMOTE_FS_SCHEME, authority: authorityFor(ref), path: '/' });
}

export class RemoteFileSystemProvider implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  private readonly statCache = new Map<string, CacheEntry>();
  private readonly listedDirs = new Set<string>();

  readonly onDidChangeFile = this.emitter.event;

  constructor(private readonly deps: RemoteFileSystemDeps) {}

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const key = uri.toString();
    const cached = this.statCache.get(key);
    if (cached && cached.expires > Date.now()) {
      return cached.stat;
    }

    const ref = this.requireRef(uri);
    const remotePath = this.remotePath(uri, ref);
    const result = await this.deps.exec(ref, buildStatScript(remotePath), 64 * 1024);
    if (result.timedOut) {
      throw vscode.FileSystemError.Unavailable('Tiempo de espera agotado al consultar el fichero remoto.');
    }
    if (result.exitCode !== 0) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    const parsed = parseStatOutput(result.stdout);
    if (!parsed) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }

    const stat: vscode.FileStat = {
      type: parsed.type === 'directory' ? vscode.FileType.Directory : vscode.FileType.File,
      ctime: parsed.mtime > 0 ? parsed.mtime * 1000 : 0,
      mtime: parsed.mtime > 0 ? parsed.mtime * 1000 : Date.now(),
      size: parsed.size,
    };
    this.statCache.set(key, { stat, expires: Date.now() + STAT_TTL_MS });
    return stat;
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const ref = this.requireRef(uri);
    const remotePath = this.remotePath(uri, ref);
    const result = await this.deps.exec(ref, buildListingScript(remotePath), 2 * 1024 * 1024);
    if (result.timedOut) {
      throw vscode.FileSystemError.Unavailable('Tiempo de espera agotado al listar el directorio remoto.');
    }
    if (result.exitCode !== 0) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }

    const entries = parseListing(result.stdout);
    const now = Date.now();
    for (const entry of entries) {
      const child = vscode.Uri.joinPath(uri, entry.name);
      const type = entry.type === 'directory' ? vscode.FileType.Directory : vscode.FileType.File;
      this.statCache.set(child.toString(), {
        stat: {
          type,
          ctime: entry.mtime > 0 ? entry.mtime * 1000 : 0,
          mtime: entry.mtime > 0 ? entry.mtime * 1000 : now,
          size: entry.size,
        },
        expires: now + STAT_TTL_MS,
      });
    }
    this.listedDirs.add(uri.toString());

    return entries.map((entry) => [
      entry.name,
      entry.type === 'directory' ? vscode.FileType.Directory : vscode.FileType.File,
    ]);
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const ref = this.requireRef(uri);
    const remotePath = this.remotePath(uri, ref);
    const result = await this.deps.exec(ref, buildReadScript(remotePath), Math.ceil((MAX_FILE_BYTES * 4) / 3) + 4096);
    if (result.timedOut) {
      throw vscode.FileSystemError.Unavailable('Tiempo de espera agotado al leer el fichero remoto.');
    }
    if (result.exitCode === 5) {
      throw vscode.FileSystemError.Unavailable(`El fichero supera el límite de ${MAX_FILE_BYTES} bytes.`);
    }
    if (result.exitCode !== 0) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return new Uint8Array(Buffer.from(result.stdout.replace(/\s+/g, ''), 'base64'));
  }

  writeFile(): never {
    throw vscode.FileSystemError.NoPermissions('El sistema de ficheros remoto es de solo lectura.');
  }

  createDirectory(): never {
    throw vscode.FileSystemError.NoPermissions('El sistema de ficheros remoto es de solo lectura.');
  }

  delete(): never {
    throw vscode.FileSystemError.NoPermissions('El sistema de ficheros remoto es de solo lectura.');
  }

  rename(): never {
    throw vscode.FileSystemError.NoPermissions('El sistema de ficheros remoto es de solo lectura.');
  }

  copy(): never {
    throw vscode.FileSystemError.NoPermissions('El sistema de ficheros remoto es de solo lectura.');
  }

  /** Invalida la caché y notifica a VS Code para que vuelva a leer. */
  refresh(authority: string): void {
    const prefix = `${REMOTE_FS_SCHEME}://${authority}/`;
    const uris = new Set<string>([...this.statCache.keys(), ...this.listedDirs]);
    const toNotify = [...uris].filter((uri) => uri.startsWith(prefix));

    this.statCache.clear();
    this.listedDirs.clear();

    if (toNotify.length === 0) {
      this.emitter.fire([
        {
          type: vscode.FileChangeType.Changed,
          uri: vscode.Uri.from({ scheme: REMOTE_FS_SCHEME, authority, path: '/' }),
        },
      ]);
      return;
    }
    this.emitter.fire(
      toNotify.map((uri) => ({
        type: vscode.FileChangeType.Changed,
        uri: vscode.Uri.parse(uri),
      })),
    );
  }

  dispose(): void {
    this.emitter.dispose();
    this.statCache.clear();
    this.listedDirs.clear();
  }

  private requireRef(uri: vscode.Uri): ProjectRef {
    const ref = this.deps.resolve(uri.authority);
    if (!ref) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return ref;
  }

  private remotePath(uri: vscode.Uri, ref: ProjectRef): string {
    try {
      return joinRemotePath(ref.project.path, uri.path);
    } catch (error) {
      if (error instanceof RemotePathError) {
        throw vscode.FileSystemError.NoPermissions(error.message);
      }
      throw error;
    }
  }
}
