# Seguridad

## Reportar una vulnerabilidad

No abras un issue público para problemas de seguridad. Usa el
[reporte privado de vulnerabilidades](https://github.com/alexis900/vscode-remote-project-status/security/advisories/new)
de GitHub.

Incluye, si es posible:

- Versión de la extensión y de VS Code.
- Impacto y requisitos para explotarlo.
- Pasos de reproducción y una prueba de concepto mínima.
- Mitigación sugerida.

Recibirás una respuesta inicial en unos días. No se publicará ningún detalle
hasta que exista una corrección o se acuerde la divulgación.

## Alcance

Esta extensión ejecuta comandos de solo lectura en equipos remotos a través del
cliente SSH del sistema. Los límites de confianza son:

- **Configuración de VS Code**: `host`, `path`, listas de servicios,
  contenedores y procesos se validan con listas de permitidos.
- **`logCommand`**: es código que se ejecuta en el equipo remoto con el usuario
  SSH. Se considera configuración de confianza y no debe copiarse de fuentes no
  confiables.
- **Salida remota**: se trata como datos no confiables; el panel HTML se escapa y
  usa `enableScripts: false` con CSP.
- **Sistema de ficheros virtual**: es de solo lectura, confina las rutas al
  proyecto y rechaza `..` y bytes nulos.
- **Credenciales**: no se almacenan; se delega en `~/.ssh/config`, el agente y
  `known_hosts`. No se desactiva la comprobación de host keys.
