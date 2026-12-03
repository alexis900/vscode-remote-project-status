/**
 * Generación del script POSIX que se ejecuta en el equipo remoto.
 *
 * Un único script por proyecto recoge todo el estado en una sola conexión SSH.
 * Los valores de configuración se citan con comillas simples antes de
 * interpolarlos; los comandos de log son la única excepción y se documentan como
 * configuración de confianza.
 */

import type { ProjectConfig } from './config';

export interface ProbeOptions {
  logLines: number;
}

/**
 * Cita un valor para `sh` usando comillas simples y escapando las internas.
 * Ejemplo: `a'b` -> `'a'\''b'`.
 */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Emite una lista separada por saltos de línea. Los elementos nunca contienen
 * saltos de línea (se validan en config.ts), así que el recorrido con
 * `while IFS= read -r` es seguro y no depende de word splitting.
 */
function emitList(variable: string, values: readonly string[]): string[] {
  return [`${variable}=${shQuote(values.join('\n'))}`];
}

/**
 * Construye el script remoto. No incluye credenciales y no escribe en disco.
 */
export function buildProbeScript(project: ProjectConfig, options: ProbeOptions): string {
  const logLines = Math.min(1000, Math.max(0, Math.trunc(options.logLines)));
  const logCommand = project.logCommand ?? '';
  const lines: string[] = [];

  lines.push('#!/bin/sh');
  lines.push('# Sondeo generado por Remote Project Status. Solo lectura.');
  lines.push('export LC_ALL=C');
  lines.push('export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin');
  lines.push(`RPS_PATH=${shQuote(project.path)}`);
  lines.push(`RPS_LOG_CMD=${shQuote(logCommand)}`);
  lines.push(`RPS_LOG_LINES=${logLines}`);
  lines.push(...emitList('RPS_SERVICES', project.services));
  lines.push(...emitList('RPS_CONTAINERS', project.containers));
  lines.push(...emitList('RPS_PROCESSES', project.processes));
  lines.push('');
  lines.push('rps_kv() {');
  lines.push(`  printf '%s=%s\\n' "$1" "$2"`);
  lines.push('}');
  lines.push('');
  lines.push('rps_section() {');
  lines.push(`  printf '@@SECTION %s\\n' "$1"`);
  lines.push('}');
  lines.push('');

  // --- meta -----------------------------------------------------------------
  lines.push('rps_section meta');
  lines.push(`rps_kv meta.epoch "$(date +%s 2>/dev/null)"`);
  lines.push(`rps_kv meta.hostname "$(uname -n 2>/dev/null)"`);
  lines.push(`rps_kv meta.kernel "$(uname -r 2>/dev/null)"`);
  lines.push(`rps_kv meta.uptime "$(cut -d. -f1 /proc/uptime 2>/dev/null)"`);
  lines.push('if [ -d "$RPS_PATH" ]; then');
  lines.push('  rps_kv meta.pathExists 1');
  lines.push('else');
  lines.push('  rps_kv meta.pathExists 0');
  lines.push('fi');
  lines.push('rps_os=""');
  lines.push('if [ -r /etc/os-release ]; then');
  lines.push(`  rps_os=$(. /etc/os-release 2>/dev/null; printf '%s' "\${PRETTY_NAME:-\${NAME:-}}")`);
  lines.push('fi');
  lines.push('rps_kv meta.os "$rps_os"');
  lines.push('');

  // --- system ---------------------------------------------------------------
  lines.push('rps_section system');
  lines.push(`rps_kv sys.load "$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)"`);
  lines.push(`rps_kv sys.cpus "$(getconf _NPROCESSORS_ONLN 2>/dev/null)"`);
  lines.push(
    `rps_kv sys.mem "$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{if(t) printf "%s %s", t*1024, (t-a)*1024}' /proc/meminfo 2>/dev/null)"`,
  );
  lines.push(
    `rps_kv sys.disk "$(df -Pk "$RPS_PATH" 2>/dev/null | awk 'NR==2{printf "%s %s %s %s", $2*1024, $3*1024, $4*1024, $5}')"`,
  );
  lines.push(
    `rps_kv sys.rootDisk "$(df -Pk / 2>/dev/null | awk 'NR==2{printf "%s %s %s %s", $2*1024, $3*1024, $4*1024, $5}')"`,
  );
  lines.push('');

  // --- git ------------------------------------------------------------------
  lines.push('rps_section git');
  lines.push('if command -v git >/dev/null 2>&1 && git -C "$RPS_PATH" rev-parse --is-inside-work-tree >/dev/null 2>&1; then');
  lines.push('  rps_kv git.present 1');
  lines.push(`  rps_kv git.branch "$(git -C "$RPS_PATH" rev-parse --abbrev-ref HEAD 2>/dev/null)"`);
  lines.push(`  rps_upstream=$(git -C "$RPS_PATH" rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null)`);
  lines.push('  rps_kv git.upstream "$rps_upstream"');
  lines.push('  if [ -n "$rps_upstream" ]; then');
  lines.push(`    rps_counts=$(git -C "$RPS_PATH" rev-list --left-right --count 'HEAD...@{u}' 2>/dev/null)`);
  lines.push(`    rps_kv git.ahead "$(printf '%s' "$rps_counts" | cut -f1)"`);
  lines.push(`    rps_kv git.behind "$(printf '%s' "$rps_counts" | cut -f2)"`);
  lines.push('  fi');
  lines.push(`  rps_changes=$(git -C "$RPS_PATH" status --porcelain 2>/dev/null)`);
  lines.push(`  rps_kv git.changed "$(printf '%s\\n' "$rps_changes" | grep -c . || true)"`);
  lines.push(`  rps_kv git.untracked "$(printf '%s\\n' "$rps_changes" | grep -c '^??' || true)"`);
  lines.push(`  rps_kv git.conflicted "$(git -C "$RPS_PATH" diff --name-only --diff-filter=U 2>/dev/null | grep -c . || true)"`);
  lines.push(`  rps_kv git.stashes "$(git -C "$RPS_PATH" stash list 2>/dev/null | grep -c . || true)"`);
  lines.push(`  rps_kv git.commit "$(git -C "$RPS_PATH" log -1 --format='%h%x1f%an%x1f%ar%x1f%s' 2>/dev/null)"`);
  lines.push('else');
  lines.push('  rps_kv git.present 0');
  lines.push('fi');
  lines.push('');

  // --- servicios systemd ----------------------------------------------------
  lines.push('rps_section services');
  lines.push('if command -v systemctl >/dev/null 2>&1; then');
  lines.push('  rps_kv services.available 1');
  lines.push(`  printf '%s\\n' "$RPS_SERVICES" | while IFS= read -r rps_unit; do`);
  lines.push('    [ -n "$rps_unit" ] || continue');
  lines.push('    rps_kv svc.begin "$rps_unit"');
  lines.push(`    rps_kv svc.active "$(systemctl is-active -- "$rps_unit" 2>/dev/null)"`);
  lines.push(`    rps_kv svc.enabled "$(systemctl is-enabled -- "$rps_unit" 2>/dev/null)"`);
  lines.push('    rps_kv svc.end "$rps_unit"');
  lines.push('  done');
  lines.push('else');
  lines.push('  rps_kv services.available 0');
  lines.push('fi');
  lines.push('');

  // --- contenedores ---------------------------------------------------------
  lines.push('rps_section containers');
  lines.push('rps_runtime=""');
  lines.push('if command -v docker >/dev/null 2>&1; then');
  lines.push('  rps_runtime=docker');
  lines.push('elif command -v podman >/dev/null 2>&1; then');
  lines.push('  rps_runtime=podman');
  lines.push('fi');
  lines.push('if [ -n "$rps_runtime" ]; then');
  lines.push('  rps_kv containers.available 1');
  lines.push(
    `  rps_fmt='{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.StartedAt}}|{{.RestartCount}}'`,
  );
  lines.push(`  printf '%s\\n' "$RPS_CONTAINERS" | while IFS= read -r rps_ctr; do`);
  lines.push('    [ -n "$rps_ctr" ] || continue');
  lines.push('    rps_kv ctr.begin "$rps_ctr"');
  lines.push(`    rps_info=$("$rps_runtime" inspect --type container --format "$rps_fmt" "$rps_ctr" 2>/dev/null)`);
  lines.push('    if [ -n "$rps_info" ]; then');
  lines.push('      rps_kv ctr.info "$rps_info"');
  lines.push('    else');
  lines.push('      rps_kv ctr.info "missing|none||0"');
  lines.push('    fi');
  lines.push('    rps_kv ctr.end "$rps_ctr"');
  lines.push('  done');
  lines.push('else');
  lines.push('  rps_kv containers.available 0');
  lines.push('fi');
  lines.push('');

  // --- procesos -------------------------------------------------------------
  lines.push('rps_section processes');
  lines.push('if command -v pgrep >/dev/null 2>&1; then');
  lines.push('  rps_kv processes.available 1');
  lines.push(`  printf '%s\\n' "$RPS_PROCESSES" | while IFS= read -r rps_proc; do`);
  lines.push('    [ -n "$rps_proc" ] || continue');
  lines.push('    rps_kv proc.begin "$rps_proc"');
  lines.push(`    rps_kv proc.count "$(pgrep -c -x -- "$rps_proc" 2>/dev/null || printf '0')"`);
  lines.push('    rps_kv proc.end "$rps_proc"');
  lines.push('  done');
  lines.push('else');
  lines.push('  rps_kv processes.available 0');
  lines.push('fi');
  lines.push('');

  // --- logs -----------------------------------------------------------------
  lines.push('rps_section logs');
  lines.push('if [ -n "$RPS_LOG_CMD" ]; then');
  lines.push('  (');
  lines.push('    cd "$RPS_PATH" 2>/dev/null || exit 0');
  lines.push('    if command -v timeout >/dev/null 2>&1; then');
  lines.push(`      timeout 15 sh -c "$RPS_LOG_CMD" 2>&1`);
  lines.push('    else');
  lines.push(`      sh -c "$RPS_LOG_CMD" 2>&1`);
  lines.push('    fi');
  lines.push(`  ) | tail -n "$RPS_LOG_LINES" | sed 's/^/log|/'`);
  lines.push('fi');
  lines.push('');
  lines.push(`printf '@@END\\n'`);

  return `${lines.join('\n')}\n`;
}
