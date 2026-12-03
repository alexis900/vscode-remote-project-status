/**
 * Modelo de datos y análisis de la salida del script remoto.
 *
 * La salida usa secciones `@@SECTION nombre` y líneas `clave=valor` o registros
 * `begin`/`end`. El analizador es tolerante: una línea corrupta se descarta con
 * un aviso y nunca hace fallar el resto del sondeo.
 */

export interface CommitInfo {
  hash: string;
  author: string;
  when: string;
  subject: string;
}

export interface GitInfo {
  present: boolean;
  branch?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  /** Entradas totales de `git status --porcelain`. */
  changed: number;
  untracked: number;
  conflicted: number;
  stashes: number;
  commit?: CommitInfo;
}

export interface MetaInfo {
  hostname?: string;
  os?: string;
  kernel?: string;
  uptimeSeconds?: number;
  remoteEpoch?: number;
  pathExists?: boolean;
}

export interface DiskInfo {
  total: number;
  used: number;
  available: number;
  percent: number;
}

export interface SystemInfo {
  load?: number[];
  cpus?: number;
  memoryTotal?: number;
  memoryUsed?: number;
  disk?: DiskInfo;
  rootDisk?: DiskInfo;
}

export interface ServiceInfo {
  name: string;
  active: string;
  enabled: string;
}

export interface ContainerInfo {
  name: string;
  state: string;
  health: string;
  startedAt?: string;
  restarts: number;
}

export interface ProcessInfo {
  name: string;
  count: number;
}

export interface ProbeData {
  meta: MetaInfo;
  system: SystemInfo;
  git?: GitInfo;
  services: ServiceInfo[];
  containers: ContainerInfo[];
  processes: ProcessInfo[];
  logs: string[];
  warnings: string[];
}

export interface ProjectSnapshot extends ProbeData {
  projectId: string;
  fetchedAt: number;
  durationMs: number;
  /** Error de conexión o de ejecución; si existe, el resto puede estar vacío. */
  error?: string;
}

/** Valores de `df -Pk`: bloques de 1024 bytes y porcentaje con `%`. */
function parseDisk(value: string | undefined): DiskInfo | undefined {
  if (!value) {
    return undefined;
  }
  const [total, used, available, percent] = value.trim().split(/\s+/);
  const parsedTotal = Number(total);
  const parsedUsed = Number(used);
  const parsedAvailable = Number(available);
  if (!Number.isFinite(parsedTotal) || !Number.isFinite(parsedUsed) || !Number.isFinite(parsedAvailable)) {
    return undefined;
  }
  const parsedPercent = Number.parseInt((percent ?? '').replace('%', ''), 10);
  const fallbackPercent = parsedTotal > 0 ? Math.round((parsedUsed / parsedTotal) * 100) : 0;
  return {
    total: parsedTotal,
    used: parsedUsed,
    available: parsedAvailable,
    percent: Number.isFinite(parsedPercent) ? parsedPercent : fallbackPercent,
  };
}

function parseNumber(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseMemory(value: string | undefined): { total?: number; used?: number } {
  if (!value) {
    return {};
  }
  const [total, used] = value.trim().split(/\s+/).map(Number);
  const result: { total?: number; used?: number } = {};
  if (total !== undefined && Number.isFinite(total) && total > 0) {
    result.total = total;
  }
  if (used !== undefined && Number.isFinite(used) && used >= 0) {
    result.used = used;
  }
  return result;
}

function parseLoad(value: string | undefined): number[] | undefined {
  if (!value) {
    return undefined;
  }
  const parts = value
    .trim()
    .split(/\s+/)
    .map(Number)
    .filter((n) => Number.isFinite(n));
  return parts.length > 0 ? parts.slice(0, 3) : undefined;
}

function parseCommit(value: string | undefined): CommitInfo | undefined {
  if (!value) {
    return undefined;
  }
  const [hash, author, when, subject] = value.split('\u001f');
  if (!hash || !author || !when || subject === undefined) {
    return undefined;
  }
  return { hash, author, when, subject };
}

interface RawRecord {
  fields: Map<string, string>;
}

export function parseProbeOutput(output: string): ProbeData {
  const kv = new Map<string, string>();
  const records = new Map<string, RawRecord>();
  const logs: string[] = [];
  const warnings: string[] = [];

  let section = '';
  let currentKey: string | null = null;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.replace(/\u0000/g, '');

    if (line.startsWith('@@SECTION ')) {
      section = line.slice('@@SECTION '.length).trim();
      currentKey = null;
      continue;
    }
    if (line === '@@END') {
      break;
    }
    if (section === 'logs') {
      logs.push(line.startsWith('log|') ? line.slice(4) : line);
      continue;
    }
    if (line.trim() === '') {
      continue;
    }

    const equals = line.indexOf('=');
    if (equals <= 0) {
      warnings.push(`Línea no reconocida en «${section}»: ${line.slice(0, 120)}`);
      continue;
    }
    const key = line.slice(0, equals);
    const value = line.slice(equals + 1);

    if (section === 'services' || section === 'containers' || section === 'processes') {
      const isRecordKey =
        key.startsWith('svc.') || key.startsWith('ctr.') || key.startsWith('proc.');
      if (!isRecordKey) {
        // Metadatos de la sección, por ejemplo `services.available`.
        kv.set(key, value);
        continue;
      }
      if (key.endsWith('.begin')) {
        currentKey = `${section}:${value}`;
        records.set(currentKey, { fields: new Map() });
        continue;
      }
      if (key.endsWith('.end')) {
        currentKey = null;
        continue;
      }
      if (currentKey === null) {
        warnings.push(`Registro fuera de bloque en «${section}»: ${key}`);
        continue;
      }
      const record = records.get(currentKey);
      const field = key.slice(key.indexOf('.') + 1);
      if (record) {
        record.fields.set(field, value);
      }
      continue;
    }

    kv.set(key, value);
  }

  const services: ServiceInfo[] = [];
  const containers: ContainerInfo[] = [];
  const processes: ProcessInfo[] = [];

  for (const [recordKey, record] of records) {
    const name = recordKey.slice(recordKey.indexOf(':') + 1);
    if (recordKey.startsWith('services:')) {
      services.push({
        name,
        active: record.fields.get('active') ?? 'unknown',
        enabled: record.fields.get('enabled') ?? 'unknown',
      });
    } else if (recordKey.startsWith('containers:')) {
      const info = record.fields.get('info') ?? 'missing|none||0';
      const [state, health, startedAt, restarts] = info.split('|');
      containers.push({
        name,
        state: state && state.length > 0 ? state : 'missing',
        health: health && health.length > 0 ? health : 'none',
        startedAt: startedAt && startedAt.length > 0 ? startedAt : undefined,
        restarts: Number(restarts ?? 0) || 0,
      });
    } else if (recordKey.startsWith('processes:')) {
      processes.push({ name, count: Number(record.fields.get('count') ?? 0) || 0 });
    }
  }

  const meta: MetaInfo = {};
  const hostname = kv.get('meta.hostname');
  const os = kv.get('meta.os');
  const kernel = kv.get('meta.kernel');
  const uptimeSeconds = parseNumber(kv.get('meta.uptime'));
  const remoteEpoch = parseNumber(kv.get('meta.epoch'));
  const pathExists = kv.get('meta.pathExists');
  if (hostname) meta.hostname = hostname;
  if (os) meta.os = os;
  if (kernel) meta.kernel = kernel;
  if (uptimeSeconds !== undefined) meta.uptimeSeconds = uptimeSeconds;
  if (remoteEpoch !== undefined) meta.remoteEpoch = remoteEpoch;
  if (pathExists === '0') meta.pathExists = false;
  if (pathExists === '1') meta.pathExists = true;

  const system: SystemInfo = {};
  const load = parseLoad(kv.get('sys.load'));
  const cpus = parseNumber(kv.get('sys.cpus'));
  const memory = parseMemory(kv.get('sys.mem'));
  const disk = parseDisk(kv.get('sys.disk'));
  const rootDisk = parseDisk(kv.get('sys.rootDisk'));
  if (load) system.load = load;
  if (cpus !== undefined) system.cpus = cpus;
  if (memory.total !== undefined) system.memoryTotal = memory.total;
  if (memory.used !== undefined) system.memoryUsed = memory.used;
  if (disk) system.disk = disk;
  if (rootDisk) system.rootDisk = rootDisk;

  let git: GitInfo | undefined;
  const gitPresent = kv.get('git.present');
  if (gitPresent === '1' || gitPresent === '0') {
    git = {
      present: gitPresent === '1',
      ahead: parseNumber(kv.get('git.ahead')) ?? 0,
      behind: parseNumber(kv.get('git.behind')) ?? 0,
      changed: parseNumber(kv.get('git.changed')) ?? 0,
      untracked: parseNumber(kv.get('git.untracked')) ?? 0,
      conflicted: parseNumber(kv.get('git.conflicted')) ?? 0,
      stashes: parseNumber(kv.get('git.stashes')) ?? 0,
    };
    const branch = kv.get('git.branch');
    const upstream = kv.get('git.upstream');
    const commit = parseCommit(kv.get('git.commit'));
    if (branch) git.branch = branch;
    if (upstream) git.upstream = upstream;
    if (commit) git.commit = commit;
  }

  return { meta, system, git, services, containers, processes, logs, warnings };
}
