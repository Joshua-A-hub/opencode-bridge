# ocx — orquestación supervisada de opencode

> Ejecuta opencode como subagente desde cualquier agente de IA (Claude Code, Cursor, DSH, o el que venga).

**Estado:** Fases 0 a 4 implementadas y probadas (`serve`, `stop`, `status`, `models`, `doctor`,
`delegate`, `watch`, `pending`, `approve`, `deny`, `abort`, `diff`, `report`). MCP en curso.
**Base técnica:** verificada contra opencode 1.19.3 en esta máquina, no contra documentación.

---

## 1. El problema

opencode es un agente de código con su propio bucle, sus herramientas y sus permisos. Un agente
orquestador (o una persona) que quiera delegarle trabajo hoy tiene tres opciones malas:

1. Lanzarlo en una terminal y copiar/pegar resultados a mano.
2. `opencode run "..."` y esperar bloqueado, sin poder frenar ni supervisar nada.
3. Escribir integraciones ad-hoc contra su API, cada uno la suya.

Falta la pieza intermedia: **una forma estándar de darle órdenes, ver qué hace, aprobar o negar
sus permisos, y recibir un reporte de lo que costó.** Eso es `ocx`.

## 2. Concepto

Tres piezas, un solo binario:

| Pieza | Para quién | Qué hace |
|---|---|---|
| **Server manager** | nadie, es infraestructura | arranca/reusa/detiene un `opencode serve` desacoplado |
| **CLI** | humanos y scripts | `ocx delegate`, `ocx watch`, `ocx approve`… |
| **MCP server** | agentes de IA | las mismas operaciones como herramientas MCP |

El agente orquestador no habla HTTP a mano: llama herramientas con nombre y forma estable.

```
┌──────────────────┐   MCP (stdio)   ┌─────────────┐   HTTP + SSE   ┌──────────────┐
│ agente           │ ──────────────► │     ocx     │ ─────────────► │   opencode   │
│ orquestador      │ ◄────────────── │  (bridge)   │ ◄───────────── │    server    │
│ (o humano vía    │   eventos       │             │   /event       │ 127.0.0.1:N  │
│  CLI)            │   compactos     │             │                │              │
└──────────────────┘                 └─────────────┘                └──────────────┘
                                            │
                                            └──► .ocx/runs/<sesión>.ndjson  (bitácora)
```

La bitácora en disco es deliberada: el orquestador puede terminar su turno, y al volver sigue
leyendo desde donde quedó. Sin estado en memoria que se pierda.

## 3. Superficie de opencode usada

Todo esto existe y fue verificado en 1.19.3 (leído de `/doc` en vivo):

| Operación | Endpoint | Nota |
|---|---|---|
| salud | `GET /global/health` | devuelve versión |
| catálogo | `GET /config/providers` | modelos, costo, contexto, **variants** |
| credenciales | `GET /provider` / CLI `providers list` | qué proveedor está autenticado |
| crear sesión | `POST /session` | acepta `permission` (ruleset) |
| ordenar | `POST /session/{id}/prompt_async?directory=` | **no bloquea** |
| corregir | idem, misma sesión | |
| eventos | `GET /event` | SSE |
| permisos pendientes | `GET /permission` | |
| responder permiso | `POST /permission/{id}/reply?directory=` | `once` \| `always` \| `reject` |
| progreso | `GET /session/{id}/todo` | |
| cambios | `GET /session/{id}/diff` | |
| frenar | `POST /session/{id}/abort` | |
| apagar limpio | `POST /global/dispose` | |

Usamos **solo la API v1** (`/session/...`). Existe una v2 (`/api/session/...`) con `prompt`/`wait`
más elegante, pero mezclar ambas puede generar sesiones que no se ven entre sí. La v1 está
verificada de punta a punta.

## 4. Modelos y esfuerzo

**Sí se puede elegir esfuerzo, y es por modelo.** Verificado:

```
deepseek/deepseek-v4-pro     → low, high, max
opencode/muse-ember-1.1-free → minimal, low, medium, high, xhigh, max
opencode/hy4-flash-free      → none, high
```

`GET /config/providers` devuelve por modelo: `cost`, `limit.context`, `capabilities.reasoning`
y `variants`. Eso permite una selección en dos pasos:

```
ocx models                     # tabla navegable
ocx models --json              # para que un agente la presente y el usuario elija
ocx models --select            # interactivo: proveedor → modelo → esfuerzo
```

Un detalle que hay que respetar: el catálogo lista modelos de proveedores **sin credenciales**.
La lista debe marcar cuáles son realmente usables. (En esta máquina: `zai` aparecía con 21
modelos y ninguno funcionaba; su credencial estaba vencida.)

Si el usuario no elige nada: `ocx` usa el modelo por defecto de opencode y **lo reporta**.

## 5. Permisos: tres niveles, en este orden

El orquestador debe poder aprobar o negar sin depender de que un humano mire la pantalla.
Hay tres mecanismos y se combinan:

**Nivel 1 — política declarada (por defecto).** Al crear la sesión se envía un `PermissionRuleset`:

```jsonc
[
  { "permission": "read",  "pattern": "*", "action": "allow" },
  { "permission": "grep",  "pattern": "*", "action": "allow" },
  { "permission": "edit",  "pattern": "*", "action": "ask"   },
  { "permission": "bash",  "pattern": "git *", "action": "allow" },
  { "permission": "bash",  "pattern": "*", "action": "ask" }
]
```

Sin ida y vuelta para lo inocuo, control para lo peligroso.

**Nivel 2 — el orquestador responde.** Evento `permission.asked` en el stream → `ocx approve`
o `ocx deny`. Es exactamente el rol de supervisor.

**Nivel 3 — config del proyecto.** `.ocx.json` con la política anterior, para no repetirla.

Si nadie responde, opencode **se queda colgado en silencio**. Por eso `ocx watch` detecta
permisos sin atender y los reporta con un estado explícito (`waiting-permission`), en vez de
mostrar "trabajando" cuando en realidad está esperando.

## 6. Contraseña del servidor: opcional

`opencode serve` avisa `OPENCODE_SERVER_PASSWORD is not set; server is unsecured`. Por defecto
`ocx` **no** la exige: es loopback y el usuario decide.

- Sin contraseña → uso local, cero fricción.
- Con contraseña → `OPENCODE_SERVER_PASSWORD` o `.ocx.json`; `ocx` manda basic auth en cada request.

## 7. Interfaces

### CLI

```
ocx serve [--port 4096] [--password]   arranca o reusa el servidor
ocx status                             salud, versión, sesiones activas
ocx models [--json|--select]           catálogo + esfuerzo
ocx delegate "orden" --dir <ruta>      crea sesión, encola, devuelve id
ocx watch <id> [--follow]              eventos → resumen + ndjson
ocx pending [<id>]                     permisos esperando
ocx approve <permisoID> | deny <id>    responde
ocx diff <id> / todo <id>              qué cambió / en qué va
ocx reply <id> "corrección"            nuevo prompt
ocx abort <id>                         frena
ocx report <id>                        modelo, tokens, costo, duración
ocx doctor                             chequeo de compatibilidad de versión
ocx mcp                                arranca el servidor MCP (stdio)
```

### Herramientas MCP

`ocx_status`, `ocx_models`, `ocx_delegate`, `ocx_watch`, `ocx_pending`,
`ocx_permission_reply`, `ocx_diff`, `ocx_todo`, `ocx_reply`, `ocx_abort`, `ocx_report`.

`ocx_watch` **no bloquea**: devuelve lo nuevo desde un cursor. El agente decide cuándo volver.

## 8. Estructura del repo

```
DH-code/
├─ package.json
├─ tsconfig.json
├─ README.md                 # inglés (público)
├─ README.es.md
├─ LICENSE                   # MIT
├─ .ocx.example.json
├─ src/
│  ├─ cli.ts                 # comandos
│  ├─ mcp.ts                 # servidor MCP
│  ├─ server.ts              # ciclo de vida del proceso opencode
│  ├─ client.ts              # wrapper HTTP tipado
│  ├─ events.ts              # SSE → ndjson compacto
│  ├─ models.ts              # catálogo + variantes
│  ├─ permission.ts          # política y respuestas
│  └─ types.ts
├─ tests/
└─ docs/
   ├─ ARCHITECTURE.md
   └─ COMPATIBILITY.md
```

Stack: **Node + TypeScript**, sin framework de CLI pesado, publicable con `npm i -g opencode-bridge`.
No PowerShell: el proyecto es para cualquiera, y Windows-only lo mata.

**Plataforma:** Windows primero — ahí está el usuario y ahí está el caso raro (el shim `.cmd` que
`spawn` no puede ejecutar). El código se mantiene neutral: la única rama por sistema operativo es
la resolución del binario. Linux y macOS deberían funcionar, pero no se declaran soportados hasta
probar la versión de Windows.

## 9. Roadmap

| Fase | Entrega | Criterio de "hecho" |
|---|---|---|
| 0 | `doctor`, `status`, `serve` | detecta versión y valida que las rutas existan |
| 1 | `models` | lista con esfuerzo y marca credenciales faltantes |
| 2 | `delegate` + `watch` | una tarea real corre y se ve la bitácora |
| 3 | `pending`/`approve`/`deny` | negar un permiso no cuelga la sesión |
| 4 | `diff`/`report`/`abort` | reporte con modelo, tokens y costo |
| 5 | `mcp` | usable desde un agente externo |
| 6 | README + ejemplos + CI | publicable |

## 10. Riesgos

| Riesgo | Estado | Mitigación |
|---|---|---|
| Servidor sin contraseña | aceptado por diseño | opcional; loopback por defecto |
| Proceso huérfano | **verificado: sobrevive** entre llamadas | PID file + `dispose` + `stop` |
| Cuelgue por permiso sin responder | real y silencioso | estado `waiting-permission` + timeout |
| Escrituras parciales al abortar | real | delegar solo en repos git; `revert` |
| Deriva de versión | real | `doctor` compara rutas y versión |
| Costo silencioso | real | `step_finish` trae tokens y costo; `report` lo agrega |
| Divergencia de contexto | inherente | `todo` + `diff` como fuente de verdad, no su resumen |
| Inyección vía contenido del repo | residual | política de permisos + revisión de diff |
| Dos versiones de API | controlado | solo v1 |

## 10.1 Hallazgos de la Fase 0 (implementando)

Cosas que solo se ven al ejecutar, no al leer:

1. **`/config/providers` viene filtrado por credenciales.** No devuelve el catálogo completo:
   devuelve solo proveedores usables. Antes del logout mostraba 3 (incluido `zai`); después,
   2. Eso simplifica `ocx models`: no hay que cruzar contra `auth.json`.
2. **`/global/dispose` no termina el proceso.** Responde 200, pero el servidor sigue vivo
   (se comprobó con el PID y el puerto). `stop` necesita un kill de respaldo: es la diferencia
   entre "apagado" y "aparentemente apagado".
3. **`/doc` no aparece en su propio `paths`.** El spec no se autodeclara; buscar `/doc` dentro
   de la lista de rutas da falso negativo.
4. **El `opencode` del PATH en Windows es un shim `.cmd`**, que `spawn` no puede ejecutar
   directamente. Hay que resolver al `.exe` real.

## 11. Decisiones abiertas


1. Nombre final del proyecto y del binario (`ocx` es provisional).
2. ¿Vale la pena `ocx models --select` interactivo, o alcanza con `--json` y que el agente pregunte?
3. Idioma del README principal (propuesto: inglés; español en `README.es.md`).
4. ¿Publicar en npm con scope propio (`@usuario/ocx`) o sin scope?

## Apéndice — verificación en esta máquina

- opencode 1.19.3, servidor en `127.0.0.1:4096`, salud 200, sobrevive entre llamadas.
- 18 sesiones históricas visibles (base de datos compartida con el uso normal del usuario).
- `orcarouter` eliminado de la config **y** de `auth.json`; 0 rastros. Su credencial estaba vencida (401).
- Proveedores con credencial válida: `deepseek`. Proveedor `opencode`: 13 modelos gratis, `cost 0`.
- `opencode run` con el modelo por defecto respondió en 11s, costo 0.
