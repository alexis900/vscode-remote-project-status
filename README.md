# Remote Project Status

[![CI](https://github.com/alexis900/vscode-remote-project-status/actions/workflows/ci.yml/badge.svg)](https://github.com/alexis900/vscode-remote-project-status/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/alexis900/vscode-remote-project-status/blob/main/LICENSE)

Extensión de VS Code para **ver el estado de hosts remotos y de los proyectos que contienen**, y para **abrir sus ficheros en el editor como si fueran locales**. La jerarquía es **host → proyectos**: un host define la conexión SSH y dentro se añaden los proyectos. Consulta por SSH en una sola conexión por proyecto y muestra el resultado en la barra lateral, la barra de estado y un panel HTML.

Es de **solo lectura**: no despliega, no reinicia servicios y no modifica nada en el equipo remoto.

## Qué muestra

| Nivel | Datos |
| --- | --- |
| **Host** | Estado agregado de sus proyectos, destino SSH y acciones de host (terminal, panel, copiar destino). |
| **Git** | Rama, upstream, commits por delante/detrás, cambios sin confirmar, conflictos, stash y último commit. |
| **Servicios** | Estado (`is-active`) y arranque automático (`is-enabled`) de unidades systemd. |
| **Contenedores** | Estado, healthcheck, fecha de arranque y número de reinicios de Docker o Podman. |
| **Procesos** | Número de instancias de los procesos configurados (`pgrep -x`). |
| **Sistema** | Uptime, carga media, CPUs, memoria y uso de disco del proyecto y de la raíz. |
| **Registros** | Últimas líneas del comando de logs que configures (se ejecuta con la ruta del proyecto como directorio de trabajo), en una pestaña de solo lectura. |
| **Diagnóstico** | Lista priorizada de problemas: errores, avisos e información. |

La vista agrupa los proyectos dentro de cada host, con iconos de color según la gravedad. La barra de estado resume todos los proyectos y el panel (`Abrir panel de estado`) pinta una tarjeta por proyecto, con el host y la conexión en la cabecera.

Además, cada proyecto se puede **añadir al Explorador como carpeta virtual de solo lectura**: navegas su árbol de ficheros y los abres en pestañas del editor como si estuvieran en local, sin Remote-SSH.

## Requisitos

- VS Code 1.85 o superior.
- Cliente OpenSSH (`ssh`) en el equipo local.
- Acceso SSH **sin contraseña interactiva**: clave en el agente o fichero de identidad. La extensión usa `BatchMode=yes` y falla en lugar de pedir credenciales.
- En el equipo remoto: `sh` POSIX y, opcionalmente, `git`, `systemd`, `docker`/`podman`, `pgrep` y `timeout`. Lo que no exista se marca como no disponible, no rompe el sondeo.

## Instalación

```bash
cd ~/Proyectos/vscode-remote-project-status
npm install
npm run package
code --install-extension remote-project-status-0.2.0.vsix
```

Para desarrollo:

```bash
npm run watch     # recompila al guardar
npm run check     # tipos + tests
```

Abre el proyecto en VS Code y pulsa **F5** para lanzar el Extension Host.

## Configuración

Abre los ajustes y edita `remoteProjectStatus.hosts`. Cada host declara la conexión y una lista de proyectos:

```jsonc
{
  "remoteProjectStatus.hosts": [
    {
      "id": "mi-host",
      "label": "Servidor de casa",
      "host": "mi-host",
      "projects": [
        {
          "id": "demo",
          "label": "Demo",
          "path": "/srv/demo",
          "services": ["demo-api.service"],
          "containers": ["demo-api", "demo-db"],
          "processes": ["demo-server"],
          "logCommand": "journalctl -u demo-api -n 80 --no-pager"
        },
        {
          "label": "Web",
          "path": "/srv/web",
          "containers": ["web-preview"],
          "logCommand": "docker logs --tail 80 web-preview 2>&1"
        }
      ]
    },
    {
      "id": "vps",
      "label": "VPS",
      "host": "usuario@servidor.example.com",
      "port": 2222,
      "projects": [
        {
          "label": "API",
          "path": "/opt/api",
          "services": ["api.service"],
          "containers": ["api-db"],
          "logCommand": "journalctl -u api -n 80 --no-pager"
        }
      ]
    }
  ],
  "remoteProjectStatus.refreshIntervalSeconds": 60
}
```

- `host` es la conexión: alias de `~/.ssh/config`, hostname, IP, IPv6 entre corchetes o `usuario@host`. **No** acepta opciones de SSH, espacios ni valores que empiecen por `-`.
- `projects` es la lista de rutas a monitorizar dentro de ese host. Todos comparten la conexión, puerto y clave del host.
- Los `id` se derivan de `label`/ruta si se omiten y se sufijan si se repiten (dentro de cada host para proyectos, globalmente para hosts).

### Migración desde 0.1.x

La versión 0.1 usaba una lista plana `remoteProjectStatus.projects` con `host` repetido en cada proyecto. En 0.2 cada host se declara una vez y los proyectos van anidados:

```jsonc
// antes
{ "host": "mi-host", "path": "/srv/a", "services": [] }

// ahora
{
  "host": "mi-host",
  "projects": [{ "path": "/srv/a", "services": [] }]
}
```

### Ajustes

| Ajuste | Por defecto | Descripción |
| --- | --- | --- |
| `remoteProjectStatus.hosts` | `[]` | Lista de hosts con sus proyectos. |
| `remoteProjectStatus.refreshIntervalSeconds` | `60` | Actualización automática mientras la vista está visible. `0` la desactiva. |
| `remoteProjectStatus.connectTimeoutSeconds` | `8` | Timeout de conexión SSH. |
| `remoteProjectStatus.commandTimeoutSeconds` | `30` | Timeout total del sondeo. |
| `remoteProjectStatus.sshExecutable` | `ssh` | Ejecutable SSH alternativo (por ejemplo, una ruta absoluta). |
| `remoteProjectStatus.maxLogLines` | `120` | Líneas máximas de log que se guardan y muestran. |
| `remoteProjectStatus.notifyOnFailure` | `false` | Notificación al cambiar el error de un proyecto. |

Solo se consulta cuando la vista está visible; al ocultarla se detiene el temporizador. El botón de actualizar de la vista fuerza un sondeo inmediato.

## Explorador y editor

Con **Abrir proyecto en el Explorador** (menú contextual del proyecto o paleta de comandos) se añade al espacio de trabajo una carpeta virtual con el esquema `rps-remote://host.proyecto/`. A partir de ahí:

- El árbol de ficheros aparece en el **Explorador** como cualquier otra carpeta.
- Al hacer clic en un fichero se abre en una **pestaña del editor**, con búsqueda, selección y todo el comportamiento normal de VS Code.
- El contenido se obtiene por SSH (`base64` para ser binario-seguro) y los ficheros de más de **20 MB** se rechazan.
- Es **solo lectura**: guardar, renombrar, crear o borrar devuelve un error de permisos. No hay edición remota.
- **Quitar proyecto del Explorador** elimina la carpeta virtual del espacio de trabajo.
- La carpeta virtual se conserva solo si guardas el espacio de trabajo (`.code-workspace`); en una ventana suelta hay que volver a añadirla tras reiniciar.

Rendimiento y límites:

- Cada operación (`stat`, listar, leer) abre una conexión SSH. El listado de un directorio rellena la caché de metadatos durante 15 s y se limitan las operaciones concurrentes a 4.
- No hay búsqueda de texto global, depuración ni terminal dentro de la carpeta virtual; para eso sigue estando **Abrir carpeta remota en VS Code** (Remote - SSH), que además permite editar.
- Los enlaces simbólicos se muestran según su destino (fichero o directorio).

## Comandos

- **Actualizar todos los hosts**.
- **Actualizar host** y **Actualizar proyecto**.
- **Abrir terminal SSH en el host**: sesión interactiva en el home.
- **Abrir terminal SSH en el proyecto**: terminal con `cd` a la ruta remota.
- **Abrir panel de estado**: panel HTML con todas las tarjetas (o solo las del host si se invoca desde su menú).
- **Abrir proyecto en el Explorador** / **Quitar proyecto del Explorador**: carpeta virtual de solo lectura con sus ficheros.
- **Refrescar ficheros remotos**: invalida la caché del explorador virtual de un proyecto.
- **Abrir carpeta remota en VS Code**: usa Remote - SSH (si está instalado).
- **Ver registros recientes**, **Copiar destino SSH**, **Configurar hosts remotos**, **Mostrar salida de diagnóstico**.

Cada host tiene acciones en línea para actualizar y abrir su terminal, y menú contextual con panel y copia del destino. Cada proyecto tiene acciones en línea para actualizar y abrir su terminal, más panel, logs y carpeta remota.

## Seguridad

- **Nunca se piden ni almacenan credenciales.** Se delega en el cliente SSH del sistema, `~/.ssh/config`, el agente y `known_hosts`. No se desactiva la comprobación de claves de host.
- **BatchMode**: sin prompts interactivos; un fallo de autenticación se reporta como error.
- **Sin inyección de shell local**: el destino se valida con una lista de permitidos y se pasa tras `--`; los argumentos van como `argv`, no como cadena de shell.
- **Sin inyección remota**: el script viaja por `stdin` (`sh -s`) y la ruta, unidades, contenedores y procesos se citan con comilla simple. Hay tests que verifican que una ruta como `$(touch …)` no se ejecuta.
- **Salida acotada**: límite de tamaño y tiempo; el proceso SSH se mata al superarlo.
- **Panel sin scripts**: `enableScripts: false` y CSP `default-src 'none'`; todos los datos remotos se escapan antes de renderizarse.
- **Ficheros confinados al proyecto**: las rutas del URI se normalizan y cualquier `..` se rechaza; las escrituras están deshabilitadas y el registro del sistema de ficheros se declara `isReadonly`.
- **Logs en documento virtual**: no se escriben ficheros temporales ni se envían datos a terceros.
- `logCommand` es código que se ejecuta en el remoto: se trata como **configuración de confianza**. No lo copies de fuentes no confiables.

La extensión no requiere `sudo`: si un servicio o contenedor necesita privilegios para consultarse, se mostrará como desconocido o error de acceso.

## Limitaciones

- El equipo remoto debe tener un `sh` POSIX (Linux, BSD, macOS). Windows remoto no está soportado.
- La autenticación debe ser no interactiva; si usas passphrase, cárgala en el agente SSH.
- Cada proyecto abre su propia conexión SSH; varios proyectos del mismo host no comparten aún el sondeo de sistema.
- El panel es estático: se actualiza cuando termina un sondeo, no tiene botones propios.
- El explorador remoto es de solo lectura y sin búsqueda global ni depuración; para editar usa Remote - SSH.
- Los procesos se comprueban por nombre exacto (`pgrep -x`), no por línea de comandos.
- `docker inspect`/`podman inspect` se ejecutan como el usuario SSH; si no tiene permiso sobre el socket, el contenedor aparecerá como no encontrado.

## Desarrollo

Requiere **Node 26 o superior**, la última LTS activa (26.14.0 «Lithium» a fecha de diciembre de 2026). El CI prueba esa LTS. El runtime de la extensión sigue compilándose para Node 18, que es lo que usan las versiones antiguas de VS Code.

```bash
npm install
npm run typecheck
npm test
npm run build
npm run package
```

Prueba de humo opcional contra un equipo real (no se ejecuta en CI):

```bash
RPS_SSH_HOST=mi-host \
RPS_SSH_PATH=/srv/demo \
RPS_SSH_LOG='tail -n 5 logs/app.log' \
npx vitest run test/ssh.test.ts
```

Estructura:

```
src/config.ts      validación de hosts/proyectos y claves únicas
src/ssh.ts         ejecución de `ssh` con límites y cancelación
src/probe.ts       generación del script remoto POSIX
src/parse.ts       análisis de la salida y modelo de datos
src/status.ts      reglas de salud y diagnóstico
src/tree.ts        vista de árbol host → proyecto
src/filesystem.ts  proveedor de sistema de ficheros virtual de solo lectura
src/remote-fs.ts   rutas seguras y scripts de listado/stat/lectura
src/dashboard.ts   panel HTML estático con CSP
src/logs.ts        documento virtual de logs
src/extension.ts   activación, comandos y orquestación
```

## Licencia

MIT. Consulta el fichero `LICENSE` incluido en el paquete.
