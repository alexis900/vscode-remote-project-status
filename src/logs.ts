import * as vscode from 'vscode';

import { sshTarget, type ProjectRef } from './config';
import { formatRelative } from './format';
import type { ProjectStore } from './store';

export const RPS_LOGS_SCHEME = 'rps-logs';

/**
 * Documento virtual de solo lectura con los últimos logs del proyecto.
 * Se abre como pestaña normal, así el usuario puede buscar y copiar.
 */
export class LogsDocumentProvider implements vscode.TextDocumentContentProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();

  readonly onDidChange = this.emitter.event;

  constructor(
    private readonly store: ProjectStore,
    private readonly findRef: (key: string) => ProjectRef | undefined,
  ) {}

  provideTextDocumentContent(uri: vscode.Uri): string {
    const key = uri.path.replace(/^\//, '');
    const ref = this.findRef(key);
    const snapshot = this.store.get(key);

    if (!ref) {
      return 'El proyecto ya no está configurado.';
    }

    const header = [
      `Proyecto: ${ref.project.label}`,
      `Host:     ${ref.host.label} (${sshTarget(ref.host)})`,
      `Ruta:     ${ref.project.path}`,
      snapshot
        ? `Sondeo:   ${new Date(snapshot.fetchedAt).toLocaleString()} (${formatRelative(snapshot.fetchedAt)})`
        : 'Sondeo:   todavía no se ha ejecutado',
      '',
      '─'.repeat(72),
      '',
    ];

    if (!snapshot) {
      return `${header.join('\n')}Sin datos todavía. Ejecuta «Actualizar proyecto».\n`;
    }
    if (snapshot.error) {
      return `${header.join('\n')}Error de sondeo: ${snapshot.error}\n`;
    }
    if (!ref.project.logCommand) {
      return `${header.join('\n')}No hay «logCommand» configurado para este proyecto.\n`;
    }
    if (snapshot.logs.length === 0) {
      return `${header.join('\n')}(El comando no devolvió líneas.)\n`;
    }

    return `${header.join('\n')}${snapshot.logs.join('\n')}\n`;
  }

  refresh(key: string): void {
    this.emitter.fire(vscode.Uri.parse(`${RPS_LOGS_SCHEME}:/${key}`));
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
