/**
 * Utilidades puras del sistema de ficheros remoto: construcción de rutas
 * seguras, scripts POSIX de listado/stat/lectura y análisis de su salida.
 *
 * Se mantienen sin dependencias de VS Code para poder probarlas en Node.
 */

import { shQuote } from './probe';

/** Límite de tamaño para abrir un fichero en el editor. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

export interface RemoteEntry {
  name: string;
  type: 'file' | 'directory';
  size: number;
  /** Segundos desde epoch; 0 si el remoto no pudo obtenerlo. */
  mtime: number;
}

export type RemoteStat = Omit<RemoteEntry, 'name'>;

export class RemotePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemotePathError';
  }
}

/**
 * Convierte una ruta de URI de VS Code en segmentos relativos seguros.
 * Rechaza `..` y bytes nulos; ignora `.` y barras repetidas.
 */
export function safeSegments(uriPath: string): string[] {
  const segments: string[] = [];
  for (const segment of uriPath.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      throw new RemotePathError('La ruta intenta salir del proyecto.');
    }
    if (segment.includes('\u0000')) {
      throw new RemotePathError('La ruta contiene bytes nulos.');
    }
    segments.push(segment);
  }
  return segments;
}

/** Une la raíz remota del proyecto con una ruta relativa validada. */
export function joinRemotePath(root: string, uriPath: string): string {
  if (!root.startsWith('/')) {
    throw new RemotePathError('La raíz del proyecto debe ser absoluta.');
  }
  const segments = safeSegments(uriPath);
  const base = root.replace(/\/+$/, '');
  if (segments.length === 0) {
    return base.length > 0 ? base : '/';
  }
  return `${base}/${segments.join('/')}`;
}

const MTIME_HINT =
  `stat -c %Y -- "$rps_p" 2>/dev/null || stat -f %m "$rps_p" 2>/dev/null || echo 0`;

/** Script que lista un directorio con registros tipo\0tamaño\0mtime\0nombre\0. */
export function buildListingScript(directory: string): string {
  return [
    'export LC_ALL=C',
    `rps_dir=${shQuote(directory)}`,
    'if [ ! -d "$rps_dir" ]; then exit 4; fi',
    'cd "$rps_dir" || exit 4',
    'for rps_f in * .[!.]* ..?*; do',
    '  [ -e "$rps_f" ] || [ -L "$rps_f" ] || continue',
    '  if [ -d "$rps_f" ]; then',
    '    rps_t=d; rps_s=0',
    '  elif [ -f "$rps_f" ]; then',
    '    rps_t=f; rps_s=$(wc -c < "$rps_f" 2>/dev/null || echo 0)',
    '  else',
    '    continue',
    '  fi',
    '  rps_p=$rps_f',
    `  rps_m=$(${MTIME_HINT})`,
    `  printf '%s\\000%s\\000%s\\000%s\\000' "$rps_t" "$rps_s" "$rps_m" "$rps_f"`,
    'done',
    'exit 0',
    '',
  ].join('\n');
}

/** Script que devuelve tipo\0tamaño\0mtime\0 para una ruta concreta. */
export function buildStatScript(remotePath: string): string {
  return [
    'export LC_ALL=C',
    `rps_p=${shQuote(remotePath)}`,
    'if [ -d "$rps_p" ]; then',
    `  rps_m=$(${MTIME_HINT})`,
    `  printf 'd\\0000\\000%s\\000' "$rps_m"`,
    '  exit 0',
    'fi',
    'if [ -f "$rps_p" ]; then',
    '  rps_s=$(wc -c < "$rps_p" 2>/dev/null || echo 0)',
    `  rps_m=$(${MTIME_HINT})`,
    `  printf 'f\\000%s\\000%s\\000' "$rps_s" "$rps_m"`,
    '  exit 0',
    'fi',
    'exit 4',
    '',
  ].join('\n');
}

/** Script que devuelve el contenido en base64, con límite de tamaño. */
export function buildReadScript(remotePath: string): string {
  return [
    'export LC_ALL=C',
    `rps_p=${shQuote(remotePath)}`,
    'if [ ! -f "$rps_p" ]; then exit 4; fi',
    'rps_s=$(wc -c < "$rps_p" 2>/dev/null || echo 0)',
    `if [ "$rps_s" -gt ${MAX_FILE_BYTES} ] 2>/dev/null; then exit 5; fi`,
    'base64 < "$rps_p" || exit 6',
    'exit 0',
    '',
  ].join('\n');
}

function toNumber(value: string | undefined): number {
  const parsed = Number((value ?? '').trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

/** Analiza la salida NUL de `buildListingScript`. */
export function parseListing(output: string): RemoteEntry[] {
  const tokens = output.split('\u0000');
  const entries: RemoteEntry[] = [];
  for (let index = 0; index + 3 < tokens.length; index += 4) {
    const type = tokens[index];
    const name = tokens[index + 3];
    if ((type !== 'd' && type !== 'f') || !name) {
      continue;
    }
    entries.push({
      name,
      type: type === 'd' ? 'directory' : 'file',
      size: toNumber(tokens[index + 1]),
      mtime: toNumber(tokens[index + 2]),
    });
  }
  return entries;
}

/** Analiza la salida NUL de `buildStatScript`. */
export function parseStatOutput(output: string): RemoteStat | undefined {
  const [type, size, mtime] = output.split('\u0000');
  if (type !== 'd' && type !== 'f') {
    return undefined;
  }
  return {
    type: type === 'd' ? 'directory' : 'file',
    size: toNumber(size),
    mtime: toNumber(mtime),
  };
}
