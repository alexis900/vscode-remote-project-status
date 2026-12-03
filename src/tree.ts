import * as vscode from 'vscode';

import { projectKey, sshTarget, type HostConfig, type ProjectConfig } from './config';
import { formatBytes, formatDuration, formatPercent, formatRelative, truncate } from './format';
import type { ProjectSnapshot } from './parse';
import { evaluateSnapshot, worstLevel, type HealthLevel } from './status';

export interface TreeDeps {
  getHosts(): HostConfig[];
  getSnapshot(projectKey: string): ProjectSnapshot | undefined;
  getConfigErrors(): string[];
  isRefreshing(projectKey: string): boolean;
}

interface NodeOptions {
  label: string;
  description?: string;
  tooltip?: string;
  icon?: vscode.ThemeIcon | vscode.Uri;
  collapsible?: vscode.TreeItemCollapsibleState;
  contextValue?: string;
  command?: vscode.Command;
  children?: TreeNode[];
  hostId?: string;
  projectId?: string;
}

export class TreeNode {
  constructor(private readonly options: NodeOptions) {}

  get hostId(): string | undefined {
    return this.options.hostId;
  }

  get projectId(): string | undefined {
    return this.options.projectId;
  }

  getChildren(): TreeNode[] {
    return this.options.children ?? [];
  }

  toTreeItem(): vscode.TreeItem {
    const item = new vscode.TreeItem(
      this.options.label,
      this.options.collapsible ??
        (this.options.children && this.options.children.length > 0
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.None),
    );
    if (this.options.description !== undefined) {
      item.description = this.options.description;
    }
    if (this.options.tooltip !== undefined) {
      item.tooltip = this.options.tooltip;
    }
    if (this.options.icon !== undefined) {
      item.iconPath = this.options.icon;
    }
    if (this.options.contextValue !== undefined) {
      item.contextValue = this.options.contextValue;
    }
    if (this.options.command !== undefined) {
      item.command = this.options.command;
    }
    return item;
  }
}

export function healthIcon(level: HealthLevel): vscode.ThemeIcon {
  switch (level) {
    case 'ok':
      return new vscode.ThemeIcon('pass', new vscode.ThemeColor('charts.green'));
    case 'info':
      return new vscode.ThemeIcon('info', new vscode.ThemeColor('charts.blue'));
    case 'warn':
      return new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow'));
    case 'error':
      return new vscode.ThemeIcon('error', new vscode.ThemeColor('charts.red'));
    default:
      return new vscode.ThemeIcon('circle-slash', new vscode.ThemeColor('descriptionForeground'));
  }
}

function leaf(label: string, options: Omit<NodeOptions, 'label' | 'collapsible'> = {}): TreeNode {
  return new TreeNode({ label, ...options, collapsible: vscode.TreeItemCollapsibleState.None });
}

function group(label: string, icon: string, children: TreeNode[]): TreeNode {
  return new TreeNode({
    label,
    icon: new vscode.ThemeIcon(icon),
    collapsible:
      children.length > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
    children,
  });
}

function gitChildren(project: ProjectConfig, snapshot: ProjectSnapshot): TreeNode[] {
  const git = snapshot.git;
  if (!git) {
    return [leaf('Git no disponible en el equipo remoto', { icon: new vscode.ThemeIcon('warning') })];
  }
  if (!git.present) {
    return [
      leaf('La ruta no es un repositorio Git', {
        icon: new vscode.ThemeIcon('info'),
        tooltip: project.path,
      }),
    ];
  }

  const children: TreeNode[] = [
    leaf(git.branch ?? '(sin rama)', {
      description: git.upstream ? `→ ${git.upstream}` : 'sin upstream',
      icon: new vscode.ThemeIcon('git-branch'),
      tooltip: git.upstream
        ? `Rama ${git.branch} siguiendo ${git.upstream}`
        : `Rama ${git.branch} sin upstream configurado`,
    }),
    leaf(`↑ ${git.ahead}  ↓ ${git.behind}`, {
      description: git.ahead === 0 && git.behind === 0 ? 'sincronizado' : 'respecto al upstream',
      icon: new vscode.ThemeIcon('sync'),
      tooltip: `${git.ahead} commits locales sin subir, ${git.behind} commits remotos sin traer`,
    }),
    leaf(`${git.changed} cambio(s)`, {
      description: `${git.untracked} sin seguimiento${git.conflicted > 0 ? ` · ${git.conflicted} conflicto(s)` : ''}`,
      icon:
        git.conflicted > 0
          ? new vscode.ThemeIcon('error', new vscode.ThemeColor('charts.red'))
          : new vscode.ThemeIcon('diff'),
      tooltip: `git status en ${project.path}: ${git.changed} entradas`,
    }),
  ];

  if (git.stashes > 0) {
    children.push(
      leaf(`${git.stashes} stash`, { icon: new vscode.ThemeIcon('archive'), tooltip: 'Entradas en git stash' }),
    );
  }
  if (git.commit) {
    children.push(
      leaf(truncate(git.commit.subject, 64), {
        description: git.commit.hash,
        icon: new vscode.ThemeIcon('git-commit'),
        tooltip: `${git.commit.hash} · ${git.commit.author} · ${git.commit.when}\n${git.commit.subject}`,
      }),
    );
  }
  return children;
}

function systemChildren(snapshot: ProjectSnapshot): TreeNode[] {
  const system = snapshot.system;
  const children: TreeNode[] = [];

  children.push(
    leaf('Uptime', {
      description: formatDuration(snapshot.meta.uptimeSeconds),
      icon: new vscode.ThemeIcon('clock'),
      tooltip: snapshot.meta.hostname
        ? `${snapshot.meta.os ?? 'Sistema'} · ${snapshot.meta.hostname} · kernel ${snapshot.meta.kernel ?? '?'}`
        : undefined,
    }),
  );

  if (system.load) {
    children.push(
      leaf('Carga (1/5/15 min)', {
        description: `${system.load.map((n) => n.toFixed(2)).join(' / ')} · ${system.cpus ?? '?'} CPU`,
        icon: new vscode.ThemeIcon('pulse'),
      }),
    );
  }

  if (system.memoryUsed !== undefined && system.memoryTotal !== undefined) {
    children.push(
      leaf('Memoria', {
        description: `${formatBytes(system.memoryUsed)} / ${formatBytes(system.memoryTotal)} (${formatPercent(
          system.memoryUsed,
          system.memoryTotal,
        )})`,
        icon: new vscode.ThemeIcon('server'),
      }),
    );
  }

  for (const [label, disk] of [
    ['Disco del proyecto', system.disk],
    ['Disco raíz', system.rootDisk],
  ] as const) {
    if (!disk) {
      continue;
    }
    const icon =
      disk.percent >= 95
        ? new vscode.ThemeIcon('database', new vscode.ThemeColor('charts.red'))
        : disk.percent >= 85
          ? new vscode.ThemeIcon('database', new vscode.ThemeColor('charts.yellow'))
          : new vscode.ThemeIcon('database');
    children.push(
      leaf(label, {
        description: `${formatBytes(disk.used)} / ${formatBytes(disk.total)} (${disk.percent} %)`,
        icon,
        tooltip: `${formatBytes(disk.available)} disponibles`,
      }),
    );
  }

  return children;
}

function serviceChildren(snapshot: ProjectSnapshot): TreeNode[] {
  if (snapshot.services.length === 0) {
    return [leaf('Sin servicios configurados', { icon: new vscode.ThemeIcon('info') })];
  }
  return snapshot.services.map((service) => {
    const active = service.active.toLowerCase();
    const level: HealthLevel =
      active === 'active'
        ? 'ok'
        : active === 'activating' || active === 'reloading' || active === 'unknown'
          ? 'warn'
          : 'error';
    return leaf(service.name, {
      description: `${service.active} · ${service.enabled}`,
      icon: healthIcon(level),
      tooltip: `systemctl is-active: ${service.active}\nsystemctl is-enabled: ${service.enabled}`,
    });
  });
}

function containerChildren(snapshot: ProjectSnapshot): TreeNode[] {
  if (snapshot.containers.length === 0) {
    return [leaf('Sin contenedores configurados', { icon: new vscode.ThemeIcon('info') })];
  }
  return snapshot.containers.map((container) => {
    const state = container.state.toLowerCase();
    const health = container.health.toLowerCase();
    let level: HealthLevel = 'ok';
    if (state === 'running' && health === 'unhealthy') level = 'error';
    else if (state === 'running' && health === 'starting') level = 'warn';
    else if (state !== 'running') level = state === 'exited' || state === 'dead' || state === 'missing' ? 'error' : 'warn';

    const healthText = health !== 'none' ? ` · ${health}` : '';
    return leaf(container.name, {
      description: `${container.state}${healthText}${
        container.restarts > 0 ? ` · ${container.restarts} reinicios` : ''
      }`,
      icon: healthIcon(level),
      tooltip: container.startedAt ? `Iniciado: ${container.startedAt}` : undefined,
    });
  });
}

function processChildren(snapshot: ProjectSnapshot): TreeNode[] {
  if (snapshot.processes.length === 0) {
    return [leaf('Sin procesos configurados', { icon: new vscode.ThemeIcon('info') })];
  }
  return snapshot.processes.map((process) =>
    leaf(process.name, {
      description: `${process.count} proceso(s)`,
      icon: healthIcon(process.count > 0 ? 'ok' : 'warn'),
      tooltip: `pgrep -x ${process.name}: ${process.count}`,
    }),
  );
}

function issueChildren(snapshot: ProjectSnapshot): TreeNode[] {
  const report = evaluateSnapshot(snapshot);
  if (report.issues.length === 0) {
    return [leaf('Sin incidencias detectadas', { icon: healthIcon('ok') })];
  }
  return report.issues.map((issue) =>
    leaf(issue.message, {
      icon: healthIcon(issue.level),
      tooltip: issue.level === 'error' ? 'Error' : issue.level === 'warn' ? 'Aviso' : 'Información',
    }),
  );
}

function projectChildren(
  host: HostConfig,
  project: ProjectConfig,
  snapshot: ProjectSnapshot | undefined,
  refreshing: boolean,
): TreeNode[] {
  const key = projectKey(host, project);
  if (refreshing && !snapshot) {
    return [leaf('Consultando por SSH…', { icon: new vscode.ThemeIcon('sync~spin') })];
  }
  if (!snapshot) {
    return [
      leaf('Sin datos todavía', {
        description: 'pulsa actualizar',
        icon: new vscode.ThemeIcon('circle-slash'),
        command: { command: 'remoteProjectStatus.refreshProject', title: 'Actualizar', arguments: [key] },
      }),
    ];
  }
  if (snapshot.error) {
    return [
      leaf('Error de sondeo', {
        description: 'ver detalles',
        icon: healthIcon('error'),
        tooltip: snapshot.error,
        command: { command: 'remoteProjectStatus.showOutput', title: 'Ver salida de errores' },
      }),
      leaf(truncate(snapshot.error, 90), { icon: healthIcon('error'), tooltip: snapshot.error }),
    ];
  }

  const report = evaluateSnapshot(snapshot);
  const children: TreeNode[] = [
    new TreeNode({
      label: 'Diagnóstico',
      icon: new vscode.ThemeIcon(report.issues.length > 0 ? 'warning' : 'pass'),
      collapsible:
        report.issues.length > 0
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.None,
      children: issueChildren(snapshot),
    }),
  ];

  if (snapshot.git) {
    const conflicts = snapshot.git.conflicted;
    children.push(
      new TreeNode({
        label: 'Git',
        description: snapshot.git.present
          ? `${snapshot.git.branch ?? '—'}${conflicts > 0 ? ' · conflicto' : ''}`
          : 'sin repositorio',
        icon: new vscode.ThemeIcon('source-control'),
        collapsible: vscode.TreeItemCollapsibleState.Expanded,
        children: gitChildren(project, snapshot),
      }),
    );
  }

  children.push(
    group(
      `Servicios (${snapshot.services.length})`,
      'server-process',
      serviceChildren(snapshot),
    ),
    group(
      `Contenedores (${snapshot.containers.length})`,
      'vm',
      containerChildren(snapshot),
    ),
    group(`Procesos (${snapshot.processes.length})`, 'server-environment', processChildren(snapshot)),
    group('Sistema', 'device-desktop', systemChildren(snapshot)),
    leaf(project.logCommand ? 'Registros recientes' : 'Registros no configurados', {
      description: project.logCommand ? `${snapshot.logs.length} líneas` : 'logCommand',
      icon: new vscode.ThemeIcon('output'),
      command: { command: 'remoteProjectStatus.showLogs', title: 'Ver registros', arguments: [key] },
      tooltip: project.logCommand ?? 'Añade «logCommand» a la configuración del proyecto.',
    }),
  );

  if (refreshing) {
    children.push(leaf('Actualizando…', { icon: new vscode.ThemeIcon('sync~spin') }));
  }
  if (snapshot.warnings.length > 0) {
    children.push(
      group(
        'Avisos del sondeo',
        'info',
        snapshot.warnings.map((warning) => leaf(warning, { icon: new vscode.ThemeIcon('info') })),
      ),
    );
  }

  return children;
}

function projectNode(host: HostConfig, project: ProjectConfig, deps: TreeDeps): TreeNode {
  const key = projectKey(host, project);
  const snapshot = deps.getSnapshot(key);
  const refreshing = deps.isRefreshing(key);
  const report = evaluateSnapshot(snapshot);

  const description = snapshot
    ? formatRelative(snapshot.fetchedAt)
    : refreshing
      ? 'consultando…'
      : 'sin datos';

  const icon = refreshing
    ? new vscode.ThemeIcon('sync~spin')
    : snapshot
      ? healthIcon(report.level)
      : new vscode.ThemeIcon('folder');

  return new TreeNode({
    label: project.label,
    description,
    tooltip: [
      project.label,
      `Host: ${host.label} (${sshTarget(host)})`,
      `Ruta: ${project.path}`,
      snapshot ? `Estado: ${prettyLevel(report.level)}` : 'Estado: sin datos',
      snapshot ? report.issues[0]?.message ?? 'Sin incidencias.' : 'Pulsa actualizar para consultar.',
    ].join('\n'),
    icon,
    collapsible: vscode.TreeItemCollapsibleState.Expanded,
    contextValue: 'rps.project',
    hostId: host.id,
    projectId: key,
    children: projectChildren(host, project, snapshot, refreshing),
  });
}

function hostNode(host: HostConfig, deps: TreeDeps): TreeNode {
  const snapshots = host.projects.map((project) => deps.getSnapshot(projectKey(host, project)));
  const levels = snapshots.map((snapshot) => evaluateSnapshot(snapshot).level);
  const level = worstLevel(levels);
  const withData = snapshots.filter((snapshot) => snapshot !== undefined).length;
  const errorCount = host.projects.filter(
    (project) => evaluateSnapshot(deps.getSnapshot(projectKey(host, project))).level === 'error',
  ).length;
  const anyRefreshing = host.projects.some((project) => deps.isRefreshing(projectKey(host, project)));

  const descriptionParts = [`${host.projects.length} proyecto(s)`];
  if (errorCount > 0) {
    descriptionParts.push(`${errorCount} con error`);
  } else if (withData < host.projects.length) {
    descriptionParts.push(`${withData} consultado(s)`);
  }

  const icon = anyRefreshing
    ? new vscode.ThemeIcon('sync~spin')
    : withData > 0
      ? healthIcon(level)
      : new vscode.ThemeIcon('remote');

  const children =
    host.projects.length > 0
      ? host.projects.map((project) => projectNode(host, project, deps))
      : [leaf('Sin proyectos configurados', { icon: new vscode.ThemeIcon('info') })];

  return new TreeNode({
    label: host.label,
    description: descriptionParts.join(' · '),
    tooltip: [
      `Host: ${host.label}`,
      `Conexión: ssh ${sshTarget(host)}`,
      `Proyectos: ${host.projects.length}`,
      level === 'unknown' ? 'Sin datos todavía.' : `Estado: ${prettyLevel(level)}`,
    ].join('\n'),
    icon,
    collapsible: vscode.TreeItemCollapsibleState.Expanded,
    contextValue: 'rps.host',
    hostId: host.id,
    children,
  });
}

function prettyLevel(level: HealthLevel): string {
  switch (level) {
    case 'ok':
      return 'correcto';
    case 'info':
      return 'informativo';
    case 'warn':
      return 'atención';
    case 'error':
      return 'error';
    default:
      return 'sin datos';
  }
}

export class StatusTreeProvider implements vscode.TreeDataProvider<TreeNode> {
  private readonly emitter = new vscode.EventEmitter<TreeNode | undefined | void>();

  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly deps: TreeDeps) {}

  refresh(): void {
    this.emitter.fire();
  }

  getChildren(element?: TreeNode): TreeNode[] {
    if (element) {
      return element.getChildren();
    }

    const hosts = this.deps.getHosts();
    const errors = this.deps.getConfigErrors();
    const nodes: TreeNode[] = [];

    if (errors.length > 0) {
      nodes.push(
        group(
          `Errores de configuración (${errors.length})`,
          'warning',
          errors.map((error) => leaf(error, { icon: healthIcon('warn') })),
        ),
      );
    }

    if (hosts.length === 0) {
      nodes.push(
        leaf('No hay hosts configurados', {
          description: 'abrir ajustes',
          icon: new vscode.ThemeIcon('add'),
          command: { command: 'remoteProjectStatus.openSettings', title: 'Configurar hosts remotos' },
        }),
      );
      return nodes;
    }

    for (const host of hosts) {
      nodes.push(hostNode(host, this.deps));
    }
    return nodes;
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    return element.toTreeItem();
  }
}
