/**
 * D1 · Rebold Audit — backend del cuadro de mando (Google Apps Script).
 *
 * Fuente: Google Sheet "D1_Rebold_Audit_Seguimiento".
 * - Lee Indicadores, Criterios, Rubrica_Scoring y Mediciones_Mensuales (línea base del ORI).
 * - Los hallazgos viven en Alertas_QuickWins_Acciones (los carga operaciones). El script les asigna
 *   un ID en la columna L y guarda el seguimiento (estado de Zelva, validación de Rebold, tiempos)
 *   en la hoja "Seguimiento". La columna "Estado" de Alertas se mantiene sincronizada.
 * - Cada cambio queda en "Log_Cambios" y en un Google Sheet de respaldo independiente.
 * - Cada cambio de estado notifica a Rebold por Slack.
 *
 * Propiedades del script (Configuración del proyecto → Propiedades del script):
 *   ZELVA_CODE         código de acceso de Zelva (reporta estados)
 *   REBOLD_CODE        código de Rebold (valida y sube hallazgos)
 *   D1_CODE            código del equipo de D1 (reporta los ajustes a cargo de D1)
 *   LECTURA_CODE       opcional, solo lectura
 *   SLACK_BOT_TOKEN    xoxb-… (scope chat:write). Alternativa: SLACK_WEBHOOK_URL
 *   SLACK_REBOLD_ID    usuario (U…) o canal (C…) de Rebold que recibe las notificaciones
 *   DASHBOARD_URL      https://sebastianromero-rebold.github.io/AuditoriaD1/
 *   LOG_BACKUP_ID      lo crea setup()
 *   RESUMEN_DESTINATARIOS  correos del resumen semanal, separados por coma
 *   RESUMEN_RESPONDER_A    opcional, correo al que llegan las respuestas del resumen
 */
var VERSION = '2.7.0';
var SHEET_ID = '1mUT5FFzteufgbQ1owWbaIWVq-5g4l5Sc79xcF_JAT80';
var SH_ALERTAS = 'Alertas_QuickWins_Acciones';
var SH_SEG = 'Seguimiento';
var SH_LOG = 'Log_Cambios';
var COL_ID = 12; // columna L de Alertas_QuickWins_Acciones
var SEG_COLS = ['id', 'criterio', 'horizonte', 'delta', 'fecha_alta', 'estado', 'comentario', 'fecha_estado', 'fecha_realizado',
  'validacion', 'validado_por', 'fecha_validacion', 'comentario_validacion', 'horas_resolucion', 'horas_validacion', 'fecha_aplazada'];
var LOG_COLS = ['ts', 'usuario', 'rol', 'accion', 'id', 'antes', 'despues', 'comentario', 'snapshot'];
var INICIO_PLAN = '2026-10-05';
var CORTOS = { AES: 'Activación', CES: 'Creatividad', UXCS: 'Experiencia', AIS: 'Audiencias' };
var ESTADOS_ZELVA = ['En curso', 'Realizado', 'Necesita apoyo', 'No se pudo realizar', 'Aplazado'];
/** Aprobado y Aprobado con observación suman al ORI; el segundo queda con seguimiento de Rebold. */
function aprobado_(v) { return v === 'Aprobado' || v === 'Aprobado con observación'; }
/** Ajuste ya validado y cerrado para Zelva y D1 (no se reporta más). */
function cerrado_(r) { return aprobado_(r.validacion) || r.validacion === 'Cierre ratificado'; }
var TZ = 'America/Bogota';

function ss_() { return SpreadsheetApp.openById(SHEET_ID); }

/* IDs de seguimiento: S01…S99 y luego S100, S101… (sin recortar a dos dígitos). */
function idNum_(id) { return parseInt(String(id || '').replace(/^S/i, ''), 10) || 0; }
function fmtId_(n) { return 'S' + (n < 10 ? '0' + n : String(n)); }
/** Número más alto usado en Alertas (columna L) y en Seguimiento (columna A). */
function maxId_() {
  var ss = ss_(), al = ss.getSheetByName(SH_ALERTAS), seg = ss.getSheetByName(SH_SEG), m = 0;
  if (al.getLastRow() > 1) al.getRange(2, COL_ID, al.getLastRow() - 1, 1).getValues().forEach(function (v) { m = Math.max(m, idNum_(v[0])); });
  if (seg.getLastRow() > 1) seg.getRange(2, 1, seg.getLastRow() - 1, 1).getValues().forEach(function (v) { m = Math.max(m, idNum_(v[0])); });
  return m;
}

/* ---------------- Instalación ---------------- */
function setup() {
  var ss = ss_();
  ensureSheet_(ss, SH_SEG, SEG_COLS);
  ensureSheet_(ss, SH_LOG, LOG_COLS);
  var al = ss.getSheetByName(SH_ALERTAS);
  if (!al.getRange(1, COL_ID).getValue()) al.getRange(1, COL_ID).setValue('ID_Seguimiento').setFontWeight('bold');
  var p = PropertiesService.getScriptProperties();
  if (!p.getProperty('LOG_BACKUP_ID')) {
    var bk = SpreadsheetApp.create('D1_Rebold_Audit_Log_Respaldo');
    ensureSheet_(bk, SH_LOG, LOG_COLS);
    var def = bk.getSheetByName('Hoja 1') || bk.getSheetByName('Sheet1');
    if (def) bk.deleteSheet(def);
    p.setProperty('LOG_BACKUP_ID', bk.getId());
    Logger.log('Respaldo creado: ' + bk.getUrl());
  }
  var n = sync_();
  Logger.log('Listo. Backend v' + VERSION + ' · hallazgos nuevos registrados: ' + n);
}
function ensureSheet_(ss, name, cols) {
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

/** Asigna ID a las filas nuevas de Alertas y les crea su fila de Seguimiento. Devuelve cuántas registró. */
function sync_() {
  var ss = ss_(), al = ss.getSheetByName(SH_ALERTAS), seg = ss.getSheetByName(SH_SEG);
  var last = al.getLastRow(); if (last < 2) return 0;
  var vals = al.getRange(2, 1, last - 1, COL_ID).getValues();
  var nuevos = vals.some(function (r) { return r[0] && !r[COL_ID - 1]; });
  if (!nuevos) return 0;
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    vals = al.getRange(2, 1, last - 1, COL_ID).getValues();
    var max = vals.reduce(function (m, r) { return Math.max(m, idNum_(r[COL_ID - 1])); }, 0);
    var n = 0, ts = now_();
    // IDs que ya tienen fila en Seguimiento (p. ej. cargadas a mano con criterio, horizonte y delta).
    var enSeg = {};
    if (seg.getLastRow() > 1) seg.getRange(2, 1, seg.getLastRow() - 1, 1).getValues().forEach(function (v) { if (v[0]) enSeg[String(v[0]).trim()] = true; });
    vals.forEach(function (r, i) {
      if (!r[0] || r[COL_ID - 1]) return;
      var id = fmtId_(++max);
      al.getRange(i + 2, COL_ID).setValue(id);
      if (enSeg[id]) return; // ya registrada: solo se enlaza el ID, sin duplicar ni pisar lo cargado
      var seed = (typeof SEED_CLASIFICACION !== 'undefined' && SEED_CLASIFICACION[id]) || {};
      var estado = { 'En curso': 'En curso', 'Descartado': 'Descartado', 'Completado': 'Realizado' }[String(r[10])] || 'Pendiente';
      var prio = String(r[4]), desc = String(r[5]);
      var rec = {
        id: id, criterio: seed.criterio || '', horizonte: seed.horizonte || horizonte_(String(r[3]), dateOnly_(r[9])),
        delta: seed.delta !== undefined ? seed.delta : deltaDef_(prio, estado, desc),
        fecha_alta: r[8] ? dateOnly_(r[8]) + 'T00:00:00' : ts, estado: estado, comentario: '', fecha_estado: '', fecha_realizado: '',
        validacion: estado === 'Realizado' ? 'Pendiente validación' : 'Sin enviar', validado_por: '', fecha_validacion: '',
        comentario_validacion: '', horas_resolucion: '', horas_validacion: ''
      };
      seg.appendRow(SEG_COLS.map(function (k) { return rec[k]; }));
      log_({ usuario: 'Rebold', role: 'rebold' }, 'Alta de hallazgo', rec, '', estado, String(r[3]) + ' · ' + prio);
      n++;
    });
    return n;
  } finally { lock.releaseLock(); }
}
function horizonte_(tipo, lim) {
  if (tipo === 'Quick Win') return 'Quick win';
  if (lim && lim <= '2026-10-25' && tipo !== 'Proceso en curso') return 'Quick win';
  if (lim && lim <= '2026-11-15') return 'Mediano plazo';
  return 'Largo plazo';
}
function deltaDef_(prio, estado, desc) {
  if (estado === 'Descartado' || /^PENDIENTE POR AUDITAR/i.test(desc)) return 0;
  return { Alta: 1, Media: 0.5, Baja: 0.3 }[prio] || 0.5;
}

/* ---------------- HTTP ---------------- */
function doGet(e) {
  try {
    var who = auth_(e.parameter.code);
    if (e.parameter.action === 'ping') return json_({ ok: true, version: VERSION, role: who.role });
    sync_();
    return json_({ ok: true, role: who.role, data: readAll_() });
  } catch (err) { return json_({ ok: false, error: String(err.message || err) }); }
}
function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    var b = JSON.parse(e.postData.contents);
    var who = auth_(b.code);
    who.usuario = String(b.usuario || who.role).slice(0, 80);
    if (!lock.tryLock(25000)) throw new Error('El sistema está ocupado, intenta de nuevo.');
    var out;
    asegurarColumnasSeg_();
    if (b.action === 'estado') out = cambiarEstado_(who, b);
    else if (b.action === 'validar') out = validar_(who, b);
    else if (b.action === 'alta') out = alta_(who, b.rec || {});
    else if (b.action === 'editarComentario') out = editarComentario_(who, b);
    else if (b.action === 'comentar') out = comentar_(who, b);
    else if (b.action === 'editarNota') out = editarNota_(who, b);
    else if (b.action === 'reabrir') out = reabrir_(who, b);
    else if (b.action === 'aplazar') out = aplazar_(who, b);
    else if (b.action === 'cerrar') out = cerrar_(who, b);
    else if (b.action === 'levantarObs') out = levantarObs_(who, b);
    else throw new Error('Acción desconocida');
    return json_(Object.assign({ ok: true }, out));
  } catch (err) {
    return json_({ ok: false, error: String(err.message || err) });
  } finally { try { lock.releaseLock(); } catch (x) { } }
}
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function auth_(code) {
  var p = PropertiesService.getScriptProperties();
  code = String(code || '').trim();
  if (!code) throw new Error('Falta el código de acceso (parámetro code)');
  var map = { zelva: 'ZELVA_CODE', rebold: 'REBOLD_CODE', d1: 'D1_CODE', lectura: 'LECTURA_CODE' }, hay = 0;
  for (var role in map) {
    var c = String(p.getProperty(map[role]) || '').trim();
    if (c) hay++;
    if (c && code === c) return { role: role };
  }
  if (!hay) throw new Error('El script no tiene códigos configurados (ZELVA_CODE / REBOLD_CODE en Propiedades del script)');
  throw new Error('Código de acceso inválido');
}
/** Diagnóstico: muestra qué propiedades existen y su largo, sin revelar los valores. */
function revisarConfiguracion() {
  var p = PropertiesService.getScriptProperties().getProperties();
  ['ZELVA_CODE', 'REBOLD_CODE', 'D1_CODE', 'LECTURA_CODE', 'SLACK_BOT_TOKEN', 'SLACK_REBOLD_ID', 'SLACK_WEBHOOK_URL', 'DASHBOARD_URL', 'LOG_BACKUP_ID', 'RESUMEN_DESTINATARIOS', 'RESUMEN_RESPONDER_A'].forEach(function (k) {
    var v = p[k];
    Logger.log(k + ': ' + (v ? 'OK (' + v.length + ' caracteres' + (v !== v.trim() ? ', TIENE ESPACIOS AL INICIO O FINAL' : '') + ')' : 'NO EXISTE'));
  });
  Object.keys(p).filter(function (k) { return !/^(ZELVA_CODE|REBOLD_CODE|D1_CODE|LECTURA_CODE|SLACK_BOT_TOKEN|SLACK_REBOLD_ID|SLACK_WEBHOOK_URL|DASHBOARD_URL|LOG_BACKUP_ID|RESUMEN_DESTINATARIOS|RESUMEN_RESPONDER_A)$/.test(k); })
    .forEach(function (k) { Logger.log('Propiedad con otro nombre (¿mal escrita?): "' + k + '"'); });
}

/* ---------------- Acciones ---------------- */
/** Equipos que pueden reportar un ajuste según su responsable: D1 si dice "D1"; Zelva si dice "Zelva" o no nombra a D1. */
function puedeReportar_(role, responsable) {
  var t = String(responsable || '');
  if (role === 'd1') return /d1/i.test(t);
  if (role === 'zelva') return /zelva/i.test(t) || !/d1/i.test(t);
  return false;
}
function cambiarEstado_(who, b) {
  if (who.role !== 'zelva' && who.role !== 'd1') throw new Error('Solo Zelva o D1 reportan el estado de un ajuste.');
  var resp0 = alerta_(b.id).responsable;
  if (!puedeReportar_(who.role, resp0)) throw new Error('Este ajuste está a cargo de ' + (resp0 || 'otro equipo') + '; no lo puede reportar ' + (who.role === 'd1' ? 'D1' : 'Zelva') + '.');
  if (ESTADOS_ZELVA.indexOf(b.estado) < 0) throw new Error('Estado inválido');
  var com = String(b.comentario || '').trim();
  if (b.estado !== 'En curso' && !com) throw new Error('El comentario es obligatorio para este estado.');
  var nuevaFecha = String(b.fecha || '').slice(0, 10);
  if (b.estado === 'Aplazado') validarFecha_(nuevaFecha);
  var f = findSeg_(b.id), r = f.rec;
  if (r.estado === 'Descartado') throw new Error('Este hallazgo está descartado.');
  if (cerrado_(r)) throw new Error('Este ajuste ya fue validado por Rebold.');
  var antes = r.estado, ts = now_();
  r.estado = b.estado; r.comentario = com; r.fecha_estado = ts;
  if (b.estado === 'Realizado') { r.fecha_realizado = ts; r.horas_resolucion = hrs_(r.fecha_alta, ts); }
  r.fecha_aplazada = b.estado === 'Aplazado' ? nuevaFecha : '';
  r.validacion = b.estado === 'En curso' ? 'Sin enviar' : 'Pendiente validación';
  r.validado_por = ''; r.fecha_validacion = ''; r.comentario_validacion = ''; r.horas_validacion = '';
  writeSeg_(f.row, r);
  syncEstadoAlerta_(r);
  log_(who, 'Cambio de estado', r, antes, b.estado, com + (b.estado === 'Aplazado' ? ' · Nueva fecha propuesta: ' + nuevaFecha : ''));
  var a = alerta_(r.id);
  var txt = '*D1 · Rebold Audit* — ' + who.usuario + ' (' + (who.role === 'd1' ? 'D1' : 'Zelva') + ') reportó un cambio\n' +
    '*' + r.id + '* · ' + a.tipo + ' · ' + a.indicador + (r.criterio ? ' · ' + r.criterio : '') + '\n' + corta_(a.descripcion) + '\n' +
    'Estado: ' + antes + ' → *' + b.estado + '*' + (b.estado === 'Aplazado' ? ' (nueva fecha propuesta: ' + nuevaFecha + ')' : '') + (com ? '\n> ' + com : '') +
    (r.validacion === 'Pendiente validación' ? '\n:hourglass: Requiere validación de Rebold para mover el ORI.' : '') + link_(r.id);
  var sent = slack_(txt);
  return { rec: r, slack: { sent: sent, text: r.id + ': ' + antes + ' → ' + b.estado } };
}
/**
 * Rebold reabre un ajuste ya aprobado (o un cierre ratificado) porque el problema volvió.
 * Queda Devuelto y En curso: deja de sumar al ORI hasta que se vuelva a aprobar.
 */
function reabrir_(who, b) {
  if (who.role !== 'rebold') throw new Error('Solo Rebold puede reabrir un ajuste.');
  var com = String(b.comentario || '').trim();
  if (!com) throw new Error('Explica por qué se reabre el ajuste.');
  var f = findSeg_(b.id), r = f.rec;
  if (!cerrado_(r)) throw new Error('Solo se reabren ajustes aprobados o con cierre ratificado.');
  var antes = r.validacion, ts = now_();
  r.validacion = 'Devuelto'; r.estado = 'En curso'; r.fecha_estado = ts;
  r.validado_por = who.usuario; r.fecha_validacion = ts; r.comentario_validacion = com; r.horas_validacion = '';
  writeSeg_(f.row, r);
  syncEstadoAlerta_(r);
  log_(who, 'Reabierto', r, antes, 'Devuelto', com);
  slack_(':leftwards_arrow_with_hook: *' + r.id + ' reabierto* por Rebold (' + who.usuario + ')' + (aprobado_(antes) ? ': deja de sumar al ORI hasta una nueva aprobación.' : '.') + '\n> ' + corta_(com) + link_(r.id));
  return { rec: r };
}
/** Rebold aplaza directamente un ajuste abierto (decisión estratégica o técnica), con motivo y nueva fecha. */
function aplazar_(who, b) {
  if (who.role !== 'rebold') throw new Error('Solo Rebold puede aplazar directamente.');
  var com = String(b.comentario || '').trim();
  if (!com) throw new Error('Explica el motivo del aplazamiento.');
  var fecha = String(b.fecha || '').slice(0, 10); validarFecha_(fecha);
  var f = findSeg_(b.id), r = f.rec;
  if (r.estado === 'Descartado' || cerrado_(r)) throw new Error('Este ajuste ya está cerrado.');
  var antes = r.estado, ts = now_();
  r.estado = 'Aplazado'; r.fecha_estado = ts; r.fecha_aplazada = fecha;
  r.validacion = 'Aplazamiento aceptado'; r.validado_por = who.usuario; r.fecha_validacion = ts; r.comentario_validacion = com;
  var limAntes = cambiarFechaLimite_(r.id, fecha);
  writeSeg_(f.row, r);
  syncEstadoAlerta_(r);
  log_(who, 'Aplazado por Rebold', r, antes, 'Aplazado', com + ' · Fecha límite: ' + limAntes + ' → ' + fecha);
  slack_(':double_vertical_bar: *' + r.id + ' aplazado* por Rebold (' + who.usuario + ') hasta el ' + fecha + '.\n> ' + corta_(com) + link_(r.id));
  return { rec: r };
}
/** Rebold cierra un ajuste abierto que ya no aplica (Cierre ratificado). No suma al ORI. */
function cerrar_(who, b) {
  if (who.role !== 'rebold') throw new Error('Solo Rebold puede cerrar un ajuste.');
  var com = String(b.comentario || '').trim();
  if (!com) throw new Error('Explica por qué el ajuste ya no va.');
  var f = findSeg_(b.id), r = f.rec;
  if (r.estado === 'Descartado' || cerrado_(r)) throw new Error('Este ajuste ya está cerrado.');
  var antes = r.validacion, ts = now_();
  r.validacion = 'Cierre ratificado'; r.validado_por = who.usuario; r.fecha_validacion = ts; r.comentario_validacion = com; r.horas_validacion = '';
  writeSeg_(f.row, r);
  syncEstadoAlerta_(r);
  log_(who, 'Cierre ratificado', r, antes, 'Cierre ratificado', 'Ya no va · ' + com);
  slack_(':heavy_minus_sign: *' + r.id + ' cerrado* por Rebold (' + who.usuario + '): ya no va. No suma al ORI.\n> ' + corta_(com) + link_(r.id));
  return { rec: r };
}
/** Rebold da por resuelta la observación de un ajuste aprobado con observación: pasa a Aprobado. */
function levantarObs_(who, b) {
  if (who.role !== 'rebold') throw new Error('Solo Rebold levanta observaciones.');
  var com = String(b.comentario || '').trim();
  var f = findSeg_(b.id), r = f.rec;
  if (r.validacion !== 'Aprobado con observación') throw new Error('Este ajuste no tiene observación abierta.');
  var antes = r.comentario_validacion, ts = now_();
  r.validacion = 'Aprobado'; r.validado_por = who.usuario;
  r.comentario_validacion = 'Observación resuelta el ' + ts.slice(0, 10) + (com ? ': ' + com : '.') + ' (Observación: ' + antes + ')';
  writeSeg_(f.row, r);
  syncEstadoAlerta_(r);
  log_(who, 'Observación levantada', r, 'Aprobado con observación', 'Aprobado', com || 'Observación resuelta');
  return { rec: r };
}
function validarFecha_(f) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f)) throw new Error('Indica la nueva fecha límite.');
  if (f <= Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd')) throw new Error('La nueva fecha debe ser posterior a hoy.');
}
/** Cambia la fecha límite (columna J de Alertas) y devuelve la anterior. */
function cambiarFechaLimite_(id, fecha) {
  var al = ss_().getSheetByName(SH_ALERTAS), ids = al.getRange(2, COL_ID, al.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) if (String(ids[i][0]).trim() === id) {
    var c = al.getRange(i + 2, 10), antes = dateOnly_(c.getValue());
    c.setValue(fecha);
    return antes;
  }
  throw new Error('No existe el hallazgo ' + id + ' en Alertas.');
}
function validar_(who, b) {
  if (who.role !== 'rebold') throw new Error('Solo Rebold valida los ajustes.');
  var map = { aprobar: 'Aprobado', observar: 'Aprobado con observación', devolver: 'Devuelto', ratificar: 'Cierre ratificado', apoyo: 'Apoyo en gestión', aplazar: 'Aplazamiento aceptado' };
  var nueva = map[b.decision]; if (!nueva) throw new Error('Decisión inválida');
  var com = String(b.comentario || '').trim();
  if (b.decision !== 'aprobar' && b.decision !== 'aplazar' && !com) throw new Error(b.decision === 'observar' ? 'Escribe la observación a la que se le hará seguimiento.' : 'El comentario es obligatorio.');
  var f = findSeg_(b.id), r = f.rec;
  if (r.validacion !== 'Pendiente validación') throw new Error('Este ajuste no está pendiente de validación.');
  if ((b.decision === 'aprobar' || b.decision === 'observar') && r.estado !== 'Realizado') throw new Error('Solo se aprueba lo que Zelva marcó como Realizado.');
  if (b.decision === 'aplazar' && r.estado !== 'Aplazado') throw new Error('Solo se acepta un aplazamiento propuesto.');
  if (b.decision === 'aplazar' && b.fecha) { validarFecha_(String(b.fecha).slice(0, 10)); r.fecha_aplazada = String(b.fecha).slice(0, 10); }
  if (b.decision === 'aplazar' && !r.fecha_aplazada) throw new Error('Falta la nueva fecha límite.');
  var antes = r.validacion, ts = now_();
  r.validacion = nueva; r.validado_por = who.usuario; r.fecha_validacion = ts; r.comentario_validacion = com;
  if (b.decision === 'aprobar' || b.decision === 'observar') r.horas_validacion = hrs_(r.fecha_realizado, ts);
  if (b.decision === 'devolver') { r.estado = 'En curso'; r.fecha_estado = ts; r.fecha_aplazada = ''; }
  var limAntes = b.decision === 'aplazar' ? cambiarFechaLimite_(r.id, r.fecha_aplazada) : '';
  writeSeg_(f.row, r);
  syncEstadoAlerta_(r);
  log_(who, nueva, r, antes, nueva, com + (b.decision === 'aplazar' ? ' · Fecha límite: ' + limAntes + ' → ' + r.fecha_aplazada : ''));
  if (b.decision === 'aprobar') slack_(':white_check_mark: *' + r.id + ' aprobado* por Rebold (' + who.usuario + '). El ORI se recalcula.' + link_(r.id));
  if (b.decision === 'observar') slack_(':white_check_mark: *' + r.id + ' aprobado con observación* por Rebold (' + who.usuario + '). Suma al ORI y queda en seguimiento.\n> ' + corta_(com) + link_(r.id));
  return { rec: r };
}
/** Rebold corrige el texto de una devolución o de una respuesta de apoyo. El texto anterior queda en el log. */
function editarComentario_(who, b) {
  if (who.role !== 'rebold') throw new Error('Solo Rebold puede editar sus comentarios.');
  var com = String(b.comentario || '').trim();
  if (!com) throw new Error('El comentario no puede quedar vacío.');
  var f = findSeg_(b.id), r = f.rec;
  if (['Devuelto', 'Apoyo en gestión', 'Aplazamiento aceptado', 'Aprobado con observación'].indexOf(String(r.validacion)) < 0) throw new Error('Solo se editan comentarios de ajustes devueltos, con apoyo respondido, aplazados o aprobados con observación.');
  var antes = String(r.comentario_validacion || '');
  if (antes.trim() === com) throw new Error('El texto es igual al actual.');
  r.comentario_validacion = com;
  writeSeg_(f.row, r);
  log_(who, 'Edición de comentario', r, antes, com, com);
  return { rec: r };
}
/**
 * Comentario de seguimiento de Rebold sobre un ajuste abierto (en curso, pendiente o con apoyo).
 * No cambia estado ni ORI. Vive en Log_Cambios como "Comentario de Rebold"; el último por ajuste
 * (con sus ediciones) se muestra destacado en el dashboard y en el resumen semanal.
 */
function comentar_(who, b) {
  if (who.role !== 'rebold') throw new Error('Solo Rebold puede comentar.');
  var com = String(b.comentario || '').trim();
  if (!com) throw new Error('El comentario no puede quedar vacío.');
  var r = findSeg_(b.id).rec;
  if (r.estado === 'Descartado' || r.validacion === 'Aprobado' || r.validacion === 'Cierre ratificado') throw new Error('Este ajuste ya está cerrado.');
  log_(who, 'Comentario de Rebold', r, r.estado, r.estado, com);
  return { rec: r };
}
/** Corrige el último comentario de seguimiento de Rebold. El texto anterior queda en el log. */
function editarNota_(who, b) {
  if (who.role !== 'rebold') throw new Error('Solo Rebold puede editar sus comentarios.');
  var com = String(b.comentario || '').trim();
  if (!com) throw new Error('El comentario no puede quedar vacío.');
  var r = findSeg_(b.id).rec, nota = notas_()[r.id];
  if (!nota) throw new Error('Este ajuste no tiene comentario de seguimiento para editar.');
  if (nota.texto.trim() === com) throw new Error('El texto es igual al actual.');
  log_(who, 'Edición de comentario de seguimiento', r, nota.texto, com, com);
  return { rec: r };
}
/** Último comentario de seguimiento de Rebold por ajuste, aplicando sus ediciones posteriores. */
function notas_(log) {
  log = log || rows_(ss_().getSheetByName(SH_LOG), LOG_COLS);
  var out = {};
  log.forEach(function (l) {
    var id = String(l.id).trim();
    if (l.accion === 'Comentario de Rebold') out[id] = { texto: String(l.comentario || ''), ts: String(l.ts), usuario: String(l.usuario), editado: '' };
    else if (l.accion === 'Edición de comentario de seguimiento' && out[id]) { out[id].texto = String(l.despues || l.comentario || ''); out[id].editado = String(l.ts); }
  });
  return out;
}
function alta_(who, x) {
  if (who.role !== 'rebold') throw new Error('Solo Rebold sube hallazgos.');
  if (!x.titulo || !x.criterio || !x.fecha_limite) throw new Error('Faltan descripción, criterio o fecha límite.');
  var ss = ss_(), al = ss.getSheetByName(SH_ALERTAS), ts = now_();
  var ind = String(x.criterio).split('-')[0];
  var id = fmtId_(maxId_() + 1); // se calcula antes de agregar la fila nueva
  al.appendRow([Utilities.formatDate(new Date(), TZ, 'yyyy-MM'), 'D1', ind, x.tipo || 'Alerta', x.prioridad || 'Media',
    x.titulo, x.impacto || '', x.responsable || 'Zelva', ts, x.fecha_limite, 'Pendiente', id]);
  var r = {
    id: id, criterio: x.criterio, horizonte: x.horizonte || horizonte_(x.tipo, x.fecha_limite),
    delta: Math.max(0, Math.min(5, Number(x.delta) || 0)), fecha_alta: ts, estado: 'Pendiente', comentario: '', fecha_estado: '',
    fecha_realizado: '', validacion: 'Sin enviar', validado_por: '', fecha_validacion: '', comentario_validacion: '',
    horas_resolucion: '', horas_validacion: ''
  };
  ss.getSheetByName(SH_SEG).appendRow(SEG_COLS.map(function (k) { return r[k]; }));
  log_(who, 'Alta de hallazgo', r, '', 'Pendiente', x.titulo);
  slack_('*D1 · Rebold Audit* — nuevo hallazgo *' + id + '* (' + (x.tipo || 'Alerta') + ', límite ' + x.fecha_limite + ')\n' + corta_(x.titulo) + link_(id));
  return { rec: r };
}
/** Mantiene la columna Estado de Alertas_QuickWins_Acciones alineada con el seguimiento. */
function syncEstadoAlerta_(r) {
  var k = r.estado === 'Aplazado' && r.validacion === 'Aplazamiento aceptado' ? 'Aplazado'
    : aprobado_(r.validacion) ? 'Completado'
    : r.validacion === 'Cierre ratificado' ? 'Descartado'
      : r.estado === 'Pendiente' ? 'Pendiente' : 'En curso';
  var al = ss_().getSheetByName(SH_ALERTAS), ids = al.getRange(2, COL_ID, al.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) if (String(ids[i][0]) === r.id) { al.getRange(i + 2, 11).setValue(k); return; }
}

/* ---------------- Lectura ---------------- */
function readAll_() {
  var ss = ss_();
  var ind = values_(ss.getSheetByName('Indicadores')).filter(function (r) { return CORTOS[String(r[0]).trim()]; }).map(function (r) {
    var id = String(r[0]).trim();
    return { id: id, nombre: String(r[1]).trim(), corto: CORTOS[id], mide: String(r[2]).trim(), hub: String(r[3]).trim() };
  });
  var crit = values_(ss.getSheetByName('Criterios')).slice(1).filter(function (r) { return r[0]; }).map(function (r) {
    return { id: String(r[0]).trim(), ind: String(r[1]).trim(), nombre: String(r[2]).trim(), evalua: String(r[3]).trim(), peso: Number(r[4]) };
  });
  var rub = {};
  values_(ss.getSheetByName('Rubrica_Scoring')).forEach(function (r) {
    if (/^(AES|CES|UXCS|AIS)-\d/.test(String(r[0]))) rub[String(r[0]).trim()] = r.slice(3, 8).map(function (x) { return String(x || '').trim(); });
  });
  // Línea base: último mes de Mediciones_Mensuales; por criterio, la fila con la fecha de carga más reciente.
  var med = values_(ss.getSheetByName('Mediciones_Mensuales')).slice(1).filter(function (r) { return r[0] && r[3] && r[5] !== ''; });
  var mes = med.reduce(function (m, r) { var k = ym_(r[0]); return k > m ? k : m; }, '');
  var base = {}, evid = {}, fechaBase = '';
  med.filter(function (r) { return ym_(r[0]) === mes; })
    .sort(function (a, b) { return iso_(a[9]) < iso_(b[9]) ? -1 : 1; })
    .forEach(function (r) {
      var id = String(r[3]).trim();
      base[id] = Number(String(r[5]).replace(',', '.'));
      evid[id] = { evidencia: String(r[6] || ''), fuente: String(r[7] || ''), responsable: String(r[8] || '') };
      var fc = iso_(r[9]); if (fc > fechaBase) fechaBase = fc;
    });
  // Hallazgos = Alertas (descripción) + Seguimiento (estado)
  var seg = {};
  // Si un ID aparece varias veces, manda la primera fila (la misma que actualizan las acciones);
  // los campos vacíos se completan con las filas repetidas.
  rows_(ss.getSheetByName(SH_SEG), SEG_COLS).forEach(function (r) {
    var id = String(r.id).trim(); r.id = id;
    if (!seg[id]) { seg[id] = r; return; }
    SEG_COLS.forEach(function (k) { if (seg[id][k] === '' || seg[id][k] === null) seg[id][k] = r[k]; });
  });
  var recs = [];
  var al = ss.getSheetByName(SH_ALERTAS);
  if (al.getLastRow() > 1) al.getRange(2, 1, al.getLastRow() - 1, COL_ID).getValues().forEach(function (r) {
    var id = String(r[COL_ID - 1]); if (!r[0] || !seg[id]) return;
    recs.push(Object.assign({}, seg[id], {
      mes: ym_(r[0]), indicador: String(r[2]).trim(), tipo: String(r[3]), prioridad: String(r[4]), titulo: String(r[5]),
      impacto: String(r[6]), responsable: String(r[7]), fecha_limite: dateOnly_(r[9]), delta: Number(seg[id].delta) || 0
    }));
  });
  var log = rows_(ss.getSheetByName(SH_LOG), LOG_COLS).map(function (l) { delete l.snapshot; return l; });
  var notas = notas_(log);
  recs.forEach(function (r) { r.nota_rebold = notas[r.id] || null; });
  return {
    cliente: 'D1', agencia: 'Zelva', inicio_plan: INICIO_PLAN, corte: now_(), mes_base: mes,
    fecha_base: fechaBase || (mes ? mes + '-28' : INICIO_PLAN),
    indicadores: ind, criterios: crit, rubrica: rub, base: base, evidencia: evid, recomendaciones: recs, log: log
  };
}
function alerta_(id) {
  var al = ss_().getSheetByName(SH_ALERTAS), v = al.getRange(2, 1, al.getLastRow() - 1, COL_ID).getValues();
  for (var i = 0; i < v.length; i++) if (String(v[i][COL_ID - 1]) === id) return { indicador: v[i][2], tipo: v[i][3], descripcion: String(v[i][5]), responsable: String(v[i][7]) };
  return { indicador: '', tipo: '', descripcion: '', responsable: '' };
}
function values_(sh) { return sh ? sh.getDataRange().getValues() : []; }
function rows_(sh, cols) {
  if (!sh || sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, cols.length).getValues().filter(function (r) { return r[0] !== ''; }).map(function (r) {
    var o = {}; cols.forEach(function (k, i) { o[k] = r[i] instanceof Date ? iso_(r[i]) : r[i]; }); return o;
  });
}
function findSeg_(id) {
  var sh = ss_().getSheetByName(SH_SEG);
  var vals = sh.getRange(2, 1, Math.max(1, sh.getLastRow() - 1), SEG_COLS.length).getValues();
  for (var i = 0; i < vals.length; i++) if (String(vals[i][0]) === String(id)) {
    var o = {}; SEG_COLS.forEach(function (k, j) { o[k] = vals[i][j] instanceof Date ? iso_(vals[i][j]) : vals[i][j]; });
    return { row: i + 2, rec: o };
  }
  throw new Error('No existe el hallazgo ' + id);
}
function asegurarColumnasSeg_() {
  var sh = ss_().getSheetByName(SH_SEG), c = sh.getRange(1, SEG_COLS.length);
  if (c.getValue() !== SEG_COLS[SEG_COLS.length - 1]) c.setValue(SEG_COLS[SEG_COLS.length - 1]).setFontWeight('bold');
}
function writeSeg_(row, r) {
  ss_().getSheetByName(SH_SEG).getRange(row, 1, 1, SEG_COLS.length).setValues([SEG_COLS.map(function (k) { return r[k]; })]);
}

/* ---------------- Log + respaldo ---------------- */
function log_(who, accion, rec, antes, despues, comentario) {
  var row = [now_(), who.usuario || who.role, { zelva: 'Zelva', rebold: 'Rebold', d1: 'D1', lectura: 'Lectura' }[who.role] || who.role,
    accion, rec.id, antes, despues, comentario || '', JSON.stringify(rec)];
  ss_().getSheetByName(SH_LOG).appendRow(row);
  try {
    var id = PropertiesService.getScriptProperties().getProperty('LOG_BACKUP_ID');
    if (id) SpreadsheetApp.openById(id).getSheetByName(SH_LOG).appendRow(row);
  } catch (e) { console.error('Respaldo del log falló: ' + e); }
}

/* ---------------- Slack ---------------- */
function slack_(text) {
  var p = PropertiesService.getScriptProperties();
  var token = p.getProperty('SLACK_BOT_TOKEN'), hook = p.getProperty('SLACK_WEBHOOK_URL'), to = p.getProperty('SLACK_REBOLD_ID');
  try {
    if (token && to) {
      var res = UrlFetchApp.fetch('https://slack.com/api/chat.postMessage', {
        method: 'post', contentType: 'application/json; charset=utf-8', muteHttpExceptions: true,
        headers: { Authorization: 'Bearer ' + token }, payload: JSON.stringify({ channel: to, text: text, unfurl_links: false })
      });
      return JSON.parse(res.getContentText()).ok === true;
    }
    if (hook) { UrlFetchApp.fetch(hook, { method: 'post', contentType: 'application/json', payload: JSON.stringify({ text: text }), muteHttpExceptions: true }); return true; }
  } catch (e) { console.error('Slack falló: ' + e); }
  return false;
}
function link_(id) {
  var u = PropertiesService.getScriptProperties().getProperty('DASHBOARD_URL');
  return u ? '\n<' + u + '?rec=' + id + '|Abrir en el cuadro de mando>' : '';
}
/**
 * Borra de Seguimiento las filas repetidas de un mismo ID, conservando la primera.
 * Solo borra una repetición si nunca tuvo movimiento (Pendiente, Sin enviar, sin fecha de estado).
 * Si la fila que se conserva tiene criterio, horizonte o delta vacíos, los toma de la repetición antes de borrarla.
 */
function limpiarDuplicadosSeguimiento() {
  var sh = ss_().getSheetByName(SH_SEG), last = sh.getLastRow();
  if (last < 2) return;
  var vals = sh.getRange(2, 1, last - 1, SEG_COLS.length).getValues();
  var ix = {}; SEG_COLS.forEach(function (k, j) { ix[k] = j; });
  var primera = {}, borrar = [], conservadas = [];
  vals.forEach(function (r, i) {
    var id = String(r[0]).trim(); if (!id) return;
    if (primera[id] === undefined) { primera[id] = i; return; }
    var sinMovimiento = String(r[ix.estado]) === 'Pendiente' && String(r[ix.validacion]) === 'Sin enviar' && !r[ix.fecha_estado];
    if (!sinMovimiento) { conservadas.push(id); return; }
    var keep = vals[primera[id]];
    ['criterio', 'horizonte', 'delta'].forEach(function (k) {
      if (keep[ix[k]] === '' || keep[ix[k]] === null) { keep[ix[k]] = r[ix[k]]; sh.getRange(primera[id] + 2, ix[k] + 1).setValue(r[ix[k]]); }
    });
    borrar.push(i + 2);
  });
  borrar.reverse().forEach(function (row) { sh.deleteRow(row); });
  if (borrar.length) log_({ usuario: 'Rebold', role: 'rebold' }, 'Limpieza de duplicados', { id: '—' }, '', borrar.length + ' filas', 'Filas repetidas sin movimiento borradas de Seguimiento');
  Logger.log('Filas repetidas borradas: ' + borrar.length + (conservadas.length ? ' · repetidas CON movimiento, revisar a mano: ' + conservadas.join(', ') : ''));
}
/** Prueba manual: envía un mensaje de prueba a Slack. */
function probarSlack() { Logger.log(slack_('Prueba del cuadro de mando D1 · Rebold Audit') ? 'Slack OK' : 'Slack NO configurado o falló'); }

/* ---------------- Acuerdos de UX con D1 (Diagnóstico UX · noviembre 2026) ---------------- */
// Fuente: reunión de diagnóstico UX con el equipo de D1 y slide 14 (plan técnico de Core Web Vitals).
// Fechas límite propuestas por Rebold; se pueden ajustar en Alertas_QuickWins_Acciones.
var ACUERDOS_UX = [
  { k: 'UX01', ind: 'UXCS', crit: 'UXCS-1', tipo: 'Proceso en curso', prio: 'Alta', hor: 'Mediano plazo', lim: '2026-12-18', resp: 'D1 (UX)',
    desc: 'Revisar a nivel técnico los tiempos de carga del sitio: hoy el 56% de los clics de Meta no llega a cargar la página.',
    imp: 'Más clics pagos convertidos en sesiones reales (meta: subir del 44% de clics que cargan).' },
  { k: 'UX02', ind: 'UXCS', crit: 'UXCS-2', tipo: 'Quick Win', prio: 'Media', hor: 'Quick win', lim: '2026-11-27', resp: 'D1 (UX)',
    desc: 'Reducir el tamaño del banner principal del home e incluir creatividades de las categorías con mayor distribución y venta.',
    imp: 'Los productos suben a la primera pantalla; la promo pasa a una franja que no empuja el catálogo.' },
  { k: 'UX03', ind: 'UXCS', crit: 'UXCS-2', tipo: 'Quick Win', prio: 'Alta', hor: 'Quick win', lim: '2026-11-27', resp: 'D1 (UX)',
    desc: 'Justo debajo del banner del home, mostrar la categoría más vendida para que se vea en el primer pantallazo apenas carga la página.',
    imp: 'Precio y "Agregar" sin scroll (hoy el primer "Agregar" está a 1.191 px).' },
  { k: 'UX04', ind: 'UXCS', crit: 'UXCS-2', tipo: 'Quick Win', prio: 'Media', hor: 'Quick win', lim: '2026-11-27', resp: 'D1 (UX)',
    desc: 'Incluir banners que resalten el concepto de ahorro de D1, coherentes con la tienda física, la esencia de marca y el e-commerce.',
    imp: 'El ahorro, la razón de ir a D1, se ve en el sitio (hoy 462 productos de Extraordinarios sin precio anterior ni vigencia).' },
  { k: 'UX05', ind: 'UXCS', crit: 'UXCS-3', tipo: 'Proceso en curso', prio: 'Alta', hor: 'Mediano plazo', lim: '2026-12-11', resp: 'D1 (UX)',
    desc: 'Revisar la carga de los botones "Agregar": hoy tardan entre 6,8 y 10,2 s en quedar disponibles.',
    imp: 'Más visitas que agregan al carrito (hoy 3%).' },
  { k: 'UX06', ind: 'UXCS', crit: 'UXCS-3', tipo: 'Quick Win', prio: 'Alta', hor: 'Quick win', lim: '2026-11-27', resp: 'D1 (UX)',
    desc: 'Cambiar el texto de los botones "Finalizar compra" por "Continuar" o "Siguiente", y dejar "Finalizar compra" solo cuando ya estén cargados los datos del usuario y el pago.',
    imp: 'Menos pasos percibidos y menos pérdida entre carrito y minicarrito (hoy −47%).' },
  { k: 'UX07', ind: 'UXCS', crit: 'UXCS-3', tipo: 'Proceso en curso', prio: 'Media', hor: 'Mediano plazo', lim: '2026-12-11', resp: 'D1 (UX)',
    desc: 'Confirmar y seguir validando los ajustes del buscador: tolerar sinónimos y errores de escritura, y nunca dejar "sin resultados"; si el producto no está en stock, sugerir similares.',
    imp: 'La visita con más intención de compra encuentra el producto (medir en GA4 búsquedas sin resultado).' },
  { k: 'UX08', ind: 'UXCS', crit: 'UXCS-4', tipo: 'Quick Win', prio: 'Media', hor: 'Quick win', lim: '2026-11-27', resp: 'D1 (UX)',
    desc: 'Mostrar siempre las categorías del home en una fila horizontal, para evitar tanto scroll vertical en móvil.',
    imp: 'Menos scroll y menos carga en la primera pantalla.' },
  { k: 'UX09', ind: 'CES', crit: 'CES-2', tipo: 'Proceso en curso', prio: 'Media', hor: 'Mediano plazo', lim: '2026-12-11', resp: 'D1 + Zelva',
    desc: 'Aprovechar la landing "Aprovecha nuestros precios bajos ahora" para campañas con direccionamiento directo a esas promociones y fortalecer los productos con descuento.',
    imp: 'La pauta aterriza en la oferta que promete el anuncio.' },
  { k: 'UX10', ind: 'UXCS', crit: 'UXCS-4', tipo: 'Proceso en curso', prio: 'Media', hor: 'Mediano plazo', lim: '2026-12-11', resp: 'D1 (UX)',
    desc: 'Incentivar la descarga de la app desde el sitio web con un banner fijo y discreto ("Abrir en la app"), nunca una ventana que tape la página.',
    imp: 'La app convierte 1,7 veces más (2,61% vs 1,5%); pasar 10% del tráfico web a la app ≈ +4% pedidos.' },
  { k: 'UX11', ind: 'UXCS', crit: 'UXCS-3', tipo: 'Proceso en curso', prio: 'Media', hor: 'Mediano plazo', lim: '2026-12-11', resp: 'D1 (UX)',
    desc: 'Cuando se agregue un producto desde el sitio en móvil, invitar a terminar la compra en la app con un enlace que abra la app en el mismo carrito.',
    imp: 'Impulsa la descarga de la app y que la compra termine donde más convierte.' },
  { k: 'UX12', ind: 'UXCS', crit: 'UXCS-1', tipo: 'Proceso en curso', prio: 'Alta', hor: 'Mediano plazo', lim: '2026-12-18', resp: 'D1 (Tech)',
    desc: 'LCP (3,5 s → ≤ 2,5 s): banner principal en WebP o AVIF con prioridad alta; sin carga diferida en la primera pantalla; CSS y fuente críticos primero y el resto después.',
    imp: 'El contenido principal carga antes; seguimiento semanal en PageSpeed Insights (usuarios reales, 28 días).' },
  { k: 'UX13', ind: 'UXCS', crit: 'UXCS-1', tipo: 'Proceso en curso', prio: 'Alta', hor: 'Mediano plazo', lim: '2026-12-18', resp: 'D1 (Tech)',
    desc: 'INP (397 → ≤ 200 ms, prioridad 1): cargar primero el carrito y el botón "Agregar"; diferir píxeles, chat y etiquetas de terceros; responder al toque al instante y que el servidor confirme después.',
    imp: 'El "Agregar" responde al toque; métricas web-vitals en GA4 por página.' },
  { k: 'UX14', ind: 'UXCS', crit: 'UXCS-4', tipo: 'Proceso en curso', prio: 'Media', hor: 'Mediano plazo', lim: '2026-12-18', resp: 'D1 (Tech)',
    desc: 'CLS (0,14 → ≤ 0,1): reservar alto y ancho para imágenes y banners; que nada empuje el contenido ya cargado; fuentes con métricas ajustadas al reemplazo.',
    imp: 'La página no se mueve mientras carga y el usuario no toca lo que no quería.' },
  { k: 'UX15', ind: 'UXCS', crit: 'UXCS-1', tipo: 'Proceso en curso', prio: 'Alta', hor: 'Mediano plazo', lim: '2026-12-18', resp: 'D1 (Tech)',
    desc: 'TTFB (1,3 s → ≤ 0,8 s): servir home y categorías desde caché en CDN; caché de catálogo y precios por zona; eliminar redirecciones de dominios viejos (domicilios.tiendasd1.com).',
    imp: 'El servidor responde antes de que empiece a cargar la página.' }
];
var MARCA_UX = '[ACUERDO UX D1] ';

/**
 * Carga los acuerdos de UX en Alertas_QuickWins_Acciones (con ID) y en Seguimiento (criterio, horizonte, delta).
 * Se puede ejecutar más de una vez: no duplica los que ya estén cargados.
 */
function cargarAcuerdosUX() {
  var ss = ss_(), al = ss.getSheetByName(SH_ALERTAS), seg = ss.getSheetByName(SH_SEG);
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    var last = al.getLastRow();
    var vals = last > 1 ? al.getRange(2, 1, last - 1, COL_ID).getValues() : [];
    var ya = {}; vals.forEach(function (v) { var m = String(v[5]).match(/^\[ACUERDO UX D1\] (UX\d\d)/); if (m) ya[m[1]] = true; });
    var segIds = seg.getLastRow() > 1 ? seg.getRange(2, 1, seg.getLastRow() - 1, 1).getValues().map(function (v) { return String(v[0]); }) : [];
    var max = vals.map(function (v) { return String(v[COL_ID - 1]); }).concat(segIds)
      .reduce(function (m, id) { return Math.max(m, idNum_(id)); }, 0);
    var ts = now_(), mes = Utilities.formatDate(new Date(), TZ, 'yyyy-MM'), n = 0;
    ACUERDOS_UX.forEach(function (a) {
      if (ya[a.k]) return;
      var id = fmtId_(++max);
      var desc = MARCA_UX + a.k + ' · ' + a.desc;
      al.appendRow([mes, 'D1', a.ind, a.tipo, a.prio, desc, a.imp, a.resp, ts, a.lim, 'Pendiente', id]);
      var rec = {
        id: id, criterio: a.crit, horizonte: a.hor, delta: deltaDef_(a.prio, 'Pendiente', desc), fecha_alta: ts, estado: 'Pendiente',
        comentario: '', fecha_estado: '', fecha_realizado: '', validacion: 'Sin enviar', validado_por: '', fecha_validacion: '',
        comentario_validacion: '', horas_resolucion: '', horas_validacion: ''
      };
      seg.appendRow(SEG_COLS.map(function (k) { return rec[k]; }));
      log_({ usuario: 'Rebold', role: 'rebold' }, 'Alta de hallazgo', rec, '', 'Pendiente', 'Acuerdo UX con D1 · ' + a.tipo + ' · ' + a.prio);
      n++;
    });
    Logger.log('Acuerdos de UX cargados: ' + n + (n < ACUERDOS_UX.length ? ' (' + (ACUERDOS_UX.length - n) + ' ya estaban)' : ''));
  } finally { lock.releaseLock(); }
}

/* ---------------- Resumen semanal por correo ---------------- */
/**
 * Envía el resumen semanal a RESUMEN_DESTINATARIOS (propiedad del script, correos separados por coma).
 * Lo ejecuta el disparador de los lunes 10:00 (ver instalarResumenSemanal).
 */
function resumenSemanal() { return enviarResumen_(false); }
/** Envía el mismo resumen solo a quien ejecuta la función, para revisarlo antes de activarlo. */
function probarResumen() { return enviarResumen_(true); }
/** Lista los disparadores de ESTA cuenta y quién está ejecutando. Los de otras cuentas no se ven aquí. */
function revisarDisparadores() {
  Logger.log('Cuenta actual: ' + Session.getEffectiveUser().getEmail());
  var t = ScriptApp.getProjectTriggers();
  Logger.log('Disparadores de esta cuenta: ' + t.length);
  t.forEach(function (x) { Logger.log(' - ' + x.getHandlerFunction() + ' · ' + x.getEventType()); });
}
/** Crea (o recrea) el disparador semanal: lunes entre 10:00 y 10:15, hora de Bogotá. */
function instalarResumenSemanal() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'resumenSemanal') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('resumenSemanal').timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(10).nearMinute(0).inTimezone(TZ).create();
  Logger.log('Disparador creado: resumenSemanal, lunes 10:00 (' + TZ + ').');
}
/** Quita el disparador semanal. */
function desactivarResumenSemanal() {
  var n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'resumenSemanal') { ScriptApp.deleteTrigger(t); n++; } });
  Logger.log('Disparadores eliminados: ' + n);
}

function enviarResumen_(soloYo) {
  var p = PropertiesService.getScriptProperties();
  var to = soloYo ? Session.getEffectiveUser().getEmail() : String(p.getProperty('RESUMEN_DESTINATARIOS') || '').replace(/\s/g, '');
  if (!to) throw new Error('Falta la propiedad RESUMEN_DESTINATARIOS (correos separados por coma).');
  sync_();
  var d = readAll_(), r = armarResumen_(d);
  var opts = { to: to, subject: r.asunto, htmlBody: r.html, name: 'Rebold · D1 Audit' };
  var reply = p.getProperty('RESUMEN_RESPONDER_A'); if (reply) opts.replyTo = reply;
  var desde = Session.getEffectiveUser().getEmail() || '(cuenta sin correo visible)';
  MailApp.sendEmail(opts);
  if (!soloYo) log_({ usuario: 'Sistema', role: 'rebold' }, 'Resumen semanal enviado', { id: '—' }, 'desde ' + desde, to.split(',').length + ' destinatarios', r.asunto + ' · para: ' + to);
  Logger.log((soloYo ? 'Prueba enviada a ' : 'Resumen enviado a ') + to + ' · desde ' + desde + ' · cupo restante hoy: ' + MailApp.getRemainingDailyQuota());
}

/** Calcula el ORI como el dashboard (promedio simple de criterios, redondeo a 1 decimal). */
function oriResumen_(d, conPendientes) {
  var sc = {}; Object.keys(d.base).forEach(function (k) { sc[k] = Number(d.base[k]); });
  d.recomendaciones.forEach(function (r) {
    if (sc[r.criterio] === undefined || r.estado !== 'Realizado') return;
    var ok = aprobado_(r.validacion) && String(r.fecha_validacion) > String(d.fecha_base);
    if (ok || (conPendientes && r.validacion === 'Pendiente validación')) sc[r.criterio] = Math.min(10, sc[r.criterio] + (Number(r.delta) || 0));
  });
  var inds = ['AES', 'CES', 'UXCS', 'AIS'], vals = [];
  inds.forEach(function (i) {
    var v = Object.keys(sc).filter(function (k) { return k.indexOf(i + '-') === 0; }).map(function (k) { return sc[k]; });
    if (v.length) vals.push(Math.round(v.reduce(function (a, b) { return a + b; }, 0) / v.length * 100 + 1e-9) / 10);
  });
  return vals.length ? Math.round(vals.reduce(function (a, b) { return a + b; }, 0) / vals.length * 10 + 1e-9) / 10 : null;
}

function armarResumen_(d) {
  var hoy = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  var en7 = Utilities.formatDate(new Date(Date.now() + 7 * 864e5), TZ, 'yyyy-MM-dd');
  var hace7 = Utilities.formatDate(new Date(Date.now() - 7 * 864e5), TZ, "yyyy-MM-dd'T'HH:mm:ss");
  var dias = function (a, b) { return Math.round((new Date(b + 'T12:00:00') - new Date(String(a).slice(0, 10) + 'T12:00:00')) / 864e5); };
  var R = d.recomendaciones.filter(function (r) { return r.estado !== 'Descartado' && !cerrado_(r); });
  var obs = function (f) { return d.recomendaciones.filter(function (r) { return f(r) && r.validacion === 'Aprobado con observación'; }).sort(function (a, b) { return String(a.fecha_validacion).localeCompare(String(b.fecha_validacion)); }); };
  var esZelva = function (r) { return puedeReportar_('zelva', r.responsable); };
  var esD1 = function (r) { return puedeReportar_('d1', r.responsable); };
  var sinCerrar = function (r) { return ['Realizado', 'No se pudo realizar'].indexOf(r.estado) < 0; };
  var prio = function (a, b) { return (a.prioridad === 'Alta' ? 0 : 1) - (b.prioridad === 'Alta' ? 0 : 1) || String(a.fecha_limite).localeCompare(String(b.fecha_limite)); };

  var zVenc = R.filter(function (r) { return esZelva(r) && sinCerrar(r) && r.fecha_limite && r.fecha_limite < hoy; }).sort(prio);
  var zSemana = R.filter(function (r) { return esZelva(r) && sinCerrar(r) && r.fecha_limite >= hoy && r.fecha_limite <= en7; }).sort(prio);
  var devueltos = function (f) { return R.filter(function (r) { return f(r) && r.validacion === 'Devuelto'; }).sort(prio); };
  var apoyos = function (f) { return R.filter(function (r) { return f(r) && r.validacion === 'Apoyo en gestión'; }).sort(prio); };
  var notas = function (f) { return R.filter(function (r) { return f(r) && r.nota_rebold && (r.nota_rebold.editado || r.nota_rebold.ts) >= hace7; }).sort(prio); };
  var nuevos = d.recomendaciones.filter(function (r) { return String(r.fecha_alta) >= hace7; }).sort(prio);
  var rValidar = R.filter(function (r) { return r.estado === 'Realizado' && r.validacion === 'Pendiente validación'; })
    .sort(function (a, b) { return String(a.fecha_estado).localeCompare(String(b.fecha_estado)); });
  var rApoyo = R.filter(function (r) { return r.estado !== 'Realizado' && r.validacion === 'Pendiente validación'; })
    .sort(function (a, b) { return String(a.fecha_estado).localeCompare(String(b.fecha_estado)); });
  var d1Venc = R.filter(function (r) { return esD1(r) && sinCerrar(r) && r.fecha_limite && r.fecha_limite < hoy; }).sort(prio);
  var d1Semana = R.filter(function (r) { return esD1(r) && sinCerrar(r) && r.fecha_limite >= hoy && r.fecha_limite <= en7; }).sort(prio);
  var vencidosTot = R.filter(function (r) { return sinCerrar(r) && r.fecha_limite && r.fecha_limite < hoy; }).length;

  var oriHoy = oriResumen_(d, false), oriPot = oriResumen_(d, true), oriBase = oriResumen_({ base: d.base, recomendaciones: [], fecha_base: d.fecha_base }, false);
  var aprob = d.recomendaciones.filter(function (r) { return aprobado_(r.validacion); }).length;
  var url = PropertiesService.getScriptProperties().getProperty('DASHBOARD_URL') || '';
  var fmt = function (n) { return n == null ? '–' : String(n).replace('.', ','); };
  var fd = function (s) { if (!s) return '–'; var p = String(s).slice(0, 10).split('-'); return p[2] + '/' + p[1]; };

  var C = { ink: '#1a1a1a', dim: '#6b6b70', line: '#e6e6ea', accent: '#CD2B54', ok: '#2e9e63', warn: '#c98a0b', bg: '#f6f6f8' };
  var link = function (r) { return url ? '<a href="' + url + '?rec=' + r.id + '" style="color:' + C.accent + ';text-decoration:none;font-weight:600">' + r.id + '</a>' : '<b>' + r.id + '</b>'; };
  var MAX = 12;
  var tabla = function (rows, cols) {
    if (!rows.length) return '<p style="margin:6px 0 14px;color:' + C.dim + ';font-size:13px">Nada pendiente aquí. ✓</p>';
    var h = '<table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:13px;margin:6px 0 4px">';
    rows.slice(0, MAX).forEach(function (r) {
      h += '<tr><td style="padding:7px 8px 7px 0;border-bottom:1px solid ' + C.line + ';vertical-align:top;white-space:nowrap">' + link(r) + '</td>' +
        '<td style="padding:7px 8px;border-bottom:1px solid ' + C.line + ';vertical-align:top;color:' + C.ink + '">' + esc_(corte_(r.titulo, 160)) +
        '<div style="color:' + C.dim + ';font-size:12px;margin-top:2px">' + cols(r) + '</div></td></tr>';
    });
    h += '</table>';
    if (rows.length > MAX) h += '<p style="margin:0 0 14px;font-size:12px;color:' + C.dim + '">y ' + (rows.length - MAX) + ' más en el cuadro de mando.</p>';
    return h;
  };
  var h3 = function (t, n, color) { return '<h3 style="margin:18px 0 2px;font-size:14px;color:' + C.ink + '">' + t + ' <span style="display:inline-block;min-width:20px;padding:0 7px;border-radius:10px;background:' + (color || C.accent) + ';color:#fff;font-size:12px;text-align:center">' + n + '</span></h3>'; };
  var h2 = function (t, s) { return '<h2 style="margin:28px 0 0;padding-top:16px;border-top:2px solid ' + C.ink + ';font-size:17px;text-transform:uppercase;letter-spacing:.03em;color:' + C.ink + '">' + t + '</h2><p style="margin:4px 0 0;color:' + C.dim + ';font-size:13px">' + s + '</p>'; };

  var quien = function (r) { return esD1(r) && !esZelva(r) ? 'D1' : esZelva(r) && !esD1(r) ? 'Zelva' : 'Zelva/D1'; };
  // Bloque de un equipo: vencidos, vencen esta semana, devueltos, apoyos respondidos y comentarios de Rebold.
  var apl = function (f) { return R.filter(function (r) { return f(r) && r.estado === 'Aplazado' && r.validacion === 'Aplazamiento aceptado'; }).sort(prio); };
  var equipo = function (titulo, sub, f, venc, semana) {
    var dv = devueltos(f), ap = apoyos(f), nt = notas(f);
    return h2(titulo, sub) +
      h3('Fecha límite cumplida, sin cerrar', venc.length) +
      tabla(venc, function (r) { return r.indicador + ' · ' + r.prioridad + ' · límite ' + fd(r.fecha_limite) + ' (' + dias(r.fecha_limite, hoy) + ' días) · ' + r.estado; }) +
      h3('Vencen esta semana', semana.length, C.warn) +
      tabla(semana, function (r) { return r.indicador + ' · ' + r.prioridad + ' · límite ' + fd(r.fecha_limite) + ' · ' + r.estado; }) +
      h3('Devueltos por Rebold para completar', dv.length, C.warn) +
      tabla(dv, function (r) { return 'Rebold: ' + esc_(corte_(r.comentario_validacion, 180)); }) +
      h3('Pedidos de apoyo ya respondidos por Rebold', ap.length, C.ok) +
      tabla(ap, function (r) { return 'Respuesta: ' + esc_(corte_(r.comentario_validacion, 180)); }) +
      h3('Comentarios de Rebold sobre ajustes en curso', nt.length, C.ok) +
      tabla(nt, function (r) { return r.estado + ' · Rebold: ' + esc_(corte_(r.nota_rebold.texto, 200)); }) +
      h3('Aplazados', apl(f).length, C.dim) +
      tabla(apl(f), function (r) { return 'Nueva fecha ' + fd(r.fecha_limite) + ' · ' + esc_(corte_(r.comentario_validacion || r.comentario, 180)); }) +
      h3('Aprobados con observación (ya suman al ORI, en seguimiento)', obs(f).length, C.ok) +
      tabla(obs(f), function (r) { return 'Aprobado ' + fd(r.fecha_validacion) + ' · Observación: ' + esc_(corte_(r.comentario_validacion, 180)); });
  };
  var html = '<div style="font-family:Arial,Helvetica,sans-serif;max-width:680px;margin:0 auto;color:' + C.ink + '">' +
    '<div style="background:#000;color:#fff;padding:18px 22px;border-radius:10px 10px 0 0"><div style="font-size:12px;letter-spacing:.12em;color:#E04A70;font-weight:700">D1 · REBOLD AUDIT</div>' +
    '<div style="font-size:20px;font-weight:700;margin-top:4px">Resumen semanal de ajustes</div><div style="font-size:12px;color:#a6a6a8;margin-top:2px">Corte: ' + fd(hoy) + '/' + hoy.slice(0, 4) + '</div></div>' +
    '<div style="background:' + C.bg + ';padding:18px 22px;border-radius:0 0 10px 10px">' +
    '<p style="margin:0 0 14px;font-size:14px;line-height:1.5">Hola equipo, este es el resumen de la semana: lo que falta de cada lado para seguir moviendo el ORI. Si algo necesita apoyo, márquenlo como <b>Necesita apoyo</b> en el cuadro de mando o respondan este correo.</p>' +
    '<table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;text-align:center"><tr>' +
    kpi_('ORI validado', fmt(oriHoy), 'base ' + fmt(oriBase), C) + kpi_('Potencial', fmt(oriPot), 'si se aprueba lo pendiente', C) +
    kpi_('Aprobados', aprob, 'de ' + (aprob + R.length) + ' activos', C) + kpi_('Vencidos', vencidosTot, 'sin cerrar', C) +
    '</tr></table>' +

    equipo('Lo que falta de Zelva', 'Ajustes en plataformas y pixelación.', esZelva, zVenc, zSemana) +
    equipo('Lo que falta de D1', 'Sitio web, app, UX y accesos a cargo del equipo de D1.', esD1, d1Venc, d1Semana) +

    h2('Lo que falta de Rebold', 'Validaciones y respuestas que nos corresponden.') +
    h3('Realizados esperando nuestra validación', rValidar.length) +
    tabla(rValidar, function (r) { return quien(r) + ' reportó ' + fd(r.fecha_estado) + ' · esperando ' + dias(r.fecha_estado, hoy) + ' días · ' + esc_(corte_(r.comentario, 140)); }) +
    h3('Pedidos de apoyo, aplazamientos o cierres sin responder', rApoyo.length) +
    tabla(rApoyo, function (r) { return r.estado + (r.estado === 'Aplazado' && r.fecha_aplazada ? ' al ' + fd(r.fecha_aplazada) : '') + ' · ' + fd(r.fecha_estado) + ' · ' + quien(r) + ': ' + esc_(corte_(r.comentario, 140)); }) +

    h2('Hallazgos nuevos', 'Registrados en la última semana.') +
    h3('Nuevos', nuevos.length, C.dim) +
    tabla(nuevos, function (r) { return r.tipo + ' · ' + r.indicador + ' · límite ' + fd(r.fecha_limite) + ' · ' + esc_(r.responsable); }) +

    (url ? '<p style="margin:24px 0 6px;text-align:center"><a href="' + url + '" style="display:inline-block;background:' + C.accent + ';color:#fff;text-decoration:none;padding:11px 20px;border-radius:8px;font-weight:700;font-size:14px">Abrir el cuadro de mando</a></p>' : '') +
    '<p style="margin:16px 0 0;font-size:11px;color:' + C.dim + ';text-align:center">Resumen automático de los lunes · Rebold · A Post Digital Marketing &amp; Communication Company</p>' +
    '</div></div>';
  var asunto = 'D1 · Rebold Audit · Resumen semanal ' + fd(hoy) + ' · ORI ' + fmt(oriHoy) + ' · ' + (zVenc.length + d1Venc.length) + ' vencidos · ' + rValidar.length + ' por validar';
  return { asunto: asunto, html: html };
}
function kpi_(l, v, s, C) {
  return '<td style="width:25%;padding:4px"><div style="background:#fff;border:1px solid ' + C.line + ';border-radius:8px;padding:10px 6px">' +
    '<div style="font-size:11px;color:' + C.dim + '">' + l + '</div><div style="font-size:22px;font-weight:700;margin:2px 0">' + v + '</div>' +
    '<div style="font-size:11px;color:' + C.dim + '">' + s + '</div></div></td>';
}
function corte_(t, n) { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : t; }
function esc_(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

/* ---------------- Utilidades ---------------- */
function corta_(t) { t = String(t || ''); return t.length > 220 ? t.slice(0, 217) + '…' : t; }
function now_() { return Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd'T'HH:mm:ss"); }
function iso_(v) {
  if (!v) return '';
  if (v instanceof Date) return Utilities.formatDate(v, TZ, "yyyy-MM-dd'T'HH:mm:ss");
  return String(v);
}
function dateOnly_(v) {
  if (!v) return '';
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  return String(v).slice(0, 10);
}
function ym_(v) { return v instanceof Date ? Utilities.formatDate(v, TZ, 'yyyy-MM') : String(v).slice(0, 7); }
function hrs_(a, b) {
  var da = new Date(String(a).replace(' ', 'T')), db = new Date(String(b).replace(' ', 'T'));
  return Math.round((db - da) / 36e5 * 10) / 10;
}

