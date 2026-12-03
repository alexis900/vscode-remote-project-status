/**
 * Punto de entrada de la extensión.
 *
 * Orquesta la configuración (hosts y proyectos), los sondeos SSH, la vista de
 * árbol, la barra de estado, el panel HTML y el documento de logs. La extensión
 * es de solo lectura: los comandos remotos se limitan a consultar estado.
 */

import * as vscode from 'vscode';

import {
  flattenProjects,
  parseHosts,
  sshTarget,
  type HostConfig,
  type ProjectRef,
} from './config';
import { renderDashboard } from './dashboard';
import {
  REMOTE_FS_SCHEME,
  RemoteFileSystemProvider,
  authorityFor,
  folderUriFor,
} from './filesystem';
import { formatRelative } from './format';
import { LogsDocumentProvider, RPS_LOGS_SCHEME } from './logs';
import { parseProbeOutput, type ProjectSnapshot } from './parse';
import { buildProbeScript, shQuote } from './probe';
import { DEFAULT_SSH_OPTIONS, runRemoteScript, type SshOptions } from './ssh';
import { describeHealth, evaluateSnapshot } from './status';
import { ProjectStore } from './store';
import { StatusTreeProvider, TreeNode } from './tree';

interface Settings {
  refreshIntervalSeconds: number;
  connectTimeoutSeconds: number;
  commandTimeoutSeconds: number;
  sshExecutable: string;
  maxLogLines: number;
  notifyOnFailure: boolean;
}

const VIEW_ID = 'remoteProjectStatus.projects';
const CONFIG_SECTION = 'remoteProjectStatus';

function readSettings(): Settings {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const clamp = (key: string, fallback: number, min: number, max: number): number => {
    const raw = config.get<number>(key, fallback);
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      return fallback;
    }
    return Math.min(max, Math.max(min, Math.trunc(raw)));
  };
  const executable = config.get<string>('sshExecutable', 'ssh');
  const maxLogLines = clamp('maxLogLines', 120, 0, 1000);
  return {
    refreshIntervalSeconds: clamp('refreshIntervalSeconds', 60, 0, 3600),
    connectTimeoutSeconds: clamp('connectTimeoutSeconds', 8, 1, 120),
    commandTimeoutSeconds: clamp('commandTimeoutSeconds', 30, 5, 300),
    sshExecutable: typeof executable === 'string' && executable.trim().length > 0 ? executable.trim() : 'ssh',
    maxLogLines,
    notifyOnFailure: config.get<boolean>('notifyOnFailure', false) === true,
  };
}

function sshOptions(settings: Settings): SshOptions {
  return {
    ...DEFAULT_SSH_OPTIONS,
    executable: settings.sshExecutable,
    connectTimeoutSeconds: settings.connectTimeoutSeconds,
    commandTimeoutSeconds: settings.commandTimeoutSeconds,
  };
}

function sanitize(message: string, maxLength = 500): string {
  // eslint-disable-next-line no-control-regex
  return message.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function emptySnapshot(ref: ProjectRef, startedAt: number, error: string): ProjectSnapshot {
  return {
    projectId: ref.key,
    fetchedAt: startedAt,
    durationMs: Date.now() - startedAt,
    meta: {},
    system: {},
    services: [],
    containers: [],
    processes: [],
    logs: [],
    warnings: [],
    error,
  };
}

async function mapLimit<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) {
        return;
      }
      await worker(item);
    }
  });
  await Promise.all(runners);
}

/** Limita operaciones concurrentes (cada una abre su propia conexión SSH). */
function createLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

function resolveProjectKey(argument: unknown): string | undefined {
  if (typeof argument === 'string' && argument.length > 0) {
    return argument;
  }
  if (argument instanceof TreeNode) {
    return argument.projectId;
  }
  return undefined;
}

function resolveHostId(argument: unknown): string | undefined {
  if (typeof argument === 'string' && argument.length > 0) {
    return argument;
  }
  if (argument instanceof TreeNode) {
    return argument.hostId;
  }
  return undefined;
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Remote Project Status');
  const store = new ProjectStore();

  let settings = readSettings();
  let parsed = parseHosts(vscode.workspace.getConfiguration(CONFIG_SECTION).get('hosts'));
  let hosts: HostConfig[] = parsed.hosts;
  let configErrors: string[] = parsed.errors;
  let refs: ProjectRef[] = flattenProjects(hosts);

  const logs = new LogsDocumentProvider(store, (key) => refs.find((ref) => ref.key === key));

  const limitFileOps = createLimiter(4);
  const fsProvider = new RemoteFileSystemProvider({
    resolve: (authority) => refs.find((ref) => authorityFor(ref) === authority),
    exec: (ref, script, maxOutputBytes) =>
      limitFileOps(async () => {
        const result = await runRemoteScript(
          { host: ref.host.host, port: ref.host.port },
          script,
          {
            ...sshOptions(settings),
            commandTimeoutSeconds: Math.min(settings.commandTimeoutSeconds, 20),
            maxOutputBytes: maxOutputBytes ?? 4 * 1024 * 1024,
          },
        );
        return {
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
        };
      }),
  });

  const refreshing = new Set<string>();
  const lastError = new Map<string, string>();
  let currentRefresh: { cancellation: vscode.CancellationTokenSource; promise: Promise<void> } | undefined;
  let autoRefreshTimer: ReturnType<typeof setInterval> | undefined;
  let dashboardPanel: vscode.WebviewPanel | undefined;
  let dashboardHostId: string | undefined;

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBar.command = 'workbench.view.extension.remoteProjectStatus';
  statusBar.name = 'Remote Project Status';

  const tree = new StatusTreeProvider({
    getHosts: () => hosts,
    getSnapshot: (key) => store.get(key),
    getConfigErrors: () => configErrors,
    isRefreshing: (key) => refreshing.has(key),
  });

  const view = vscode.window.createTreeView(VIEW_ID, {
    treeDataProvider: tree,
    showCollapseAll: true,
  });

  context.subscriptions.push(output, store, logs, statusBar, view, fsProvider);

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(RPS_LOGS_SCHEME, logs),
    vscode.workspace.registerFileSystemProvider(REMOTE_FS_SCHEME, fsProvider, {
      isCaseSensitive: true,
      isReadonly: true,
    }),
  );

  function findRef(key: string | undefined): ProjectRef | undefined {
    if (!key) {
      return undefined;
    }
    return refs.find((ref) => ref.key === key);
  }

  function findHost(hostId: string | undefined): HostConfig | undefined {
    if (!hostId) {
      return undefined;
    }
    return hosts.find((host) => host.id === hostId);
  }

  async function pickHost(): Promise<HostConfig | undefined> {
    if (hosts.length === 1) {
      return hosts[0];
    }
    const picked = await vscode.window.showQuickPick(
      hosts.map((host) => ({
        label: host.label,
        description: `${sshTarget(host)} · ${host.projects.length} proyecto(s)`,
        host,
      })),
      { placeHolder: 'Selecciona un host' },
    );
    return picked?.host;
  }

  async function pickRef(): Promise<ProjectRef | undefined> {
    if (refs.length === 1) {
      return refs[0];
    }
    const picked = await vscode.window.showQuickPick(
      refs.map((ref) => ({
        label: `${ref.host.label} · ${ref.project.label}`,
        description: ref.project.path,
        ref,
      })),
      { placeHolder: 'Selecciona un proyecto' },
    );
    return picked?.ref;
  }

  function updateStatusBar(): void {
    if (refs.length === 0) {
      statusBar.hide();
      return;
    }
    const reports = refs.map((ref) => ({
      ref,
      snapshot: store.get(ref.key),
      report: evaluateSnapshot(store.get(ref.key)),
    }));
    const withData = reports.filter((entry) => entry.snapshot !== undefined).length;
    const errors = reports.filter((entry) => entry.report.level === 'error').length;
    const warnings = reports.filter((entry) => entry.report.level === 'warn').length;

    let text: string;
    if (errors > 0) {
      text = `$(error) ${errors} de ${refs.length} con error`;
    } else if (warnings > 0) {
      text = `$(warning) ${warnings} de ${refs.length} con avisos`;
    } else if (withData === refs.length) {
      text = `$(pass) ${refs.length} proyecto(s) correcto(s)`;
    } else {
      text = `$(remote) ${withData}/${refs.length} consultados`;
    }

    const tooltipLines = [
      `Remote Project Status · ${hosts.length} host(s)`,
      ...reports.map(
        (entry) =>
          `${entry.ref.host.label} / ${entry.ref.project.label}: ${
            entry.snapshot ? describeHealth(entry.report) : 'sin datos'
          } (${entry.snapshot ? formatRelative(entry.snapshot.fetchedAt) : 'pendiente'})`,
      ),
      '',
      'Clic para abrir la vista.',
    ];

    statusBar.text = text;
    statusBar.tooltip = tooltipLines.join('\n');
    statusBar.show();
  }

  function dashboardHosts(): HostConfig[] {
    return dashboardHostId ? hosts.filter((host) => host.id === dashboardHostId) : hosts;
  }

  function updateDashboard(): void {
    if (dashboardPanel) {
      dashboardPanel.webview.html = renderDashboard(dashboardHosts(), store);
    }
  }

  async function probeProject(ref: ProjectRef, token: vscode.CancellationToken): Promise<ProjectSnapshot | undefined> {
    const startedAt = Date.now();
    const script = buildProbeScript(ref.project, { logLines: settings.maxLogLines });
    const controller = new AbortController();
    const cancellation = token.onCancellationRequested(() => controller.abort());

    output.appendLine(
      `[${new Date(startedAt).toISOString()}] ${ref.key}: sondeo de ${sshTarget(ref.host)}:${ref.project.path}`,
    );

    try {
      const result = await runRemoteScript(
        { host: ref.host.host, port: ref.host.port },
        script,
        sshOptions(settings),
        controller.signal,
      );

      if (token.isCancellationRequested || result.cancelled) {
        output.appendLine(`[${ref.key}] sondeo cancelado`);
        return undefined;
      }

      const data = parseProbeOutput(result.stdout);
      let error: string | undefined;

      if (result.timedOut) {
        error = `Tiempo de espera agotado tras ${settings.commandTimeoutSeconds} s.`;
      } else if (!result.stdout.includes('@@END')) {
        const detail = sanitize(result.stderr) || `ssh terminó con código ${result.exitCode ?? 'desconocido'}.`;
        error = `No se pudo completar el sondeo: ${detail}`;
      }

      if (result.truncated) {
        data.warnings.push('La salida remota se truncó por tamaño.');
      }
      if (!error && result.exitCode !== null && result.exitCode !== 0) {
        data.warnings.push(`ssh terminó con código ${result.exitCode}.`);
      }
      if (result.stderr.trim().length > 0) {
        output.appendLine(`[${ref.key}] stderr: ${sanitize(result.stderr)}`);
      }

      const snapshot: ProjectSnapshot = {
        ...data,
        projectId: ref.key,
        fetchedAt: startedAt,
        durationMs: result.durationMs,
      };
      if (error) {
        snapshot.error = error;
      }

      output.appendLine(
        `[${ref.key}] ${error ? `ERROR: ${error}` : `ok en ${result.durationMs} ms`}`,
      );
      return snapshot;
    } catch (error) {
      if (token.isCancellationRequested) {
        return undefined;
      }
      const message = error instanceof Error ? sanitize(error.message) : 'Error desconocido al ejecutar SSH.';
      output.appendLine(`[${ref.key}] excepción: ${message}`);
      return emptySnapshot(ref, startedAt, message);
    } finally {
      cancellation.dispose();
    }
  }

  function runProbes(subset: ProjectRef[], externalToken?: vscode.CancellationToken): Promise<void> {
    if (currentRefresh) {
      return currentRefresh.promise;
    }
    if (subset.length === 0) {
      tree.refresh();
      updateStatusBar();
      return Promise.resolve();
    }

    const cancellation = new vscode.CancellationTokenSource();
    const externalSubscription = externalToken?.onCancellationRequested(() => cancellation.cancel());

    const promise = (async () => {
      try {
        await mapLimit(subset, 3, async (ref) => {
          if (cancellation.token.isCancellationRequested) {
            return;
          }
          refreshing.add(ref.key);
          tree.refresh();
          updateStatusBar();

          const snapshot = await probeProject(ref, cancellation.token);
          refreshing.delete(ref.key);

          if (snapshot) {
            store.set(snapshot);
            const previous = lastError.get(ref.key);
            if (snapshot.error) {
              lastError.set(ref.key, snapshot.error);
              if (settings.notifyOnFailure && previous !== snapshot.error) {
                void vscode.window
                  .showWarningMessage(
                    `${ref.host.label} / ${ref.project.label}: ${snapshot.error}`,
                    'Ver diagnóstico',
                  )
                  .then((action) => {
                    if (action === 'Ver diagnóstico') {
                      output.show();
                    }
                  });
              }
            } else {
              lastError.delete(ref.key);
            }
          }
          tree.refresh();
          updateStatusBar();
        });
      } finally {
        externalSubscription?.dispose();
        cancellation.dispose();
        refreshing.clear();
        currentRefresh = undefined;
        tree.refresh();
        updateStatusBar();
      }
    })();

    currentRefresh = { cancellation, promise };
    return promise;
  }

  function refreshAll(externalToken?: vscode.CancellationToken): Promise<void> {
    return runProbes(refs, externalToken);
  }

  async function manualRefresh(): Promise<void> {
    const hadErrors = refs.some((ref) => store.get(ref.key)?.error);
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Consultando proyectos remotos por SSH…',
        cancellable: true,
      },
      async (_progress, token) => {
        await refreshAll(token);
      },
    );
    const failed = refs.filter((ref) => store.get(ref.key)?.error).length;
    if (failed > 0) {
      const action = await vscode.window.showWarningMessage(
        `${failed} de ${refs.length} proyecto(s) no respondieron.`,
        'Ver diagnóstico',
      );
      if (action === 'Ver diagnóstico') {
        output.show();
      }
    } else if (!hadErrors && refs.length > 0) {
      const warned = refs.filter((ref) => evaluateSnapshot(store.get(ref.key)).level === 'warn').length;
      if (warned > 0) {
        void vscode.window.showInformationMessage(
          `Sondeo completado: ${warned} proyecto(s) con avisos.`,
        );
      }
    }
  }

  function startAutoRefresh(): void {
    stopAutoRefresh();
    if (settings.refreshIntervalSeconds <= 0 || refs.length === 0) {
      return;
    }
    const intervalMs = Math.max(15, settings.refreshIntervalSeconds) * 1000;
    autoRefreshTimer = setInterval(() => {
      void refreshAll();
    }, intervalMs);
  }

  function stopAutoRefresh(): void {
    if (autoRefreshTimer) {
      clearInterval(autoRefreshTimer);
      autoRefreshTimer = undefined;
    }
  }

  function reloadConfiguration(): void {
    settings = readSettings();
    parsed = parseHosts(vscode.workspace.getConfiguration(CONFIG_SECTION).get('hosts'));
    hosts = parsed.hosts;
    configErrors = parsed.errors;
    refs = flattenProjects(hosts);
    store.prune(new Set(refs.map((ref) => ref.key)));
    for (const key of [...lastError.keys()]) {
      if (!refs.some((ref) => ref.key === key)) {
        lastError.delete(key);
      }
    }
    if (dashboardHostId && !findHost(dashboardHostId)) {
      dashboardHostId = undefined;
    }
    tree.refresh();
    updateStatusBar();
    updateDashboard();
    if (view.visible) {
      startAutoRefresh();
      void refreshAll();
    }
  }

  function sshTerminalArgs(host: HostConfig, remoteCommand: string): string[] {
    const args = ['-t'];
    if (host.port !== undefined) {
      args.push('-p', String(host.port));
    }
    args.push('--', host.host, remoteCommand);
    return args;
  }

  const openLogs = async (key?: string): Promise<void> => {
    let target = findRef(key);
    if (!target) {
      target = await pickRef();
    }
    if (!target) {
      return;
    }
    const document = await vscode.workspace.openTextDocument(
      vscode.Uri.parse(`${RPS_LOGS_SCHEME}:/${target.key}`),
    );
    await vscode.window.showTextDocument(document, { preview: true });
  };

  async function addProjectToExplorer(argument?: unknown): Promise<void> {
    const ref = findRef(resolveProjectKey(argument)) ?? (await pickRef());
    if (!ref) {
      return;
    }
    const uri = folderUriFor(ref);
    const existing = vscode.workspace.workspaceFolders?.find(
      (folder) => folder.uri.scheme === REMOTE_FS_SCHEME && folder.uri.authority === uri.authority,
    );
    if (!existing) {
      const added = vscode.workspace.updateWorkspaceFolders(
        vscode.workspace.workspaceFolders?.length ?? 0,
        0,
        { uri, name: `${ref.host.label} · ${ref.project.label}` },
      );
      if (!added) {
        void vscode.window.showErrorMessage('No se pudo añadir la carpeta remota al espacio de trabajo.');
        return;
      }
    }
    await vscode.commands.executeCommand('workbench.view.explorer');
    try {
      await vscode.commands.executeCommand('revealInExplorer', uri);
    } catch {
      // Mostrar la vista es suficiente; revelar la raíz es best-effort.
    }
  }

  async function removeProjectFromExplorer(argument?: unknown): Promise<void> {
    const ref = findRef(resolveProjectKey(argument)) ?? (await pickRef());
    if (!ref) {
      return;
    }
    const uri = folderUriFor(ref);
    const folders = vscode.workspace.workspaceFolders ?? [];
    const index = folders.findIndex(
      (folder) => folder.uri.scheme === REMOTE_FS_SCHEME && folder.uri.authority === uri.authority,
    );
    if (index < 0) {
      void vscode.window.showInformationMessage('El proyecto no está abierto en el Explorador.');
      return;
    }
    if (vscode.workspace.updateWorkspaceFolders(index, 1)) {
      void vscode.window.showInformationMessage(`Se quitó «${ref.project.label}» del Explorador.`);
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('remoteProjectStatus.refresh', async () => {
      await manualRefresh();
    }),

    vscode.commands.registerCommand('remoteProjectStatus.refreshHost', async (argument?: unknown) => {
      const host = findHost(resolveHostId(argument)) ?? (await pickHost());
      if (!host) {
        return;
      }
      await runProbes(refs.filter((ref) => ref.host.id === host.id));
    }),

    vscode.commands.registerCommand('remoteProjectStatus.refreshProject', async (argument?: unknown) => {
      const ref =
        findRef(resolveProjectKey(argument)) ?? (await pickRef());
      if (!ref) {
        return;
      }
      refreshing.add(ref.key);
      tree.refresh();
      updateStatusBar();
      try {
        const cancellation = new vscode.CancellationTokenSource();
        try {
          const snapshot = await probeProject(ref, cancellation.token);
          if (snapshot) {
            store.set(snapshot);
          }
        } finally {
          cancellation.dispose();
        }
      } finally {
        refreshing.delete(ref.key);
        tree.refresh();
        updateStatusBar();
      }
    }),

    vscode.commands.registerCommand('remoteProjectStatus.openTerminal', async (argument?: unknown) => {
      const ref = findRef(resolveProjectKey(argument)) ?? (await pickRef());
      if (!ref) {
        return;
      }
      const remoteCommand = `cd ${shQuote(ref.project.path)} && exec "\${SHELL:-sh}" -l`;
      const terminal = vscode.window.createTerminal({
        name: `SSH · ${ref.host.label} · ${ref.project.label}`,
        shellPath: settings.sshExecutable,
        shellArgs: sshTerminalArgs(ref.host, remoteCommand),
        iconPath: new vscode.ThemeIcon('remote'),
      });
      terminal.show();
    }),

    vscode.commands.registerCommand('remoteProjectStatus.openHostTerminal', async (argument?: unknown) => {
      const host = findHost(resolveHostId(argument)) ?? (await pickHost());
      if (!host) {
        return;
      }
      const terminal = vscode.window.createTerminal({
        name: `SSH · ${host.label}`,
        shellPath: settings.sshExecutable,
        shellArgs: sshTerminalArgs(host, `exec "\${SHELL:-sh}" -l`),
        iconPath: new vscode.ThemeIcon('remote'),
      });
      terminal.show();
    }),

    vscode.commands.registerCommand('remoteProjectStatus.openDashboard', async (argument?: unknown) => {
      const host = findHost(resolveHostId(argument));
      if (!dashboardPanel) {
        dashboardPanel = vscode.window.createWebviewPanel(
          'remoteProjectStatus.dashboard',
          host ? `Host · ${host.label}` : 'Proyectos remotos',
          vscode.ViewColumn.Active,
          { enableScripts: false, localResourceRoots: [], retainContextWhenHidden: true },
        );
        dashboardPanel.onDidDispose(() => {
          dashboardPanel = undefined;
          dashboardHostId = undefined;
        });
      } else {
        dashboardPanel.reveal();
      }
      dashboardHostId = host?.id;
      dashboardPanel.title = host ? `Host · ${host.label}` : 'Proyectos remotos';
      dashboardPanel.webview.html = renderDashboard(dashboardHosts(), store);
    }),

    vscode.commands.registerCommand('remoteProjectStatus.showLogs', async (argument?: unknown) => {
      await openLogs(resolveProjectKey(argument));
    }),

    vscode.commands.registerCommand('remoteProjectStatus.openRemoteFolder', async (argument?: unknown) => {
      const ref = findRef(resolveProjectKey(argument)) ?? (await pickRef());
      if (!ref) {
        return;
      }
      if (!vscode.extensions.getExtension('ms-vscode-remote.remote-ssh')) {
        const install = await vscode.window.showErrorMessage(
          'La extensión Remote - SSH no está instalada.',
          'Instalar',
        );
        if (install === 'Instalar') {
          await vscode.commands.executeCommand(
            'workbench.extensions.installExtension',
            'ms-vscode-remote.remote-ssh',
          );
        }
        return;
      }
      const authority = `ssh-remote+${ref.host.host}${ref.host.port !== undefined ? `:${ref.host.port}` : ''}`;
      const uri = vscode.Uri.from({ scheme: 'vscode-remote', authority, path: ref.project.path });
      await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
    }),

    vscode.commands.registerCommand('remoteProjectStatus.openInExplorer', async (argument?: unknown) => {
      await addProjectToExplorer(argument);
    }),

    vscode.commands.registerCommand('remoteProjectStatus.removeFromExplorer', async (argument?: unknown) => {
      await removeProjectFromExplorer(argument);
    }),

    vscode.commands.registerCommand('remoteProjectStatus.refreshRemoteFiles', async (argument?: unknown) => {
      const ref = findRef(resolveProjectKey(argument)) ?? (await pickRef());
      if (!ref) {
        return;
      }
      fsProvider.refresh(authorityFor(ref));
    }),

    vscode.commands.registerCommand('remoteProjectStatus.copySshTarget', async (argument?: unknown) => {
      const host = findHost(resolveHostId(argument)) ?? (await pickHost());
      if (!host) {
        return;
      }
      const command =
        host.port !== undefined ? `ssh -p ${host.port} ${host.host}` : `ssh ${host.host}`;
      await vscode.env.clipboard.writeText(command);
      void vscode.window.showInformationMessage(`Copiado: ${command}`);
    }),

    vscode.commands.registerCommand('remoteProjectStatus.openSettings', async () => {
      await vscode.commands.executeCommand('workbench.action.openSettings', `${CONFIG_SECTION}.hosts`);
    }),

    vscode.commands.registerCommand('remoteProjectStatus.showOutput', () => {
      output.show();
    }),
  );

  view.onDidChangeVisibility(
    (event) => {
      if (event.visible) {
        startAutoRefresh();
        void refreshAll();
      } else {
        stopAutoRefresh();
      }
    },
    undefined,
    context.subscriptions,
  );

  store.onDidChange(() => {
    for (const ref of refs) {
      logs.refresh(ref.key);
    }
    updateDashboard();
  });

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(CONFIG_SECTION)) {
        reloadConfiguration();
      }
    }),
    { dispose: stopAutoRefresh },
  );

  if (view.visible) {
    startAutoRefresh();
    void refreshAll();
  } else {
    updateStatusBar();
  }

  if (configErrors.length > 0) {
    output.appendLine('Errores de configuración:');
    for (const error of configErrors) {
      output.appendLine(`  - ${error}`);
    }
  }
  output.appendLine(
    `Remote Project Status activo con ${hosts.length} host(s) y ${refs.length} proyecto(s).`,
  );
}

export function deactivate(): void {
  // Los recursos registrados en context.subscriptions se liberan automáticamente.
}
