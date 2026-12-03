/**
 * Panel HTML de estado. Se genera como texto estático, sin scripts, con una CSP
 * que solo permite los estilos con nonce. Todos los datos remotos se escapan:
 * el equipo remoto no puede inyectar HTML ni scripts en VS Code.
 */

import { randomBytes } from 'node:crypto';

import type { HostConfig, ProjectConfig } from './config';
import { sshTarget } from './config';
import { formatBytes, formatDuration, formatPercent, formatRelative, truncate } from './format';
import type { ProjectSnapshot } from './parse';
import type { ProjectStore } from './store';
import { evaluateSnapshot, formatMemoryRatio, type HealthLevel } from './status';

const LEVEL_LABEL: Record<HealthLevel, string> = {
  ok: 'Correcto',
  info: 'Info',
  warn: 'Atención',
  error: 'Error',
  unknown: 'Sin datos',
};

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ESCAPES[character] ?? character);
}

function badge(level: HealthLevel): string {
  return `<span class="badge badge-${level}">${LEVEL_LABEL[level]}</span>`;
}

function serviceClass(active: string): string {
  const state = active.toLowerCase();
  if (state === 'active') return 'ok';
  if (state === 'activating' || state === 'reloading' || state === 'unknown') return 'warn';
  return 'err';
}

function containerClass(state: string, health: string): string {
  const s = state.toLowerCase();
  const h = health.toLowerCase();
  if (s === 'running' && h === 'unhealthy') return 'err';
  if (s === 'running' && h === 'starting') return 'warn';
  if (s === 'running') return 'ok';
  if (s === 'exited' || s === 'dead' || s === 'missing') return 'err';
  return 'warn';
}

function progress(value: number, label: string): string {
  const safe = Math.max(0, Math.min(100, Math.round(value)));
  return `<div class="metric"><span>${escapeHtml(label)}</span>
    <progress max="100" value="${safe}"></progress><span class="metric-value">${safe} %</span></div>`;
}

function renderGit(snapshot: ProjectSnapshot): string {
  const git = snapshot.git;
  if (!git) {
    return '<p class="muted">Git no está disponible.</p>';
  }
  if (!git.present) {
    return '<p class="muted">La ruta no es un repositorio Git.</p>';
  }
  const rows: string[] = [];
  rows.push(`<div class="kv"><span>Rama</span><strong>${escapeHtml(git.branch ?? '—')}</strong></div>`);
  if (git.upstream) {
    rows.push(`<div class="kv"><span>Upstream</span><strong>${escapeHtml(git.upstream)}</strong></div>`);
    rows.push(
      `<div class="kv"><span>Sync</span><strong>↑ ${git.ahead} · ↓ ${git.behind}</strong></div>`,
    );
  }
  rows.push(
    `<div class="kv"><span>Cambios</span><strong>${git.changed} cambio(s) · ${git.untracked} sin seguimiento</strong></div>`,
  );
  if (git.stashes > 0) {
    rows.push(`<div class="kv"><span>Stash</span><strong>${git.stashes}</strong></div>`);
  }
  if (git.commit) {
    const when = git.commit.when.length > 40 ? git.commit.when.slice(0, 40) : git.commit.when;
    rows.push(
      `<div class="commit"><code>${escapeHtml(git.commit.hash)}</code> ${escapeHtml(truncate(git.commit.subject, 110))}
       <div class="muted">${escapeHtml(git.commit.author)} · ${escapeHtml(when)}</div></div>`,
    );
  }
  return rows.join('\n');
}

function renderServices(snapshot: ProjectSnapshot): string {
  if (snapshot.services.length === 0) {
    return '<p class="muted">Sin servicios configurados.</p>';
  }
  return `<ul class="list">${snapshot.services
    .map(
      (service) =>
        `<li><span class="dot ${serviceClass(service.active)}"></span><span class="name">${escapeHtml(
          service.name,
        )}</span><span class="muted">${escapeHtml(service.active)} · ${escapeHtml(service.enabled)}</span></li>`,
    )
    .join('')}</ul>`;
}

function renderContainers(snapshot: ProjectSnapshot): string {
  if (snapshot.containers.length === 0) {
    return '<p class="muted">Sin contenedores configurados.</p>';
  }
  return `<ul class="list">${snapshot.containers
    .map((container) => {
      const health = container.health !== 'none' ? ` · ${container.health}` : '';
      return `<li><span class="dot ${containerClass(container.state, container.health)}"></span><span class="name">${escapeHtml(
        container.name,
      )}</span><span class="muted">${escapeHtml(container.state)}${escapeHtml(health)}</span></li>`;
    })
    .join('')}</ul>`;
}

function renderProcesses(snapshot: ProjectSnapshot): string {
  if (snapshot.processes.length === 0) {
    return '<p class="muted">Sin procesos configurados.</p>';
  }
  return `<ul class="list">${snapshot.processes
    .map(
      (process) =>
        `<li><span class="dot ${process.count > 0 ? 'ok' : 'warn'}"></span><span class="name">${escapeHtml(
          process.name,
        )}</span><span class="muted">${process.count} proceso(s)</span></li>`,
    )
    .join('')}</ul>`;
}

function renderSystem(snapshot: ProjectSnapshot): string {
  const system = snapshot.system;
  const parts: string[] = [];
  parts.push(`<div class="kv"><span>Uptime</span><strong>${formatDuration(snapshot.meta.uptimeSeconds)}</strong></div>`);
  if (system.load) {
    const cpus = system.cpus ?? 0;
    parts.push(
      `<div class="kv"><span>Carga</span><strong>${system.load.map((n) => n.toFixed(2)).join(' · ')}</strong>${
        cpus > 0 ? `<span class="muted">${cpus} CPU</span>` : ''
      }</div>`,
    );
  }
  const memoryPercent = formatMemoryRatio(system.memoryUsed, system.memoryTotal);
  if (memoryPercent !== undefined) {
    parts.push(
      progress(memoryPercent * 100, `Memoria ${formatBytes(system.memoryUsed)} / ${formatBytes(system.memoryTotal)}`),
    );
  }
  if (system.disk) {
    parts.push(progress(system.disk.percent, `Disco proyecto ${formatBytes(system.disk.used)} / ${formatBytes(system.disk.total)}`));
  }
  if (system.rootDisk && system.rootDisk.percent !== system.disk?.percent) {
    parts.push(progress(system.rootDisk.percent, `Disco raíz ${formatBytes(system.rootDisk.used)} / ${formatBytes(system.rootDisk.total)}`));
  }
  if (system.memoryUsed !== undefined && system.memoryTotal !== undefined) {
    parts.push(
      `<div class="kv"><span>Disponible</span><strong>${formatPercent(
        system.memoryTotal - system.memoryUsed,
        system.memoryTotal,
      )}</strong></div>`,
    );
  }
  return parts.join('\n');
}

function renderLogs(snapshot: ProjectSnapshot, project: ProjectConfig): string {
  if (!project.logCommand) {
    return '<p class="muted">Configura «logCommand» para ver registros.</p>';
  }
  if (snapshot.logs.length === 0) {
    return '<p class="muted">El comando no devolvió líneas.</p>';
  }
  const tail = snapshot.logs.slice(-14).join('\n');
  return `<pre class="logs">${escapeHtml(tail)}</pre>`;
}

function renderIssues(snapshot: ProjectSnapshot): string {
  const report = evaluateSnapshot(snapshot);
  if (report.issues.length === 0) {
    return '<p class="muted">Sin incidencias detectadas.</p>';
  }
  return `<ul class="issues">${report.issues
    .map(
      (issue) =>
        `<li class="issue-${issue.level}"><span class="tag">${
          issue.level === 'error' ? 'ERROR' : issue.level === 'warn' ? 'AVISO' : 'INFO'
        }</span>${escapeHtml(issue.message)}</li>`,
    )
    .join('')}</ul>`;
}

function renderProject(
  host: HostConfig,
  project: ProjectConfig,
  snapshot: ProjectSnapshot | undefined,
  now: number,
): string {
  const report = evaluateSnapshot(snapshot);
  const connection = `${host.label} · ssh ${sshTarget(host)}`;
  const updated = snapshot ? formatRelative(snapshot.fetchedAt, now) : 'sin datos';

  const snapshotOrEmpty: ProjectSnapshot = snapshot ?? {
    projectId: project.id,
    fetchedAt: now,
    durationMs: 0,
    meta: {},
    system: {},
    services: [],
    containers: [],
    processes: [],
    logs: [],
    warnings: [],
  };

  return `<section class="card card-${report.level}">
    <header>
      <div>
        <h2>${escapeHtml(project.label)}</h2>
        <p class="muted">${escapeHtml(connection)} · ${escapeHtml(project.path)}</p>
      </div>
      ${badge(report.level)}
    </header>
    ${
      snapshot?.error
        ? `<p class="error-box"><strong>ERROR</strong> ${escapeHtml(snapshot.error)}</p>`
        : `<div class="grid">
            <div><h3>Git</h3>${renderGit(snapshotOrEmpty)}</div>
            <div><h3>Sistema</h3>${renderSystem(snapshotOrEmpty)}</div>
            <div><h3>Servicios</h3>${renderServices(snapshotOrEmpty)}</div>
            <div><h3>Contenedores</h3>${renderContainers(snapshotOrEmpty)}</div>
            <div><h3>Procesos</h3>${renderProcesses(snapshotOrEmpty)}</div>
            <div class="wide"><h3>Registros recientes</h3>${renderLogs(snapshotOrEmpty, project)}</div>
            <div class="wide"><h3>Diagnóstico</h3>${renderIssues(snapshotOrEmpty)}</div>
          </div>`
    }
    <footer>
      <span>Actualizado ${escapeHtml(updated)}</span>
      ${snapshot ? `<span>${snapshot.durationMs} ms</span>` : ''}
    </footer>
  </section>`;
}

const STYLES = `
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 18px;
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
  }
  h1 { font-size: 1.35rem; margin: 0 0 4px; font-weight: 600; }
  .subtitle { margin: 0 0 18px; color: var(--vscode-descriptionForeground); }
  .cards { display: grid; gap: 16px; grid-template-columns: repeat(auto-fill, minmax(460px, 1fr)); }
  .card {
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35));
    border-radius: 10px; padding: 16px;
    background: var(--vscode-editorWidget-background, transparent);
  }
  .card-error { border-left: 4px solid var(--vscode-charts-red, #d13438); }
  .card-warn { border-left: 4px solid var(--vscode-charts-yellow, #cca700); }
  .card-ok { border-left: 4px solid var(--vscode-charts-green, #388a34); }
  .card-info { border-left: 4px solid var(--vscode-charts-blue, #3794ff); }
  .card-unknown { border-left: 4px solid var(--vscode-descriptionForeground, #888); }
  .card header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
  h2 { font-size: 1.05rem; margin: 0 0 2px; font-weight: 600; }
  h3 { font-size: .82rem; text-transform: uppercase; letter-spacing: .06em; margin: 0 0 8px;
       color: var(--vscode-descriptionForeground); font-weight: 600; }
  .muted { color: var(--vscode-descriptionForeground); font-size: .85rem; margin: 0; }
  .badge { font-size: .72rem; font-weight: 700; padding: 3px 9px; border-radius: 999px; white-space: nowrap; }
  .badge-ok { background: var(--vscode-charts-green, #388a34); color: #fff; }
  .badge-info { background: var(--vscode-charts-blue, #3794ff); color: #fff; }
  .badge-warn { background: var(--vscode-charts-yellow, #cca700); color: #1b1b1b; }
  .badge-error { background: var(--vscode-charts-red, #d13438); color: #fff; }
  .badge-unknown { background: var(--vscode-badge-background, #555); color: var(--vscode-badge-foreground, #fff); }
  .grid { display: grid; gap: 16px 22px; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); }
  .grid .wide { grid-column: 1 / -1; }
  .kv { display: flex; justify-content: space-between; gap: 10px; padding: 3px 0; font-size: .88rem; }
  .kv span:first-child { color: var(--vscode-descriptionForeground); }
  .commit { margin-top: 8px; font-size: .85rem; line-height: 1.4; }
  code { font-family: var(--vscode-editor-font-family, monospace); background: var(--vscode-textCodeBlock-background, rgba(128,128,128,.15));
         padding: 1px 5px; border-radius: 4px; }
  .list { list-style: none; margin: 0; padding: 0; }
  .list li { display: flex; align-items: center; gap: 8px; padding: 3px 0; font-size: .88rem; }
  .list .name { font-weight: 500; }
  .list .muted { margin-left: auto; text-align: right; }
  .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--vscode-descriptionForeground, #888); }
  .dot.ok { background: var(--vscode-charts-green, #388a34); }
  .dot.warn { background: var(--vscode-charts-yellow, #cca700); }
  .dot.err { background: var(--vscode-charts-red, #d13438); }
  .metric { display: grid; grid-template-columns: 1fr 90px 44px; align-items: center; gap: 8px;
            font-size: .85rem; padding: 3px 0; }
  .metric span:first-child { color: var(--vscode-descriptionForeground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .metric-value { text-align: right; }
  progress { width: 100%; height: 7px; border: 0; border-radius: 4px; overflow: hidden; }
  progress::-webkit-progress-bar { background: var(--vscode-progressBar-background, rgba(128,128,128,.25)); border-radius: 4px; }
  progress::-webkit-progress-value { background: var(--vscode-charts-blue, #3794ff); border-radius: 4px; }
  .logs { margin: 0; padding: 10px 12px; max-height: 240px; overflow: auto; font-size: .8rem;
          font-family: var(--vscode-editor-font-family, monospace); line-height: 1.45;
          background: var(--vscode-textCodeBlock-background, rgba(128,128,128,.12));
          border-radius: 6px; white-space: pre-wrap; word-break: break-word; }
  .issues { list-style: none; margin: 0; padding: 0; font-size: .86rem; }
  .issues li { padding: 4px 0; display: flex; gap: 8px; align-items: baseline; }
  .tag { font-size: .66rem; font-weight: 700; padding: 1px 6px; border-radius: 4px; flex: none; }
  .issue-error .tag { background: var(--vscode-charts-red, #d13438); color: #fff; }
  .issue-warn .tag { background: var(--vscode-charts-yellow, #cca700); color: #1b1b1b; }
  .issue-info .tag { background: var(--vscode-charts-blue, #3794ff); color: #fff; }
  .error-box { padding: 10px 12px; border-radius: 6px; font-size: .88rem;
               background: var(--vscode-inputValidation-errorBackground, rgba(209,52,56,.15));
               border: 1px solid var(--vscode-inputValidation-errorBorder, #d13438); }
  .card footer { display: flex; justify-content: space-between; gap: 12px; margin-top: 14px; padding-top: 10px;
                 border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,.25));
                 color: var(--vscode-descriptionForeground); font-size: .78rem; }
  @media (max-width: 520px) { .cards { grid-template-columns: 1fr; } body { padding: 10px; } }
`;

export function renderDashboard(hosts: HostConfig[], store: ProjectStore, now = Date.now()): string {
  const nonce = randomBytes(16).toString('base64');
  const cards = hosts.flatMap((host) =>
    host.projects.map((project) => renderProject(host, project, store.get(`${host.id}/${project.id}`), now)),
  );
  const body =
    cards.length === 0
      ? `<p class="subtitle">No hay proyectos configurados. Usa «Configurar hosts remotos».</p>`
      : `<div class="cards">${cards.join('\n')}</div>`;

  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}';">
<title>Proyectos remotos</title>
<style nonce="${nonce}">${STYLES}</style>
</head>
<body>
<h1>Proyectos remotos</h1>
<p class="subtitle">Estado obtenido por SSH. Solo lectura: no se modifica nada en el equipo remoto.</p>
${body}
</body>
</html>`;
}
