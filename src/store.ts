import * as vscode from 'vscode';

import type { ProjectSnapshot } from './parse';

/**
 * Último sondeo de cada proyecto. Es la única fuente de verdad para la vista,
 * la barra de estado, los logs y el panel.
 */
export class ProjectStore implements vscode.Disposable {
  private readonly snapshots = new Map<string, ProjectSnapshot>();
  private readonly emitter = new vscode.EventEmitter<void>();

  readonly onDidChange = this.emitter.event;

  set(snapshot: ProjectSnapshot): void {
    this.snapshots.set(snapshot.projectId, snapshot);
    this.emitter.fire();
  }

  get(projectId: string): ProjectSnapshot | undefined {
    return this.snapshots.get(projectId);
  }

  values(): ProjectSnapshot[] {
    return [...this.snapshots.values()];
  }

  /** Elimina datos de proyectos que ya no están configurados. */
  prune(validIds: ReadonlySet<string>): void {
    let changed = false;
    for (const id of this.snapshots.keys()) {
      if (!validIds.has(id)) {
        this.snapshots.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.emitter.fire();
    }
  }

  dispose(): void {
    this.emitter.dispose();
    this.snapshots.clear();
  }
}
