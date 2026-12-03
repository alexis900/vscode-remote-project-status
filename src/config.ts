/**
 * Lectura y validación de la configuración: hosts SSH y proyectos dentro de
 * cada host.
 *
 * Todo valor que acaba en una línea de comandos o en un script remoto pasa por
 * aquí: se rechaza lo que no encaja con un formato estricto en lugar de
 * intentar sanearlo. Los errores se acumulan para mostrarlos en la interfaz sin
 * bloquear los hosts y proyectos que sí son válidos.
 */

export interface ProjectConfig {
  id: string;
  label: string;
  path: string;
  services: string[];
  containers: string[];
  processes: string[];
  logCommand?: string;
}

export interface HostConfig {
  id: string;
  label: string;
  host: string;
  port?: number;
  projects: ProjectConfig[];
}

/** Proyecto con su host y su clave única en tiempo de ejecución. */
export interface ProjectRef {
  key: string;
  host: HostConfig;
  project: ProjectConfig;
}

export interface HostsConfig {
  hosts: HostConfig[];
  errors: string[];
}

/** Alias de ~/.ssh/config, hostname, IPv4/IPv6 (con o sin corchetes) o usuario@host. */
const HOST_PATTERN = /^[A-Za-z0-9[][A-Za-z0-9._@:%[\]-]*$/;
/** Caracteres admitidos en una unidad systemd. */
const UNIT_PATTERN = /^[A-Za-z0-9@._:-]+$/;
/** Nombre o ID de contenedor. */
const CONTAINER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
/** Nombre exacto de proceso para `pgrep -x`. */
const PROCESS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export const MAX_LOG_COMMAND_LENGTH = 2000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function hasControlCharacters(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(value);
}

function slugify(value: string): string {
  const slug = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : 'elemento';
}

function uniqueId(base: string, used: Set<string>, onCollision?: (newId: string) => void): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  const id = `${base}-${suffix}`;
  used.add(id);
  onCollision?.(id);
  return id;
}

function parseStringArray(
  value: unknown,
  field: string,
  pattern: RegExp,
  errors: string[],
  prefix: string,
): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    errors.push(`${prefix}: «${field}» debe ser una lista.`);
    return [];
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !pattern.test(item)) {
      errors.push(`${prefix}: valor no válido en «${field}»: ${JSON.stringify(item)}.`);
      continue;
    }
    if (!result.includes(item)) {
      result.push(item);
    }
  }
  return result;
}

function parseProject(
  raw: unknown,
  index: number,
  hostLabel: string,
  seenIds: Set<string>,
  errors: string[],
): ProjectConfig | undefined {
  const fallbackLabel = `Proyecto #${index + 1}`;
  if (!isRecord(raw)) {
    errors.push(`${hostLabel} · ${fallbackLabel}: la entrada debe ser un objeto.`);
    return undefined;
  }

  const rawLabel = asString(raw.label)?.trim();
  const path = asString(raw.path)?.trim();
  const label = rawLabel && rawLabel.length > 0 ? rawLabel : path ?? fallbackLabel;
  const prefix = `${hostLabel} · «${label}»`;

  if (!path || !path.startsWith('/') || hasControlCharacters(path)) {
    errors.push(`${prefix}: «path» debe ser una ruta absoluta POSIX sin caracteres de control.`);
    return undefined;
  }

  const rawId = asString(raw.id)?.trim();
  const baseId = rawId && rawId.length > 0 ? rawId : slugify(rawLabel ?? path);
  if (!ID_PATTERN.test(baseId)) {
    errors.push(`${prefix}: «id» debe usar minúsculas, números y guiones.`);
    return undefined;
  }
  const id = uniqueId(baseId, seenIds, (newId) => {
    errors.push(`${prefix}: «id» duplicado en el host, se usa «${newId}».`);
  });

  const rawLogCommand = asString(raw.logCommand);
  let logCommand: string | undefined;
  if (rawLogCommand !== undefined && rawLogCommand.trim().length > 0) {
    if (rawLogCommand.length > MAX_LOG_COMMAND_LENGTH || hasControlCharacters(rawLogCommand)) {
      errors.push(`${prefix}: «logCommand» supera ${MAX_LOG_COMMAND_LENGTH} caracteres o contiene saltos de línea.`);
    } else {
      logCommand = rawLogCommand.trim();
    }
  }

  const project: ProjectConfig = {
    id,
    label,
    path,
    services: parseStringArray(raw.services, 'services', UNIT_PATTERN, errors, prefix),
    containers: parseStringArray(raw.containers, 'containers', CONTAINER_PATTERN, errors, prefix),
    processes: parseStringArray(raw.processes, 'processes', PROCESS_PATTERN, errors, prefix),
  };
  if (logCommand !== undefined) {
    project.logCommand = logCommand;
  }
  return project;
}

function parseHost(raw: unknown, index: number, seenIds: Set<string>, errors: string[]): HostConfig | undefined {
  const fallbackLabel = `Host #${index + 1}`;
  if (!isRecord(raw)) {
    errors.push(`${fallbackLabel}: la entrada debe ser un objeto.`);
    return undefined;
  }

  const hostName = asString(raw.host)?.trim();
  const rawLabel = asString(raw.label)?.trim();
  const label = rawLabel && rawLabel.length > 0 ? rawLabel : hostName ?? fallbackLabel;
  const prefix = `«${label}»`;

  if (!hostName || !HOST_PATTERN.test(hostName)) {
    errors.push(`${prefix}: «host» falta o contiene caracteres no permitidos.`);
    return undefined;
  }

  let port: number | undefined;
  if (raw.port !== undefined) {
    if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
      errors.push(`${prefix}: «port» debe ser un entero entre 1 y 65535.`);
      return undefined;
    }
    port = raw.port;
  }

  const rawId = asString(raw.id)?.trim();
  const baseId = rawId && rawId.length > 0 ? rawId : slugify(rawLabel ?? hostName);
  if (!ID_PATTERN.test(baseId)) {
    errors.push(`${prefix}: «id» debe usar minúsculas, números y guiones.`);
    return undefined;
  }
  const id = uniqueId(baseId, seenIds, (newId) => {
    errors.push(`${prefix}: «id» de host duplicado, se usa «${newId}».`);
  });

  const host: HostConfig = { id, label, host: hostName, projects: [] };
  if (port !== undefined) {
    host.port = port;
  }

  if (!Array.isArray(raw.projects)) {
    errors.push(`${prefix}: «projects» debe ser una lista.`);
    return host;
  }
  if (raw.projects.length === 0) {
    errors.push(`${prefix}: no tiene proyectos configurados.`);
  }

  const seenProjectIds = new Set<string>();
  raw.projects.forEach((entry, projectIndex) => {
    const project = parseProject(entry, projectIndex, prefix, seenProjectIds, errors);
    if (project) {
      host.projects.push(project);
    }
  });

  return host;
}

/**
 * Valida la lista de hosts recibida desde los ajustes de VS Code.
 * Nunca lanza: devuelve los hosts válidos y los errores encontrados.
 */
export function parseHosts(raw: unknown): HostsConfig {
  if (raw === undefined) {
    return { hosts: [], errors: [] };
  }
  if (!Array.isArray(raw)) {
    return { hosts: [], errors: ['El ajuste «remoteProjectStatus.hosts» debe ser una lista.'] };
  }

  const errors: string[] = [];
  const hosts: HostConfig[] = [];
  const seenIds = new Set<string>();

  raw.forEach((entry, index) => {
    const host = parseHost(entry, index, seenIds, errors);
    if (host) {
      hosts.push(host);
    }
  });

  return { hosts, errors };
}

/** Clave estable de un proyecto: host y proyecto en el mismo espacio de nombres. */
export function projectKey(host: Pick<HostConfig, 'id'>, project: Pick<ProjectConfig, 'id'>): string {
  return `${host.id}/${project.id}`;
}

/** Lista plana de proyectos con su host, para sondeos y barra de estado. */
export function flattenProjects(hosts: readonly HostConfig[]): ProjectRef[] {
  return hosts.flatMap((host) =>
    host.projects.map((project) => ({ key: projectKey(host, project), host, project })),
  );
}

/** Destino SSH legible, con el puerto solo cuando es explícito. */
export function sshTarget(host: Pick<HostConfig, 'host' | 'port'>): string {
  return host.port ? `${host.host}:${host.port}` : host.host;
}
