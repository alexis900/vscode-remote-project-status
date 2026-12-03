import { describe, expect, it } from 'vitest';

import { parseProbeOutput } from '../src/parse';

const SAMPLE = `@@SECTION meta
meta.epoch=1700000000
meta.hostname=example-host
meta.os=Ubuntu 24.04.1 LTS
meta.kernel=6.8.0-45-generic
meta.uptime=123456
meta.pathExists=1
@@SECTION system
sys.load=0.52 0.41 0.30
sys.cpus=8
sys.mem=8589934592 4294967296
sys.disk=100000000000 45000000000 55000000000 45%
sys.rootDisk=200000000000 190000000000 10000000000 95%
@@SECTION git
git.present=1
git.branch=main
git.upstream=origin/main
git.ahead=2
git.behind=1
git.changed=3
git.untracked=1
git.conflicted=0
git.stashes=1
git.commit=abc1234\u001fDev User\u001fhace 2 días\u001farreglar el panel
@@SECTION services
svc.begin=demo-api.service
svc.active=active
svc.enabled=enabled
svc.end=demo-api.service
svc.begin=demo-worker.service
svc.active=failed
svc.enabled=disabled
svc.end=demo-worker.service
@@SECTION containers
ctr.begin=demo-db
ctr.info=running|healthy|2026-01-01T00:00:00Z|2
ctr.end=demo-db
@@SECTION processes
proc.begin=node
proc.count=3
proc.end=node
proc.begin=php-fpm
proc.count=0
proc.end=php-fpm
@@SECTION logs
log|line one
log|line two
@@END
`;

describe('parseProbeOutput', () => {
  it('extrae metadatos y sistema', () => {
    const data = parseProbeOutput(SAMPLE);

    expect(data.meta).toMatchObject({
      hostname: 'example-host',
      os: 'Ubuntu 24.04.1 LTS',
      kernel: '6.8.0-45-generic',
      uptimeSeconds: 123456,
      remoteEpoch: 1700000000,
      pathExists: true,
    });
    expect(data.system.load).toEqual([0.52, 0.41, 0.3]);
    expect(data.system.cpus).toBe(8);
    expect(data.system.memoryTotal).toBe(8589934592);
    expect(data.system.memoryUsed).toBe(4294967296);
    expect(data.system.disk).toEqual({
      total: 100000000000,
      used: 45000000000,
      available: 55000000000,
      percent: 45,
    });
    expect(data.system.rootDisk?.percent).toBe(95);
  });

  it('extrae el estado de Git incluido el último commit', () => {
    const data = parseProbeOutput(SAMPLE);

    expect(data.git).toEqual({
      present: true,
      branch: 'main',
      upstream: 'origin/main',
      ahead: 2,
      behind: 1,
      changed: 3,
      untracked: 1,
      conflicted: 0,
      stashes: 1,
      commit: {
        hash: 'abc1234',
        author: 'Dev User',
        when: 'hace 2 días',
        subject: 'arreglar el panel',
      },
    });
  });

  it('agrupa servicios, contenedores y procesos por registro', () => {
    const data = parseProbeOutput(SAMPLE);

    expect(data.services).toEqual([
      { name: 'demo-api.service', active: 'active', enabled: 'enabled' },
      { name: 'demo-worker.service', active: 'failed', enabled: 'disabled' },
    ]);
    expect(data.containers).toEqual([
      {
        name: 'demo-db',
        state: 'running',
        health: 'healthy',
        startedAt: '2026-01-01T00:00:00Z',
        restarts: 2,
      },
    ]);
    expect(data.processes).toEqual([
      { name: 'node', count: 3 },
      { name: 'php-fpm', count: 0 },
    ]);
  });

  it('conserva los logs y descarta el prefijo', () => {
    const data = parseProbeOutput(SAMPLE);
    expect(data.logs).toEqual(['line one', 'line two']);
    expect(data.warnings).toEqual([]);
  });

  it('marca como ausente un contenedor que no existe', () => {
    const data = parseProbeOutput(`@@SECTION containers
ctr.begin=ghost
ctr.info=missing|none||0
ctr.end=ghost
@@END
`);

    expect(data.containers[0]).toMatchObject({ name: 'ghost', state: 'missing', restarts: 0 });
  });

  it('tolera líneas corruptas sin perder el resto', () => {
    const data = parseProbeOutput(`@@SECTION git
esto no es un par
git.present=0
@@SECTION services
svc.active=active
@@END
`);

    expect(data.git?.present).toBe(false);
    expect(data.warnings.length).toBeGreaterThanOrEqual(2);
    expect(data.services).toEqual([]);
  });

  it('admite una salida vacía o truncada', () => {
    expect(parseProbeOutput('').meta).toEqual({});
    const truncated = parseProbeOutput('@@SECTION meta\nmeta.hostname=example-host\n');
    expect(truncated.meta.hostname).toBe('example-host');
  });

  it('interpreta porcentajes ausentes a partir de los bloques', () => {
    const data = parseProbeOutput(`@@SECTION system
sys.disk=1000 250 750
@@END
`);

    expect(data.system.disk?.percent).toBe(25);
  });
});
