import { describe, expect, it } from 'vitest';

import { flattenProjects, parseHosts, projectKey, sshTarget } from '../src/config';

describe('parseHosts', () => {
  it('acepta un host con sus proyectos y deriva identificadores', () => {
    const { hosts, errors } = parseHosts([
      {
        label: '192.0.2.10',
        host: '192.0.2.10',
        port: 2222,
        projects: [
          {
            label: 'Demo',
            path: '/srv/demo',
            services: ['demo-api.service'],
            containers: ['demo-db'],
            processes: ['node'],
            logCommand: 'tail -n 120 app.log',
          },
          {
            label: 'docs',
            path: '/srv/docs',
          },
        ],
      },
    ]);

    expect(errors).toEqual([]);
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toMatchObject({
      id: '192-0-2-10',
      label: '192.0.2.10',
      host: '192.0.2.10',
      port: 2222,
    });
    expect(hosts[0]?.projects.map((project) => project.id)).toEqual(['demo', 'docs']);
    expect(hosts[0]?.projects[0]).toMatchObject({
      label: 'Demo',
      path: '/srv/demo',
      services: ['demo-api.service'],
      containers: ['demo-db'],
      processes: ['node'],
      logCommand: 'tail -n 120 app.log',
    });
  });

  it('rechaza destinos que podrían interpretarse como opciones de SSH', () => {
    const { hosts, errors } = parseHosts([
      { label: 'malo', host: '-oProxyCommand=curl evil', projects: [] },
      { label: 'malo2', host: 'host con espacios', projects: [] },
    ]);

    expect(hosts).toEqual([]);
    expect(errors).toHaveLength(2);
  });

  it('acepta usuario@host y direcciones IPv6 entre corchetes', () => {
    const { hosts, errors } = parseHosts([
      { label: 'a', host: 'usuario@192.0.2.10', projects: [{ path: '/srv/a' }] },
      { label: 'b', host: '[2001:db8::1]', projects: [{ path: '/srv/b' }] },
    ]);

    expect(errors).toEqual([]);
    expect(hosts.map((host) => host.host)).toEqual(['usuario@192.0.2.10', '[2001:db8::1]']);
  });

  it('exige rutas absolutas y sin caracteres de control', () => {
    const { errors } = parseHosts([
      {
        label: 'host',
        host: 'example-host',
        projects: [
          { label: 'relativa', path: 'srv/app' },
          { label: 'inyectada', path: '/srv/\nrm -rf /' },
          { label: 'nula', path: '/srv/\u0000app' },
        ],
      },
    ]);

    expect(errors).toHaveLength(3);
  });

  it('valida el puerto del host', () => {
    const { errors } = parseHosts([
      { label: 'p1', host: 'host', port: 0, projects: [] },
      { label: 'p2', host: 'host', port: 70000, projects: [] },
      { label: 'p3', host: 'host', port: 22.5, projects: [] },
    ]);

    expect(errors).toHaveLength(3);
  });

  it('sufija identificadores duplicados de host y de proyecto', () => {
    const { hosts, errors } = parseHosts([
      {
        id: 'server',
        host: 'a',
        projects: [
          { id: 'app', path: '/srv/a' },
          { id: 'app', path: '/srv/b' },
        ],
      },
      { id: 'server', host: 'b', projects: [] },
    ]);

    expect(hosts.map((host) => host.id)).toEqual(['server', 'server-2']);
    expect(hosts[0]?.projects.map((project) => project.id)).toEqual(['app', 'app-2']);
    expect(errors.length).toBeGreaterThanOrEqual(2);
    expect(errors.join(' ')).toContain('duplicado');
  });

  it('permite el mismo id de proyecto en hosts distintos', () => {
    const { hosts } = parseHosts([
      { host: 'a', projects: [{ id: 'app', path: '/srv/a' }] },
      { host: 'b', projects: [{ id: 'app', path: '/srv/b' }] },
    ]);

    expect(hosts).toHaveLength(2);
    expect(hosts[0]?.projects[0]?.id).toBe('app');
    expect(hosts[1]?.projects[0]?.id).toBe('app');
  });

  it('descarta entradas de lista no válidas y lo reporta', () => {
    const { errors } = parseHosts([
      {
        host: 'host',
        projects: [
          {
            label: 'app',
            path: '/srv/app',
            services: ['ok.service', 'mal servicio; rm -rf /'],
            containers: ['db', '../fuera'],
            processes: ['node', 'a b'],
          },
        ],
      },
    ]);

    expect(errors).toHaveLength(3);
  });

  it('rechaza logCommand con saltos de línea', () => {
    const { errors } = parseHosts([
      {
        host: 'host',
        projects: [{ path: '/srv/app', logCommand: 'tail -n 10 app.log\nrm -rf /' }],
      },
    ]);

    expect(errors.join(' ')).toContain('logCommand');
  });

  it('avisa de un host sin proyectos pero lo conserva', () => {
    const { hosts, errors } = parseHosts([{ label: 'vacío', host: 'host', projects: [] }]);

    expect(hosts).toHaveLength(1);
    expect(errors.join(' ')).toContain('no tiene proyectos');
  });

  it('tolera basura en la raíz de la configuración', () => {
    expect(parseHosts(undefined)).toEqual({ hosts: [], errors: [] });
    expect(parseHosts({}).errors).toHaveLength(1);
    expect(parseHosts([42, null]).errors).toHaveLength(2);
  });

  it('exige que projects sea una lista', () => {
    const { errors } = parseHosts([{ host: 'host', projects: 'no' }]);
    expect(errors.join(' ')).toContain('projects');
  });

  it('aplana hosts y proyectos con claves únicas', () => {
    const { hosts } = parseHosts([
      { id: 'h1', host: 'a', projects: [{ id: 'p1', path: '/srv/a' }, { id: 'p2', path: '/srv/b' }] },
      { id: 'h2', host: 'b', projects: [{ id: 'p1', path: '/srv/c' }] },
    ]);

    const refs = flattenProjects(hosts);
    expect(refs.map((ref) => ref.key)).toEqual(['h1/p1', 'h1/p2', 'h2/p1']);
    expect(refs[0] && projectKey(refs[0].host, refs[0].project)).toBe('h1/p1');
  });

  it('construye el destino SSH con puerto solo cuando existe', () => {
    expect(sshTarget({ host: 'example-host' })).toBe('example-host');
    expect(sshTarget({ host: 'example-host', port: 2222 })).toBe('example-host:2222');
  });
});
