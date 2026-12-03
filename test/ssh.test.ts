import { describe, expect, it } from 'vitest';

import { parseProbeOutput } from '../src/parse';
import { buildProbeScript } from '../src/probe';
import { buildListingScript, buildReadScript, buildStatScript, parseListing, parseStatOutput } from '../src/remote-fs';
import { runRemoteScript } from '../src/ssh';

/**
 * Prueba de humo opcional contra un equipo real. No se ejecuta por defecto:
 *
 *   RPS_SSH_HOST=example-host RPS_SSH_PATH=/srv/app npm test
 *
 * Requiere acceso SSH sin contraseña (BatchMode) y un host ya conocido.
 */
const host = process.env.RPS_SSH_HOST;
const remotePath = process.env.RPS_SSH_PATH ?? '/tmp';
const services = (process.env.RPS_SSH_SERVICES ?? '').split(',').filter(Boolean);
const containers = (process.env.RPS_SSH_CONTAINERS ?? '').split(',').filter(Boolean);
const processes = (process.env.RPS_SSH_PROCESSES ?? '').split(',').filter(Boolean);
const logCommand = process.env.RPS_SSH_LOG ?? "printf 'hola\\nmundo\\n'";

describe.skipIf(!host)('sondeo SSH real', () => {
  it('ejecuta el script y analiza la respuesta', async () => {
    const script = buildProbeScript(
      {
        id: 'smoke',
        label: 'Smoke',
        path: remotePath,
        services,
        containers,
        processes,
        logCommand,
      },
      { logLines: 5 },
    );

    const result = await runRemoteScript(
      { host: host ?? 'localhost' },
      script,
      {
        executable: 'ssh',
        connectTimeoutSeconds: 5,
        commandTimeoutSeconds: 20,
        maxOutputBytes: 200_000,
      },
    );

    expect(result.timedOut).toBe(false);
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('@@END');

    const data = parseProbeOutput(result.stdout);
    expect(data.meta.pathExists).toBe(true);
    expect(data.meta.hostname?.length ?? 0).toBeGreaterThan(0);
    expect(data.warnings).toEqual([]);
    if (process.env.RPS_SSH_LOG === undefined) {
      expect(data.logs).toEqual(['hola', 'mundo']);
    } else {
      expect(data.logs.length).toBeGreaterThan(0);
    }
    if (process.env.RPS_SSH_EXPECT_GIT === '1') {
      expect(data.git?.present).toBe(true);
    }
    expect(data.services).toHaveLength(services.length);
    expect(data.containers).toHaveLength(containers.length);
    expect(data.processes).toHaveLength(processes.length);
    for (const service of data.services) {
      expect(service.active).not.toBe('');
    }
    for (const container of data.containers) {
      expect(container.state).not.toBe('missing');
    }
    for (const process of data.processes) {
      expect(process.count).toBeGreaterThan(0);
    }
  }, 30_000);

  it('lista, consulta y lee un fichero del proyecto', async () => {
    const options = {
      executable: 'ssh',
      connectTimeoutSeconds: 5,
      commandTimeoutSeconds: 20,
      maxOutputBytes: 4_000_000,
    };
    const target = { host: host ?? 'localhost' };

    const listing = await runRemoteScript(target, buildListingScript(remotePath), options);
    expect(listing.exitCode).toBe(0);
    const entries = parseListing(listing.stdout);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.some((entry) => entry.name === '.' || entry.name === '..')).toBe(false);

    const file = entries.find(
      (entry) => entry.type === 'file' && entry.size > 0 && entry.size < 100_000 && !entry.name.startsWith('.'),
    );
    if (!file) {
      return;
    }

    const remoteFile = `${remotePath.replace(/\/+$/, '')}/${file.name}`;
    const stat = await runRemoteScript(target, buildStatScript(remoteFile), options);
    expect(parseStatOutput(stat.stdout)).toMatchObject({ type: 'file', size: file.size });

    const read = await runRemoteScript(target, buildReadScript(remoteFile), options);
    expect(read.exitCode).toBe(0);
    const decoded = Buffer.from(read.stdout.replace(/\s+/g, ''), 'base64');
    expect(decoded.length).toBe(file.size);
  }, 30_000);
});
