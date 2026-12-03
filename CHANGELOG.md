# Changelog

## 0.3.0

- **Explorador remoto de solo lectura**: cada proyecto se puede abrir como carpeta virtual `rps-remote://` dentro del Explorador de VS Code.
- Los ficheros se abren en pestañas del editor con el comportamiento normal (búsqueda, selección, resaltado), sin Remote-SSH.
- Sistema de ficheros con rutas confinadas al proyecto, escritura deshabilitada y límite de 20 MB por fichero.
- Listado por SSH con metadatos en caché (15 s) y límite de 4 operaciones concurrentes.
- Comandos «Abrir proyecto en el Explorador», «Quitar proyecto del Explorador» y «Refrescar ficheros remotos».
- Registro del proveedor al arrancar mediante `onFileSystem:rps-remote`, también al restaurar espacios de trabajo guardados.

## 0.2.0

- **Cambio de modelo**: la configuración pasa de una lista plana `projects` a `hosts`, con los proyectos anidados dentro de cada host.
- La vista de árbol agrupa los proyectos por host, con estado agregado y acciones propias del host.
- Nuevos comandos «Actualizar host» y «Abrir terminal SSH en el host».
- El panel de estado se puede abrir filtrado por host.
- `logCommand` se ejecuta con la ruta del proyecto como directorio de trabajo.
- Se mantienen las claves únicas `host/proyecto` para snapshots y logs.

## 0.1.0

- Primera versión.
- Vista de árbol por proyecto con Git, systemd, contenedores, procesos, sistema y diagnóstico.
- Sondeo por SSH en una sola conexión con script POSIX de solo lectura.
- Panel HTML sin scripts con CSP restrictiva.
- Barra de estado agregada y documento virtual de logs.
- Comandos para abrir terminal SSH, carpeta remota, copiar destino y configurar proyectos.
- Actualización automática solo con la vista visible, cancelable y con timeouts.
- Validación estricta de configuración y tests de inyección de shell.
