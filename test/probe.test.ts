import { describe, expect, it } from 'vitest';

import type { ProjectConfig } from '../src/config';
import { buildProbeScript, shQuote } from '../src/probe';

const project: ProjectConfig = {
  id: 'app',
  label: 'App',
  path: '/srv/app con espacios',
  services: ['app.service'],
  containers: ['app-db'],
  processes: ['node'],
};

describe('shQuote', () => {
  it('cita valores simples', () => {
    expect(shQuote('/srv/app')).toBe(`'/srv/app'`);
  });

  it('escapa comillas simples', () => {
    expect(shQuote("a'b")).toBe(`'a'\\''b'`);
  });

  it('neutraliza sustitución de comandos y variables', () => {
    expect(shQuote('$(rm -rf /) `id` $HOME')).toBe(`'$(rm -rf /) \`id\` $HOME'`);
  });
});

describe('buildProbeScript', () => {
  it('incluye la ruta y los elementos citados, uno por línea', () => {
    const script = buildProbeScript(project, { logLines: 50 });

    expect(script).toContain(`RPS_PATH='/srv/app con espacios'`);
    expect(script).toContain(`RPS_SERVICES='app.service'`);
    expect(script).toContain(`RPS_CONTAINERS='app-db'`);
    expect(script).toContain(`RPS_PROCESSES='node'`);
    expect(script).toContain('RPS_LOG_LINES=50');
  });

  it('nunca interpola la ruta sin citar', () => {
    const script = buildProbeScript(
      { ...project, path: `/srv/$(touch /tmp/pwned)'` },
      { logLines: 10 },
    );

    expect(script).toContain(`RPS_PATH='/srv/$(touch /tmp/pwned)'\\'''`);
    expect(script).not.toMatch(/git -C \/srv\//);
  });

  it('acota el número de líneas de log', () => {
    expect(buildProbeScript(project, { logLines: 99999 })).toContain('RPS_LOG_LINES=1000');
    expect(buildProbeScript(project, { logLines: -3 })).toContain('RPS_LOG_LINES=0');
  });

  it('incluye el comando de logs citado y termina con el marcador', () => {
    const script = buildProbeScript(
      { ...project, logCommand: `journalctl -u app -n 10 --no-pager` },
      { logLines: 10 },
    );

    expect(script).toContain(`RPS_LOG_CMD='journalctl -u app -n 10 --no-pager'`);
    expect(script.trimEnd().endsWith(`printf '@@END\\n'`)).toBe(true);
    expect(script).not.toContain('sudo');
  });

  it('ejecuta los logs con la ruta del proyecto como directorio de trabajo', () => {
    const script = buildProbeScript(project, { logLines: 10 });

    expect(script).toContain('cd "$RPS_PATH" 2>/dev/null || exit 0');
    expect(script).toContain('timeout 15 sh -c "$RPS_LOG_CMD" 2>&1');
  });

  it('declara todas las secciones esperadas', () => {
    const script = buildProbeScript(project, { logLines: 10 });
    for (const section of ['meta', 'system', 'git', 'services', 'containers', 'processes', 'logs']) {
      expect(script).toContain(`rps_section ${section}`);
    }
  });
});
