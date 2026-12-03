import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { ProjectConfig } from '../src/config';
import { parseProbeOutput } from '../src/parse';
import { buildProbeScript } from '../src/probe';

const canRun = process.platform !== 'win32' && existsSync('/bin/sh');

const project: ProjectConfig = {
  id: 'local',
  label: 'Local',
  path: tmpdir(),
  services: [],
  containers: [],
  processes: [],
  logCommand: "printf 'hola\\nmundo\\n'",
};

describe.skipIf(!canRun)('script de sondeo en local', () => {
  it('se ejecuta con sh y produce una salida analizable', () => {
    const script = buildProbeScript(project, { logLines: 10 });
    const result = spawnSync('sh', ['-s'], { input: script, encoding: 'utf8', timeout: 20000 });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('@@END');

    const data = parseProbeOutput(result.stdout);
    expect(data.meta.pathExists).toBe(true);
    expect(data.meta.hostname?.length ?? 0).toBeGreaterThan(0);
    expect(data.system.cpus ?? 0).toBeGreaterThan(0);
    expect(data.services).toEqual([]);
    expect(data.containers).toEqual([]);
    expect(data.processes).toEqual([]);
    expect(data.logs).toEqual(['hola', 'mundo']);
    expect(data.warnings).toEqual([]);
  });

  it('no ejecuta contenido inyectado en la ruta', () => {
    const marker = join(tmpdir(), `rps-injection-${process.pid}`);
    const injected: ProjectConfig = {
      ...project,
      path: `${tmpdir}/$(touch ${marker})`,
      logCommand: undefined,
    };
    const script = buildProbeScript(injected, { logLines: 0 });
    const result = spawnSync('sh', ['-s'], { input: script, encoding: 'utf8', timeout: 20000 });

    expect(result.status).toBe(0);
    expect(existsSync(marker)).toBe(false);
    const data = parseProbeOutput(result.stdout);
    expect(data.meta.pathExists).toBe(false);
    expect(data.git?.present).toBe(false);
  });
});
