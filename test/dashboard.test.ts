import { describe, expect, it } from 'vitest';

import type { HostConfig, ProjectConfig } from '../src/config';
import { escapeHtml, renderDashboard } from '../src/dashboard';
import type { ProjectSnapshot } from '../src/parse';
import type { ProjectStore } from '../src/store';

const project: ProjectConfig = {
  id: 'app',
  label: 'App <script>alert(1)</script>',
  path: `/srv/app"'`,
  services: ['app.service'],
  containers: ['db'],
  processes: ['node'],
  logCommand: 'tail -n 10 app.log',
};

const host: HostConfig = {
  id: 'example-host',
  label: 'Host <b>10</b>',
  host: '192.0.2.10',
  projects: [project],
};

const key = 'example-host/app';

const snapshot: ProjectSnapshot = {
  projectId: key,
  fetchedAt: Date.now(),
  durationMs: 80,
  meta: { hostname: 'example-host', pathExists: true, uptimeSeconds: 7200 },
  system: {
    cpus: 4,
    load: [0.1, 0.2, 0.3],
    memoryTotal: 8 * 1024 ** 3,
    memoryUsed: 2 * 1024 ** 3,
    disk: { total: 100 * 1024 ** 3, used: 30 * 1024 ** 3, available: 70 * 1024 ** 3, percent: 30 },
  },
  git: {
    present: true,
    branch: 'main',
    upstream: 'origin/main',
    ahead: 1,
    behind: 0,
    changed: 2,
    untracked: 1,
    conflicted: 0,
    stashes: 0,
    commit: { hash: 'abc1234', author: 'Ana', when: 'ayer', subject: '<b>no html</b>' },
  },
  services: [{ name: 'app.service', active: 'active', enabled: 'enabled' }],
  containers: [{ name: 'db', state: 'running', health: 'healthy', restarts: 0 }],
  processes: [{ name: 'node', count: 2 }],
  logs: ['<script>alert("log")</script>', 'ok'],
  warnings: [],
};

const store = {
  get: (id: string) => (id === key ? snapshot : undefined),
  values: () => [snapshot],
} as unknown as ProjectStore;

describe('escapeHtml', () => {
  it('escapa todos los caracteres peligrosos', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    );
  });
});

describe('renderDashboard', () => {
  it('genera una página con CSP restrictiva y nonce coherente', () => {
    const html = renderDashboard([host], store);

    expect(html).toContain(`default-src 'none'`);
    expect(html).toContain(`style-src 'nonce-`);
    const nonce = /<style nonce="([^"]+)">/.exec(html)?.[1];
    expect(nonce).toBeTruthy();
    expect(html).toContain(`style-src 'nonce-${nonce}'`);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror=');
  });

  it('escapa los datos remotos y de configuración', () => {
    const html = renderDashboard([host], store);

    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<b>no html</b>');
    expect(html).not.toContain('<script>alert("log")</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;b&gt;no html&lt;/b&gt;');
    expect(html).toContain('&lt;b&gt;10&lt;/b&gt;');
  });

  it('muestra host, estado de Git, sistema y diagnóstico', () => {
    const html = renderDashboard([host], store);

    expect(html).toContain('ssh 192.0.2.10');
    expect(html).toContain('main');
    expect(html).toContain('↑ 1');
    expect(html).toContain('2 cambio(s)');
    expect(html).toContain('Uptime');
    expect(html).toContain('Diagnóstico');
    expect(html).toContain('AVISO');
  });

  it('indica cuando no hay proyectos', () => {
    const html = renderDashboard([], store);
    expect(html).toContain('No hay proyectos configurados');
  });

  it('muestra el error de conexión sin renderizar HTML', () => {
    const failed = { ...snapshot, error: '<img src=x onerror=alert(1)>' };
    const failedStore = {
      get: () => failed,
      values: () => [failed],
    } as unknown as ProjectStore;
    const html = renderDashboard([host], failedStore);

    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('ERROR');
  });
});
