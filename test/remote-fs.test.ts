import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import {
  MAX_FILE_BYTES,
  RemotePathError,
  buildListingScript,
  buildReadScript,
  buildStatScript,
  joinRemotePath,
  parseListing,
  parseStatOutput,
  safeSegments,
} from '../src/remote-fs';

describe('safeSegments y joinRemotePath', () => {
  it('normaliza rutas relativas del URI', () => {
    expect(safeSegments('/src//app/./main.ts/')).toEqual(['src', 'app', 'main.ts']);
    expect(joinRemotePath('/srv/app', '/')).toBe('/srv/app');
    expect(joinRemotePath('/srv/app/', '/src/main.ts')).toBe('/srv/app/src/main.ts');
    expect(joinRemotePath('/', '/etc/hosts')).toBe('/etc/hosts');
  });

  it('rechaza rutas que salen del proyecto', () => {
    expect(() => safeSegments('/../etc/passwd')).toThrow(RemotePathError);
    expect(() => safeSegments('/src/../../etc')).toThrow(RemotePathError);
    expect(() => joinRemotePath('/srv/app', '/a/..')).toThrow(RemotePathError);
    expect(() => joinRemotePath('/srv/app', '/a/../../b')).toThrow(RemotePathError);
  });

  it('rechaza bytes nulos y raíces no absolutas', () => {
    expect(() => safeSegments('/a\u0000b')).toThrow(RemotePathError);
    expect(() => joinRemotePath('srv/app', '/a')).toThrow(RemotePathError);
  });
});

describe('scripts remotos', () => {
  it('citan la ruta y no interpolar comandos', () => {
    const listing = buildListingScript(`/srv/app's/$(touch /tmp/pwn)`);
    const stat = buildStatScript(`/srv/$(id)`);
    const read = buildReadScript(`/srv/app con espacios/file.txt`);

    expect(listing).toContain(`rps_dir='/srv/app'\\''s/$(touch /tmp/pwn)'`);
    expect(stat).toContain(`rps_p='/srv/$(id)'`);
    expect(read).toContain(`rps_p='/srv/app con espacios/file.txt'`);
    expect(read).toContain(`-gt ${MAX_FILE_BYTES}`);
  });

  it('los scripts son POSIX y terminan con código explícito', () => {
    for (const script of [buildListingScript('/srv/app'), buildStatScript('/srv/app'), buildReadScript('/srv/app/x')]) {
      expect(script.startsWith('export LC_ALL=C')).toBe(true);
      expect(script.trimEnd()).toMatch(/exit [045]$/);
    }
  });
});

describe('parseListing', () => {
  it('agrupa registros separados por NUL', () => {
    const output =
      'd\u00000\u00001700000000\u0000src\u0000' +
      'f\u0000123\u00001700000001\u0000README.md\u0000' +
      'f\u00000\u00000\u0000con espacio.txt\u0000';

    expect(parseListing(output)).toEqual([
      { name: 'src', type: 'directory', size: 0, mtime: 1700000000 },
      { name: 'README.md', type: 'file', size: 123, mtime: 1700000001 },
      { name: 'con espacio.txt', type: 'file', size: 0, mtime: 0 },
    ]);
  });

  it('descarta registros incompletos o con tipo desconocido', () => {
    const output = 'x\u00001\u00002\u0000raro\u0000f\u00001\u00002\u0000ok.md\u0000';
    expect(parseListing(output)).toEqual([{ name: 'ok.md', type: 'file', size: 1, mtime: 2 }]);
    expect(parseListing('')).toEqual([]);
  });
});

describe('parseStatOutput', () => {
  it('interpreta ficheros y directorios', () => {
    expect(parseStatOutput('f\u00001024\u00001700000000\u0000')).toEqual({
      type: 'file',
      size: 1024,
      mtime: 1700000000,
    });
    expect(parseStatOutput('d\u00000\u00001700000000\u0000')).toEqual({
      type: 'directory',
      size: 0,
      mtime: 1700000000,
    });
    expect(parseStatOutput('v\u00001\u00002\u0000')).toBeUndefined();
  });
});

const canRun = process.platform !== 'win32' && existsSync('/bin/sh');

describe.skipIf(!canRun)('scripts en local', () => {
  const root = mkdtempSync(join(tmpdir(), 'rps-remote-fs-'));
  const run = (script: string) => spawnSync('sh', ['-s'], { input: script, encoding: 'utf8', timeout: 20000 });

  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'README.md'), 'hola\nmundo\n');
  writeFileSync(join(root, '.oculto'), 'x');
  writeFileSync(join(root, 'con espacio.txt'), 'espacios');
  writeFileSync(join(root, "a'b.txt"), 'comillas');
  const fifo = spawnSync('mkfifo', [join(root, 'tuberia')]);
  const hasFifo = fifo.status === 0;

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('lista ficheros, directorios, ocultos y nombres con espacios', () => {
    const result = run(buildListingScript(root));
    expect(result.status).toBe(0);

    const entries = parseListing(result.stdout);
    const byName = new Map(entries.map((entry) => [entry.name, entry]));
    expect(byName.get('src')?.type).toBe('directory');
    expect(byName.get('README.md')?.type).toBe('file');
    expect(byName.get('README.md')?.size).toBe(11);
    expect(byName.get('.oculto')?.type).toBe('file');
    expect(byName.get('con espacio.txt')?.type).toBe('file');
    expect(byName.get("a'b.txt")?.type).toBe('file');
    expect(byName.has('.')).toBe(false);
    expect(byName.has('..')).toBe(false);
    if (hasFifo) {
      expect(byName.has('tuberia')).toBe(false);
    }
  });

  it('obtiene stat de fichero y directorio', () => {
    const file = run(buildStatScript(join(root, 'README.md')));
    const dir = run(buildStatScript(join(root, 'src')));

    expect(parseStatOutput(file.stdout)).toMatchObject({ type: 'file', size: 11 });
    expect(parseStatOutput(dir.stdout)).toMatchObject({ type: 'directory' });
  });

  it('lee el contenido en base64', () => {
    const result = run(buildReadScript(join(root, 'README.md')));
    expect(result.status).toBe(0);
    const decoded = Buffer.from(result.stdout.replace(/\s+/g, ''), 'base64').toString('utf8');
    expect(decoded).toBe('hola\nmundo\n');
  });

  it('devuelve código 4 para un fichero inexistente', () => {
    expect(run(buildStatScript(join(root, 'no-existe'))).status).toBe(4);
    expect(run(buildReadScript(join(root, 'no-existe'))).status).toBe(4);
    expect(run(buildListingScript(join(root, 'no-dir'))).status).toBe(4);
  });

  it('no ejecuta rutas inyectadas', () => {
    const marker = join(tmpdir(), `rps-fs-injection-${process.pid}`);
    run(buildListingScript(`${root}/$(touch ${marker})`));
    expect(existsSync(marker)).toBe(false);
  });
});
