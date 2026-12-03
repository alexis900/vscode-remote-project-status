/**
 * Evaluación del estado de un proyecto a partir del último sondeo.
 *
 * Las reglas son deliberadamente conservadoras y explicables: cada problema
 * incluye el dato que lo provoca. No hay estado «parcialmente correcto»: la
 * salud del proyecto es la del problema más grave encontrado.
 */

import type { ProjectSnapshot } from './parse';

export type HealthLevel = 'ok' | 'info' | 'warn' | 'error' | 'unknown';

export interface HealthIssue {
  level: Exclude<HealthLevel, 'ok' | 'unknown'>;
  message: string;
}

export interface HealthReport {
  level: HealthLevel;
  issues: HealthIssue[];
}

const SEVERITY: Record<HealthLevel, number> = {
  unknown: 0,
  ok: 1,
  info: 2,
  warn: 3,
  error: 4,
};

export function worstLevel(levels: HealthLevel[]): HealthLevel {
  let worst: HealthLevel = 'unknown';
  for (const level of levels) {
    if (SEVERITY[level] > SEVERITY[worst]) {
      worst = level;
    }
  }
  return worst;
}

export function formatMemoryRatio(used: number | undefined, total: number | undefined): number | undefined {
  if (used === undefined || total === undefined || total <= 0) {
    return undefined;
  }
  return used / total;
}

export function evaluateSnapshot(snapshot: ProjectSnapshot | undefined): HealthReport {
  if (!snapshot) {
    return { level: 'unknown', issues: [] };
  }
  if (snapshot.error) {
    return { level: 'error', issues: [{ level: 'error', message: snapshot.error }] };
  }

  const issues: HealthIssue[] = [];
  const add = (level: HealthIssue['level'], message: string): void => {
    issues.push({ level, message });
  };

  if (snapshot.meta.pathExists === false) {
    add('error', 'La ruta del proyecto no existe en el equipo remoto.');
  }

  const git = snapshot.git;
  if (!git) {
    add('warn', 'No se pudo consultar Git (¿está instalado?).');
  } else if (!git.present) {
    add('info', 'La ruta no es un repositorio Git.');
  } else {
    if (git.conflicted > 0) {
      add('error', `${git.conflicted} archivo(s) con conflictos sin resolver.`);
    }
    if (git.changed > 0) {
      add('warn', `${git.changed} entrada(s) sin confirmar en el árbol de trabajo.`);
    }
    if (git.behind > 0) {
      add('warn', `${git.behind} commit(s) por detrás del remoto.`);
    }
    if (git.ahead > 0) {
      add('info', `${git.ahead} commit(s) locales sin subir.`);
    }
    if (git.branch === 'HEAD') {
      add('info', 'HEAD desacoplado, sin rama activa.');
    }
  }

  for (const service of snapshot.services) {
    const active = (service.active || 'desconocido').toLowerCase();
    if (active === 'active') {
      continue;
    }
    if (active === 'activating' || active === 'reloading' || active === 'unknown' || active === 'desconocido') {
      add('warn', `Servicio ${service.name}: ${active}.`);
    } else {
      add('error', `Servicio ${service.name}: ${active}.`);
    }
  }

  for (const container of snapshot.containers) {
    const state = (container.state || 'unknown').toLowerCase();
    const health = (container.health || 'none').toLowerCase();
    if (state === 'missing') {
      add('error', `Contenedor ${container.name}: no encontrado.`);
      continue;
    }
    if (state === 'running') {
      if (health === 'unhealthy') {
        add('error', `Contenedor ${container.name}: unhealthy.`);
      } else if (health === 'starting') {
        add('warn', `Contenedor ${container.name}: healthcheck iniciando.`);
      }
    } else if (state === 'exited' || state === 'dead') {
      add('error', `Contenedor ${container.name}: ${state}.`);
    } else {
      add('warn', `Contenedor ${container.name}: ${state}.`);
    }
    if (container.restarts >= 5) {
      add('warn', `Contenedor ${container.name}: ${container.restarts} reinicios.`);
    }
  }

  for (const process of snapshot.processes) {
    if (process.count === 0) {
      add('warn', `Proceso ${process.name}: no está en ejecución.`);
    }
  }

  for (const [label, disk] of [
    ['disco del proyecto', snapshot.system.disk],
    ['disco raíz', snapshot.system.rootDisk],
  ] as const) {
    if (!disk) {
      continue;
    }
    if (disk.percent >= 95) {
      add('error', `${label}: ${disk.percent} % usado.`);
    } else if (disk.percent >= 85) {
      add('warn', `${label}: ${disk.percent} % usado.`);
    }
  }

  const memoryRatio = formatMemoryRatio(snapshot.system.memoryUsed, snapshot.system.memoryTotal);
  if (memoryRatio !== undefined) {
    if (memoryRatio >= 0.97) {
      add('error', `Memoria al ${Math.round(memoryRatio * 100)} %.`);
    } else if (memoryRatio >= 0.9) {
      add('warn', `Memoria al ${Math.round(memoryRatio * 100)} %.`);
    }
  }

  const load1 = snapshot.system.load?.[0];
  const cpus = snapshot.system.cpus ?? 1;
  if (load1 !== undefined && cpus > 0 && load1 > cpus * 2) {
    add('warn', `Carga de 1 min (${load1.toFixed(2)}) superior al doble de ${cpus} CPU.`);
  }

  for (const warning of snapshot.warnings.slice(0, 3)) {
    add('warn', `Sondeo: ${warning}`);
  }

  issues.sort((a, b) => SEVERITY[b.level] - SEVERITY[a.level]);
  const level = issues.length === 0 ? 'ok' : worstLevel(issues.map((issue) => issue.level));
  return { level, issues };
}

/** Texto corto para la barra de estado y la vista. */
export function describeHealth(report: HealthReport): string {
  switch (report.level) {
    case 'ok':
      return 'Todo correcto';
    case 'info':
      return report.issues[0]?.message ?? 'Con avisos informativos';
    case 'warn':
      return report.issues[0]?.message ?? 'Requiere atención';
    case 'error':
      return report.issues[0]?.message ?? 'Con errores';
    default:
      return 'Sin datos';
  }
}
