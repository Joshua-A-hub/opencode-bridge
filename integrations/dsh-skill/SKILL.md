---
name: orquestar-opencode
description: >
  Orquesta opencode como subagente mediante el servidor MCP "opencode-bridge"
  (herramientas ocbridge_*). Usala cuando el usuario pida delegar trabajo a
  opencode, ver qué modelos hay disponibles y con qué esfuerzo, supervisar el
  avance de una sesión, aprobar o negar sus permisos, o revisar qué archivos
  cambió y cuánto costó.
version: 1.0.0
---

# Orquestar opencode

opencode es un agente de código local. Este puente lo convierte en **subagente
supervisado**: vos planificás, él ejecuta, vos controlás. El servidor MCP se
llama `opencode-bridge`; esta skill es el playbook para manejarlo.

## El ciclo

```
ocbridge_models → elegir modelo + esfuerzo → ocbridge_delegate
   → ocbridge_watch (follow) → ¿permiso? → ocbridge_permission
   → ocbridge_diff + ocbridge_report
```

## Paso a paso

1. **Modelos.** Llamá `ocbridge_models`. Presentá 2-3 opciones con contexto y
   costo. **Preguntá modelo y esfuerzo (`variant`) antes de delegar.** Los
   valores válidos de `variant` son los que devuelve el campo `variants` de
   cada modelo; si viene vacío, ese modelo no admite esfuerzo.

2. **Delegar.** `ocbridge_delegate` con `dir` **explícito** (nunca el home),
   `model` y `variant`. Devuelve un `sessionID` al instante: el trabajo ocurre
   en el proceso de opencode, no en tu turno.

3. **Supervisar.** `ocbridge_watch` con `follow=true`. Reportá **hitos**
   (herramienta usada, texto final, costo), no cada evento.

4. **Permisos.** Si el estado es `WAITING` o llega un evento `permission`:
   mostrá el **comando exacto** y preguntá. Nunca `reply="always"` sin permiso
   del usuario. Una sesión bloqueada **no expira sola**.

5. **Revisar.** `ocbridge_diff` (qué cambió, atribuido con git) y
   `ocbridge_report` (modelo, esfuerzo, duración, tokens, costo).

## Reglas que no se negocian

- **El diff es la verdad**, no el resumen de opencode. Si su texto dice "listo"
  pero el diff está vacío, no hizo nada.
- **`preexisting`** en el diff = ya estaba sucio antes de la sesión. No se le
  atribuye a opencode.
- **`STALLED`** = el modelo se colgó (los gratuitos lo hacen seguido). No es
  lentitud: llamá `ocbridge_abort` y avisá. Reintentá con otro modelo.
- **`WAITING`** = esperando tu respuesta. `ocbridge_pending <sesión>` y después
  `ocbridge_permission`.
- Delegá siempre en **un directorio con git**. Sin git no hay `diff` ni
  `snapshot`, y un error es irreversible.

## Si el usuario dice solo "usá opencode-bridge para X"

Es suficiente. No le pidas que repita el flujo: hacé los pasos 1-5 y andá
preguntándole lo que necesites en el momento (modelo, esfuerzo, aprobaciones).
Lo único que nunca se saltea es la pregunta del paso 1 y la aprobación del 4.

## Frases que el usuario puede usar

| Dice | Hacés |
|---|---|
| "¿qué modelos hay?" | `ocbridge_models`, con esfuerzo y costo |
| "hacelo con ese modelo" | `delegate` + `watch` |
| "¿avanzó?" | `watch` sin follow (solo lo nuevo) o `report` |
| "¿qué tocó?" | `diff` |
| "¿cuánto costó?" | `report` |
| "pará" | `abort` |

## Errores comunes

| Error | Causa real |
|---|---|
| `no pending permission` | la sesión no estaba bloqueada, o el id corresponde a otro directorio |
| `not a git repository` | el `dir` no es un repo; `diff` no puede atribuir |
| diff vacío tras un snapshot | resuelto desde 0.1.0; si pasa, el servidor MCP es una versión vieja (reiniciar la app) |
| `STALLED` a los pocos segundos | presupuesto `stallSec` demasiado bajo para un modelo lento |
