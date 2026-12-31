# Recargar memoria sin cerrar la terminal

Sí, cuando el cliente permite reconstruir su conexión MCP. No hace falta cambiar
el protocolo del servidor ni recargar permisos automáticamente en cada llamada.
**Reconectar el MCP no equivale a reiniciar el harness.**
La acción afecta al cliente o servidor al que se la enviás, no a otras instancias
abiertas de PI, OpenCode o Codex.

## Qué cambio necesita qué acción

| Cambio | Acción |
|---|---|
| Una memoria nueva escrita por MCP | Consultar de nuevo; no necesita reconexión. |
| Alta de workspace o cambio de binding/permisos en `vaults.json` | Reconectar el MCP de memoria. |
| Skill modificada o una skill nueva | Recargar recursos del cliente y volver a invocar la skill. |
| Cambios de comando, entorno o versión fijada del servidor | Recargar primero la configuración del cliente; después verificar una nueva conexión MCP. |

El binding se fija al iniciar **la conexión**, incluso si todavía no estaba dado
de alta. Es una barrera de privacidad: editar el registro no amplía silenciosamente
los permisos de una sesión abierta. `ping`, otro `project`, volver a ejecutar la
skill o abrir otro chat que reutilice la conexión no sustituyen la reconexión.

Esperá a que termine el turno antes de reconectar. No interrumpas un checkpoint:
una escritura puede haberse guardado aunque la interfaz todavía no muestre su
comprobante. Conservá sus IDs y no repitas escrituras exitosas.

## PI con pi-mcp-adapter

En la instalación verificada, el alias del servidor es `memory`:

```text
/mcp-adapter reconnect memory
```

Esto recrea sólo esa conexión con la configuración ya cargada. Sirve después de
vincular el workspace o modificar su binding en el registro. Si cambiaste skills,
extensiones o la definición del comando/entorno del MCP, usá el comando de PI:

```text
/reload
```

No cierra la terminal ni inicia otro chat. Después invocá `/skill:brain` o la
skill de contexto que realmente selecciona tu instalación. Su nueva llamada
`get_context({})` debe informar el workspace, proyecto y vault correctos.

Si usás MCP nativo de PI en lugar de `pi-mcp-adapter`, no copies este comando
sin verificar su catálogo: son integraciones distintas y pueden tener otros
alias o controles de reconexión.

**Evidencia:** PI 1.6.0 con pi-mcp-adapter 7.0.1 conservó proceso, ID de sesión e
historial. La prueba usó el comando nativo de reconexión y, para recargar recursos
en modo RPC, `ctx.reload()`, el mecanismo nativo de reload del host. No automatizó
las pulsaciones del TUI.

## OpenCode V2

Desde una terminal situada en el workspace correcto, mientras OpenCode sigue
abierto, reconectá sólo el servidor de memoria:

```sh
opencode api experimental.mcp.disconnect \
  --param server=memory-server --param "location[directory]=$PWD"
opencode api experimental.mcp.connect \
  --param server=memory-server --param "location[directory]=$PWD"
```

Para recargar skills o configuración:

```sh
opencode reload
```

También existe `opencode api location.reload`. En OpenCode 2.6.6 esta operación
reconstruye **todas las ubicaciones cargadas**, no sólo el directorio actual.
Cancela permisos y formularios pendientes; las sesiones continúan con servicios
nuevos en el siguiente límite de paso. Ejecutala con el cliente en reposo.

Si la interfaz usa un servidor distinto del servicio predeterminado, agregá
`--server URL_DEL_SERVIDOR` a esos comandos. Ejecutarlos contra otro servidor no
actualiza la sesión que tenés abierta. Conservá su autenticación habitual; no
copies credenciales al proyecto.

Después volvé a adjuntar/invocar `brain` en el **mismo chat**. Las instrucciones
viejas ya incorporadas al historial no se reescriben: la nueva invocación debe
cargar la versión nueva de la skill y verificar el binding otra vez.

**Evidencia:** OpenCode 2.6.6 conservó proceso, ID de sesión e historial después
de desconectar/conectar el MCP y recargar skills. La prueba usó su API y su CLI,
con un servidor privado y modelos reales, no interacción visual con el TUI.
El recorrido pasó contra el runtime del checkout y el `memory-server@0.7.1`
instalado, igual que en PI. Una corrida adicional de OpenCode omitió la llamada
nueva al repetir `brain` antes de reconectar y el test falló; otra corrida completa
pasó. Ese resultado no prueba un fallo del servidor ni garantiza obediencia
determinista del modelo. La aserción conserva fase y respuesta para diagnosticar
futuras omisiones; no acepta una respuesta del modelo como prueba de reconexión.

## Codex: no confundir el nombre de una API con una garantía

Codex CLI 0.180.0 expone `config/mcpServer/reload` en app-server. En la prueba
directa, aceptar esa solicitud **no actualizó** el binding del MCP consultado por
`mcpServer/tool/call`: siguió devolviendo `setup_required`. También ocurrió al
abrir otro hilo para el mismo workspace dentro de ese app-server.

Ese ensayo no incluyó un turno de modelo posterior: no establece qué aplica
Codex en su siguiente límite de turno ni prueba el control de reconexión de
Desktop. Por ahora no prometemos hot reload de un chat Codex basándonos sólo en
esa API. Verificá siempre el binding devuelto, no sólo el estado `connected`.
Si tu cliente no ofrece una reconexión efectiva, terminá el trabajo activo y
reiniciá ese cliente; cerrar toda la terminal no es un requisito del servidor.

## DSH: CLI y conector nativo

DSH 0.4.0-rc.2 tiene CLI: `dsh headless --json "tarea"` ejecuta una tarea y
termina; `--session-id` adopta una sesión persistida. Ese modo no es una consola
interactiva y ejecutar dos tareas de CLI no prueba por sí solo hot reload.

Se ensayó el launcher real con un perfil headless aislado y su manager nativo,
registrando el servidor mediante `@deepseek-ai/dsh-mcp-manager/server`, igual
que la definición instalada del perfil Web. La operación nativa verificada es:

```js
await ctx.mcpManager.restart('memory-server')
```

Es una API del harness, no un comando de shell ni una herramienta de memoria.
Recreó sólo el conector manteniendo proceso y Agent/Session. Pasaron catálogo de
13 herramientas, `setup_required` antes del alta, snapshot viejo después del alta,
binding correcto tras reconectar, escritura/lectura con el mismo ID y rechazo de
un segundo vault registrado pero no autorizado. También pasó contra el servidor
0.7.1 instalado, sin cargar los paquetes DSH opcionales de memoria.

El proveedor nativo de skills vuelve a leer el cuerpo en cada carga. La prueba
modificó una copia temporal de `brain` y la volvió a cargar en la misma sesión:
vio el cuerpo nuevo sin reiniciar el harness, incluso con su watcher desactivado.
Esto no prueba la actualización del catálogo al cambiar frontmatter o agregar
skills; las instrucciones ya incorporadas al historial tampoco se reescriben.

El recorrido anterior usa el pipeline real con un driver sin inferencia. El
recorrido headless con modelo comenzó bloqueado por HTTP 401. Con autorización
explícita se verificó que OpenCode y DSH apuntaban al mismo endpoint Responses y
se sincronizó sólo esa credencial mediante el proveedor nativo de DSH, fuera
del test y sin mostrarla ni guardarla en el repositorio.

La siguiente prueba detectó otro problema: el modelo rellenaba opcionales con
strings vacíos y `get_context` devolvía un error interno. La versión 0.7.2
anuncia opcionales anulables, interpreta `null` como omisión y devuelve errores
de argumentos controlados sin aceptar esos strings ni ampliar permisos.
Tras reconstruir el bundle, el recorrido pasó con `ibm-opencode/gpt-6-luna`
y `gpt-6.2-sol`, en ejecuciones separadas:
skills nativas, un único hecho, recibo y lectura con el mismo ID, reconexión y
cuerpo nuevo de `brain` en el mismo proceso y sesión. Es una ejecución observada,
no una garantía de obediencia determinista. Una repetición más estricta con
`gpt-6-luna` guardó y recuperó el hecho, pero omitió la búsqueda previa de
duplicados; el test rechaza esa omisión. La comparación acotada pasó 2/3 veces
con la skill anterior y 3/3 con la aclaración: `get_context` no sustituye una
búsqueda real de duplicados. No se cambió el prompt ni se relajó el test.
Eso no garantiza obediencia determinista. El arreglo se incluye en 0.7.2;
la evidencia del servidor instalado 0.7.1 se limita al recorrido sin modelo.

También se operó la **UI Web real**, con perfil aislado `memory-smoke`,
`gpt-6.2-sol`, dos workspaces temporales y trazas nativas de herramientas.
Pasaron el error de setup, la reconexión, checkpoint con búsqueda previa, lectura
del mismo ID, nueva carga del cuerpo de brain y repetición sin escrituras nuevas.
El chat conservó sesión e historial. La reconexión la hizo el control del fixture
mediante la API nativa; no se probó un botón de reconexión ordinario de la UI.

Al seleccionar B en otra sesión Web, el conector siguió vinculado a A y la skill
**rechazó escribir** por mismatch. Esa protección observada no es aislamiento de
contenido por sesión: el paquete consultado todavía pertenece a A. No hay
multi-workspace automático en ese conector global. Recargar el navegador o
reiniciar el conector con la misma configuración no cambia su CWD de lanzamiento;
hay que configurar una conexión explícita para la nueva carpeta o usar otro
proceso lanzado desde ella. Ver el [procedimiento Web](testing.md#dsh-web-browser-validation)
y su verificador `scripts/verify-dsh-web.mjs`.

## Repetir la prueba

```sh
node scripts/smoke-hot-reload.mjs pi
node scripts/smoke-hot-reload.mjs opencode
node scripts/smoke-codex.mjs --hot-reload
DSH_BIN=/absolute/path/to/dsh node scripts/smoke-dsh.mjs --no-model
```

Las dos primeras usan copias temporales de las skills **instaladas**, invocadas
por las interfaces nativas del host. Prueban `brain`, un checkpoint sintético,
lectura con el mismo ID, binding congelado hasta reconectar, reload de la skill
y conservación de sesión e historial. Un marcador temporal permite comprobar
que el modelo recibió la nueva versión; no se modifican las skills originales.
La prueba Codex caracteriza la limitación observada; no anuncia un reload exitoso.

Los ensayos con modelos consumen uso del proveedor y necesitan autenticación ya
configurada. No escriben memorias reales, no cambian permisos reales, no hacen
commits y eliminan sus fixtures. El ensayo OpenCode elimina su propia sesión
sintética. Sus credenciales locales para el servidor de prueba son efímeras.
Para probar otra versión del runtime, definí `MEMORY_SERVER_BIN` como en
[testing.md](testing.md).
