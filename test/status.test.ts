import { describe, expect, it } from 'vitest';

import type { ProjectSnapshot } from '../src/parse';
import { describeHealth, evaluateSnapshot, worstLevel } from '../src/status';

function snapshot(overrides: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
  return {
    projectId: 'app',
    fetchedAt: Date.now(),
    durationMs: 120,
    meta: { hostname: 'example-host', pathExists: true, uptimeSeconds: 3600 },
    system: {
      cpus: 4,
      load: [0.5, 0.4, 0.3],
      memoryTotal: 8 * 1024 ** 3,
      memoryUsed: 2 * 1024 ** 3,
      disk: { total: 100, used: 40, available: 60, percent: 40 },
      rootDisk: { total: 100, used: 40, available: 60, percent: 40 },
    },
    git: {
      present: true,
      branch: 'main',
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      changed: 0,
      untracked: 0,
      conflicted: 0,
      stashes: 0,
    },
    services: [{ name: 'app.service', active: 'active', enabled: 'enabled' }],
    containers: [{ name: 'db', state: 'running', health: 'healthy', restarts: 0 }],
    processes: [{ name: 'node', count: 2 }],
    logs: [],
    warnings: [],
    ...overrides,
  };
}

describe('evaluateSnapshot', () => {
  it('devuelve ok cuando todo está correcto', () => {
    const report = evaluateSnapshot(snapshot());
    expect(report.level).toBe('ok');
    expect(report.issues).toEqual([]);
    expect(describeHealth(report)).toBe('Todo correcto');
  });

  it('marca sin datos cuando no hay sondeo', () => {
    expect(evaluateSnapshot(undefined).level).toBe('unknown');
  });

  it('propaga el error de conexión como error', () => {
    const report = evaluateSnapshot(snapshot({ error: 'ssh: connect to host port 22: timeout' }));
    expect(report.level).toBe('error');
    expect(report.issues[0]?.message).toContain('timeout');
  });

  it('avisa de cambios sin confirmar y commits pendientes', () => {
    const report = evaluateSnapshot(
      snapshot({
        git: { ...snapshot().git!, changed: 2, untracked: 1, ahead: 3, behind: 1 },
      }),
    );

    expect(report.level).toBe('warn');
    expect(report.issues.map((issue) => issue.level)).toEqual(['warn', 'warn', 'info']);
  });

  it('trata un conflicto de Git como error', () => {
    const report = evaluateSnapshot(snapshot({ git: { ...snapshot().git!, conflicted: 1 } }));
    expect(report.level).toBe('error');
  });

  it('considera error un servicio caído', () => {
    const report = evaluateSnapshot(
      snapshot({ services: [{ name: 'app.service', active: 'inactive', enabled: 'enabled' }] }),
    );

    expect(report.level).toBe('error');
    expect(report.issues[0]?.message).toContain('inactive');
  });

  it('avisa si un servicio está arrancando', () => {
    const report = evaluateSnapshot(
      snapshot({ services: [{ name: 'app.service', active: 'activating', enabled: 'enabled' }] }),
    );

    expect(report.level).toBe('warn');
  });

  it('detecta contenedores parados, unhealthy y reinicios', () => {
    const stopped = evaluateSnapshot(
      snapshot({ containers: [{ name: 'db', state: 'exited', health: 'none', restarts: 0 }] }),
    );
    const unhealthy = evaluateSnapshot(
      snapshot({ containers: [{ name: 'db', state: 'running', health: 'unhealthy', restarts: 0 }] }),
    );
    const restarts = evaluateSnapshot(
      snapshot({ containers: [{ name: 'db', state: 'running', health: 'healthy', restarts: 7 }] }),
    );

    expect(stopped.level).toBe('error');
    expect(unhealthy.level).toBe('error');
    expect(restarts.level).toBe('warn');
  });

  it('avisa de procesos que no están en ejecución', () => {
    const report = evaluateSnapshot(snapshot({ processes: [{ name: 'node', count: 0 }] }));
    expect(report.level).toBe('warn');
  });

  it('escala el disco y la memoria', () => {
    const disk = evaluateSnapshot(
      snapshot({ system: { ...snapshot().system, disk: { total: 100, used: 90, available: 10, percent: 90 } } }),
    );
    const full = evaluateSnapshot(
      snapshot({ system: { ...snapshot().system, disk: { total: 100, used: 99, available: 1, percent: 99 } } }),
    );
    const memory = evaluateSnapshot(
      snapshot({ system: { ...snapshot().system, memoryUsed: 7.9 * 1024 ** 3 } }),
    );

    expect(disk.level).toBe('warn');
    expect(full.level).toBe('error');
    expect(memory.level).toBe('error');
  });

  it('avisa de la ruta inexistente y de la carga alta', () => {
    const missingPath = evaluateSnapshot(snapshot({ meta: { pathExists: false } }));
    const load = evaluateSnapshot(
      snapshot({ system: { ...snapshot().system, cpus: 2, load: [9, 8, 7] } }),
    );

    expect(missingPath.level).toBe('error');
    expect(load.level).toBe('warn');
  });

  it('marca como informativo un proyecto sin Git', () => {
    const report = evaluateSnapshot(snapshot({ git: { ...snapshot().git!, present: false } }));
    expect(report.level).toBe('info');
  });

  it('convierte avisos de sondeo en advertencias', () => {
    const report = evaluateSnapshot(snapshot({ warnings: ['La salida remota se truncó por tamaño.'] }));
    expect(report.level).toBe('warn');
  });

  it('ordena los problemas por gravedad', () => {
    const report = evaluateSnapshot(
      snapshot({
        git: { ...snapshot().git!, changed: 1 },
        services: [{ name: 'app.service', active: 'failed', enabled: 'enabled' }],
      }),
    );

    expect(report.issues[0]?.level).toBe('error');
    expect(report.issues[1]?.level).toBe('warn');
  });

  it('expone el peor nivel', () => {
    expect(worstLevel(['ok', 'info'])).toBe('info');
    expect(worstLevel(['info', 'error', 'warn'])).toBe('error');
    expect(worstLevel([])).toBe('unknown');
  });
});
