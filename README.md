# D1 · Rebold Audit — Cuadro de mando

Cuadro de control del primer **Rebold Audit**: Zelva reporta cada ajuste que pide la auditoría, Rebold lo valida, y solo entonces se mueve el **ORI** (Optimization Readiness Index).

Publicado en https://sebastianromero-rebold.github.io/AuditoriaD1/

## Modos

| Modo | Cuándo | Qué hace |
|---|---|---|
| **Oficial · solo lectura** | `CONFIG.BACKEND_URL` vacío en `index.html` | Muestra el corte oficial del Google Sheet guardado en `data.js` (fecha del corte en el encabezado). No permite reportar ni validar. |
| **Oficial · en vivo** | `CONFIG.BACKEND_URL` con la URL `/exec` del Apps Script | Lee el Google Sheet en cada carga, pide nombre y código de acceso, y habilita el flujo Zelva → Rebold con Slack y log. |

## Qué muestra (de lo macro a lo micro)

| Pestaña | Contenido |
|---|---|
| 1 · ORI | ORI validado, banda de lectura, línea base de la auditoría, potencial si se aprueba lo pendiente y la ruta semana a semana si cada hallazgo se aprueba en su fecha límite. |
| 2 · Indicadores y criterios | AES, CES, UXCS y AIS; cada uno abierto en sus criterios con peso, score 0–10, porcentaje, aporte al indicador y la evidencia cargada en `Mediciones_Mensuales`. |
| 3 · Seguimiento | Los hallazgos de `Alertas_QuickWins_Acciones`, filtrables por tipo, prioridad, responsable, indicador, criterio, horizonte, estado, validación y rango de fechas. |
| 4 · Eficiencia | Tiempo de resolución de Zelva (desde la detección), tiempo de validación de Rebold, ciclo completo, cumplimiento de fecha límite y vencidas, por indicador, horizonte y responsable. Exporta CSV. |
| 5 · Bitácora | Cada alta, cambio de estado y validación con fecha, hora y usuario. Exporta CSV. |
| 6 · Rúbrica | Consulta de la rúbrica 0–10 por criterio, con la banda actual de D1 resaltada. |

## Regla del ORI

```
score criterio = línea base (último mes de Mediciones_Mensuales) + Σ delta de los hallazgos APROBADOS por Rebold
indicador     = promedio simple de sus criterios × 10, redondeado a 1 decimal   ← igual que la hoja Resumen_ORI
ORI           = promedio de AES, CES, UXCS y AIS (25% c/u)
```

- Línea base oficial (sep-2026): AES 35 · CES 44 · UXCS 40 · AIS 30 → **ORI 37,3 (Crítico)**, la misma cifra de `Resumen_ORI`, el plan y el deck.
- `CONFIG.METODO` en `index.html` permite pasar a `'ponderado'` (pesos de la hoja `Criterios`, ORI 37,5). Si se cambia, hay que cambiar también `Resumen_ORI` y el deck para que sigan coincidiendo.
- `delta` por defecto: Alta 1,0 · Media 0,5 · Baja 0,3 puntos sobre el criterio; 0 si el hallazgo está descartado o es "PENDIENTE POR AUDITAR". 
- Lo que Zelva marca como *Realizado* queda en **Pendiente validación** y no mueve el ORI; se ve aparte como *potencial*.
- Cuando operaciones carga una medición mensual nueva, esa medición pasa a ser la línea base y solo cuentan las aprobaciones posteriores.

## Flujo en vivo

1. Operaciones o Rebold registran el hallazgo en `Alertas_QuickWins_Acciones` (o Rebold lo sube desde el dashboard). El script le asigna un ID (`S01`, `S02`…) en la columna L y crea su fila en la hoja `Seguimiento` con criterio, horizonte y delta (editables en esa hoja).
2. **Zelva** lo marca: *En curso*, *Realizado*, *Necesita apoyo* o *No se pudo realizar* (las tres últimas exigen el porqué).
3. Cada cambio **notifica a Rebold por Slack** con el enlace directo al hallazgo.
4. **Rebold** aprueba (mueve el ORI), devuelve a Zelva, ratifica un cierre no realizable o registra el apoyo.
   **Aprobado con observación:** el ajuste se aprueba y suma al ORI igual que un aprobado, pero queda en seguimiento con la observación de Rebold (editable con ✎, sale en el resumen del lunes). Cuando se resuelve, Rebold usa **✓ Levantar observación** y pasa a *Aprobado*; si falla, **↺ Reabrir**.
   **Cierre ratificado (ya no va):** Rebold cierra con **✕ Ya no va** cualquier ajuste abierto que dejó de aplicar (campaña terminada, cambio de estrategia, lo cubre otro ajuste). También puede ratificar el cierre al validar un apoyo o un aplazamiento. Exige motivo, no suma al ORI, deja de contar como vencido y se puede reabrir.
   **Aplazado:** cuando por razones estratégicas o técnicas un ajuste no se puede hacer a tiempo, Zelva o D1 lo marcan *Aplazado* con motivo y nueva fecha propuesta; Rebold acepta (la fecha límite cambia en `Alertas` y la anterior queda en el log) o lo devuelve. Rebold también puede aplazar directamente con **⏸ Aplazar**. Un aplazado no cuenta como vencido hasta su nueva fecha y no mueve el ORI. La nueva fecha propuesta se guarda en la columna P de `Seguimiento` (`fecha_aplazada`), que el script crea sola.
   Si un ajuste aprobado vuelve a fallar, Rebold usa **↺ Reabrir** en la ficha: queda *En curso / Devuelto* con el motivo, deja de sumar al ORI hasta una nueva aprobación, avisa por Slack y queda en `Log_Cambios` como *Reabierto*.
   Si el ajuste quedó *Devuelto* o con *Apoyo en gestión*, Rebold puede corregir su comentario con **✎ Editar**. El texto anterior queda en el historial del ajuste y en `Log_Cambios` como *Edición de comentario*.
   Para orientar un ajuste **en curso** (o pendiente), Rebold usa **Comentar a Zelva** en la ficha del ajuste. El comentario no cambia el estado ni el ORI, se ve destacado como *Comentario de Rebold* (con **✎ Editar**), marca el ajuste con 💬 en la lista y sale en el resumen del lunes. Se guarda en `Log_Cambios` como *Comentario de Rebold*; no se escribe a mano en el Sheet.
5. La columna *Estado* de `Alertas_QuickWins_Acciones` se actualiza sola (Pendiente / En curso / Completado / Descartado), así `Resumen_ORI` sigue contando bien.
6. Todo queda en `Log_Cambios` y en el Google Sheet de respaldo `D1_Rebold_Audit_Log_Respaldo`, con una copia completa del registro en cada movimiento.

## Encender el modo en vivo

1. En el Google Sheet: *Extensiones → Apps Script*. Pegar `apps-script/Code.gs` y crear `Seed.gs` con `apps-script/Seed.gs`.
2. *Configuración del proyecto → Propiedades del script*: `ZELVA_CODE`, `REBOLD_CODE`, opcional `LECTURA_CODE`; `SLACK_BOT_TOKEN` (bot con `chat:write`) y `SLACK_REBOLD_ID` (usuario U… o canal C…), o `SLACK_WEBHOOK_URL`; `DASHBOARD_URL` = `https://sebastianromero-rebold.github.io/AuditoriaD1/`. Los códigos nunca van en el repositorio.
3. Ejecutar `setup()` una vez (autoriza permisos): crea `Seguimiento`, `Log_Cambios`, la columna `ID_Seguimiento` y el Sheet de respaldo, y registra los hallazgos actuales. Opcional: `probarSlack()`.
4. *Implementar → Nueva implementación → Aplicación web*: ejecutar como *yo*, acceso *cualquier persona*. Pegar la URL `/exec` en `CONFIG.BACKEND_URL` de `index.html` y publicar.

## Hallazgos cargados directo en el Sheet

Al agregar filas en `Alertas_QuickWins_Acciones` hay dos caminos y los dos sirven:
- Solo agregar la fila en `Alertas`: el script le asigna el ID siguiente y crea su fila en `Seguimiento` con criterio vacío, horizonte por fecha y delta por prioridad. Luego se completa el criterio en `Seguimiento`.
- Agregar también la fila en `Seguimiento` con el ID siguiente (S79, S80…) y su criterio, horizonte y delta: el script solo escribe el ID en la columna L de `Alertas` y respeta lo cargado.

`limpiarDuplicadosSeguimiento()` borra filas repetidas de un mismo ID en `Seguimiento`, conservando la primera, y solo si la repetida nunca tuvo movimiento.

## Ajustes a cargo de D1

Desde la versión 2.4.0 el equipo de D1 entra con su propio código (`D1_CODE`) y reporta los ajustes cuyo responsable incluye "D1" (por ejemplo "D1 (UX)", "D1 (Tech)" o "D1 + Zelva"). Zelva reporta los que dicen "Zelva" o no nombran a D1. Los compartidos los puede reportar cualquiera de los dos. Todo pasa igual por la validación de Rebold.

`cargarAcuerdosUX()` carga los 15 acuerdos del diagnóstico UX (11 de la reunión y 4 del plan técnico de Core Web Vitals) en `Alertas_QuickWins_Acciones` y `Seguimiento`, marcados con `[ACUERDO UX D1]`. Se puede volver a ejecutar sin duplicarlos.

## Resumen semanal por correo

Todos los lunes a las 10:00 (hora de Bogotá) el script envía un resumen con lo que falta de cada lado:
- **Zelva:** ajustes con la fecha límite cumplida, los que vencen esa semana, los devueltos por Rebold con su comentario, las respuestas a sus pedidos de apoyo y los hallazgos nuevos de la última semana.
- **Rebold:** ajustes realizados que esperan validación (con los días de espera) y pedidos de apoyo o cierres sin responder.
- **D1:** ajustes con la fecha límite cumplida que dependen de accesos o desarrollo de D1.

Configuración (los correos van en propiedades del script, no en el repositorio):
1. Propiedad `RESUMEN_DESTINATARIOS`: correos separados por coma. Opcional: `RESUMEN_RESPONDER_A`, el correo al que llegan las respuestas.
2. Ejecutar `probarResumen()`: envía el resumen solo a quien lo ejecuta.
3. Ejecutar `instalarResumenSemanal()` una vez. Para apagarlo: `desactivarResumenSemanal()`.

Cada envío queda registrado en `Log_Cambios`.

## Pendientes del Sheet

- `Mediciones_Mensuales` conserva la fila de ejemplo de UXCS-5 (30 sep, "Nombre responsable"). No afecta el cálculo (se toma la carga más reciente), pero conviene borrarla.
- Si algún día se pasa a ponderado, la fórmula sugerida para AES en `Resumen_ORI` (fila 2), igual para los demás, es:
  ```
  =IFERROR(ROUND(SUMPRODUCT((Mediciones_Mensuales!$A$3:$A$400=$A2)*(Mediciones_Mensuales!$C$3:$C$400="AES")*Mediciones_Mensuales!$F$3:$F$400*IFERROR(VLOOKUP(Mediciones_Mensuales!$D$3:$D$400,Criterios!$A:$E,5,0),0))/SUMPRODUCT((Mediciones_Mensuales!$A$3:$A$400=$A2)*(Mediciones_Mensuales!$C$3:$C$400="AES")*IFERROR(VLOOKUP(Mediciones_Mensuales!$D$3:$D$400,Criterios!$A:$E,5,0),0))*10,1),"")
  ```

## Archivos

- `index.html`: el dashboard completo (HTML/CSS/JS sin dependencias).
- `data.js`: corte oficial del Google Sheet para el modo solo lectura.
- `apps-script/Code.gs`, `apps-script/Seed.gs`: backend en Google Apps Script y clasificación inicial (criterio, horizonte, delta) de los 63 hallazgos.
