const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const pgSessionFabrica = require('connect-pg-simple');
const PDFDocument = require('pdfkit');
const ExcelJS = require('exceljs');
const { db, pool, transaction } = require('./db');

const MODULOS = ['ordenes', 'detalle_compra', 'facturacion', 'catalogos'];

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verificarPassword(password, almacenado) {
  const [salt, hash] = almacenado.split(':');
  const hashIntento = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(hashIntento, 'hex'));
}

async function asegurarUsuarioAdmin() {
  const { c } = await db.prepare('SELECT COUNT(*) c FROM usuarios').get();
  if (Number(c) > 0) return;

  const PASSWORD_INICIAL = 'admin123';
  const admin = await db.prepare(
    'INSERT INTO usuarios (usuario, password_hash, es_admin) VALUES (?, ?, 1)'
  ).run('admin', hashPassword(PASSWORD_INICIAL));

  for (const modulo of MODULOS) {
    await db.prepare(
      'INSERT INTO permisos (usuario_id, modulo, puede_ver, puede_editar, puede_borrar) VALUES (?, ?, 1, 1, 1)'
    ).run(admin.lastInsertRowid, modulo);
  }

  console.log('----------------------------------------------------------');
  console.log('Usuario administrador creado. usuario: admin / password: admin123');
  console.log('Cambia esta contraseña desde Usuarios en cuanto inicies sesion.');
  console.log('----------------------------------------------------------');
}
asegurarUsuarioAdmin().catch((e) => console.error('No se pudo verificar/crear el usuario administrador:', e));

const app = express();
app.set('trust proxy', 1);

const PgSession = pgSessionFabrica(session);
// Sin maxAge, la cookie es "de sesion": el navegador la borra al cerrarse por completo, asi
// que volver a abrirlo siempre pide usuario y contrasena. El limite de 75 min de inactividad
// con el navegador abierto lo sigue manejando el cierre de sesion automatico en el cliente.
app.use(session({
  store: new PgSession({ pool, tableName: 'session', ttl: 60 * 60 * 24 }),
  secret: process.env.SESSION_SECRET || 'crm-on-secreto-de-desarrollo-cambia-esto',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
  },
}));
app.use(express.json());
app.use(express.text({ type: 'text/csv', limit: '10mb' }));
app.use(express.raw({ type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Envuelve un route handler asincrono para que sus errores lleguen al middleware de errores
// de Express en vez de quedar como una promesa rechazada sin manejar.
const ar = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function requireAuth(req, res, next) {
  if (!req.session.usuarioId) return res.status(401).json({ error: 'No autenticado' });
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session.usuarioId) return res.status(401).json({ error: 'No autenticado' });
  if (!req.session.esAdmin) return res.status(403).json({ error: 'Requiere permisos de administrador' });
  next();
}

function requirePermiso(modulo, accion) {
  const columna = { ver: 'puede_ver', editar: 'puede_editar', borrar: 'puede_borrar' }[accion];
  return ar(async (req, res, next) => {
    if (!req.session.usuarioId) return res.status(401).json({ error: 'No autenticado' });
    if (req.session.esAdmin) return next();

    const permiso = await db.prepare(
      `SELECT ${columna} AS permitido FROM permisos WHERE usuario_id = ? AND modulo = ?`
    ).get(req.session.usuarioId, modulo);

    if (!permiso || !permiso.permitido) {
      return res.status(403).json({ error: 'No tienes permiso para esta accion' });
    }
    next();
  });
}

async function permisosDe(usuarioId, esAdmin) {
  if (esAdmin) {
    return Object.fromEntries(MODULOS.map((m) => [m, { ver: true, editar: true, borrar: true }]));
  }
  const filas = await db.prepare('SELECT * FROM permisos WHERE usuario_id = ?').all(usuarioId);
  return Object.fromEntries(MODULOS.map((m) => {
    const fila = filas.find((f) => f.modulo === m);
    return [m, {
      ver: Boolean(fila?.puede_ver),
      editar: Boolean(fila?.puede_editar),
      borrar: Boolean(fila?.puede_borrar),
    }];
  }));
}

async function guardarPermisos(usuarioId, permisos) {
  for (const modulo of MODULOS) {
    const p = (permisos && permisos[modulo]) || {};
    await db.prepare(`
      INSERT INTO permisos (usuario_id, modulo, puede_ver, puede_editar, puede_borrar)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(usuario_id, modulo) DO UPDATE SET
        puede_ver = excluded.puede_ver, puede_editar = excluded.puede_editar, puede_borrar = excluded.puede_borrar
    `).run(usuarioId, modulo, p.ver ? 1 : 0, p.editar ? 1 : 0, p.borrar ? 1 : 0);
  }
}

// ---------- Alcance por usuario (Cotizador privado) ----------
// Contactos, Destinos, Negocios y Cotizaciones son privados: cada usuario ve/edita solo lo
// que el mismo creo. Un administrador (es_admin) ve y puede editar todo, sin restriccion.
// Productos/Categorias/Lineas/Marcas/Etapas/Actividades/Ordenes siguen siendo compartidos.
function esDueno(fila, req) {
  return Boolean(req.session.esAdmin) || fila.usuario_id === req.session.usuarioId;
}

// Verifica que un id referenciado (contacto_id, destino_id, negocio_id) pertenezca al usuario
// en sesion (o exista libremente si es admin). id null/undefined siempre se permite.
async function referenciaPropia(tabla, columnaId, id, req) {
  if (!id) return true;
  if (req.session.esAdmin) return true;
  const fila = await db.prepare(`SELECT usuario_id FROM ${tabla} WHERE ${columnaId} = ?`).get(id);
  return Boolean(fila) && fila.usuario_id === req.session.usuarioId;
}

// ---------- Autenticacion ----------

// Bloqueo temporal por intentos fallidos de login (por nombre de usuario). En memoria: en
// un despliegue serverless (varias instancias/invocaciones) no es un conteo perfectamente
// centralizado, pero sigue sirviendo como freno basico contra fuerza bruta.
const intentosLogin = new Map();
const MAX_INTENTOS_LOGIN = 5;
const BLOQUEO_LOGIN_MS = 60 * 60 * 1000; // 60 minutos

app.post('/api/login', ar(async (req, res) => {
  const { usuario, password } = req.body;
  if (!usuario || !password) return res.status(400).json({ error: 'Usuario y password son requeridos' });

  const nombreUsuario = usuario.trim();
  let estado = intentosLogin.get(nombreUsuario);

  if (estado && estado.bloqueadoHasta) {
    if (estado.bloqueadoHasta > Date.now()) {
      const minutos = Math.ceil((estado.bloqueadoHasta - Date.now()) / 60000);
      return res.status(429).json({ error: `Demasiados intentos fallidos. Intenta de nuevo en ${minutos} minuto(s).` });
    }
    intentosLogin.delete(nombreUsuario);
    estado = undefined;
  }

  const u = await db.prepare('SELECT * FROM usuarios WHERE usuario = ?').get(nombreUsuario);
  if (!u || !verificarPassword(password, u.password_hash)) {
    const intentos = (estado ? estado.intentos : 0) + 1;
    if (intentos >= MAX_INTENTOS_LOGIN) {
      intentosLogin.set(nombreUsuario, { intentos, bloqueadoHasta: Date.now() + BLOQUEO_LOGIN_MS });
      return res.status(429).json({ error: 'Demasiados intentos fallidos. Intenta de nuevo en 60 minutos.' });
    }
    intentosLogin.set(nombreUsuario, { intentos, bloqueadoHasta: null });
    return res.status(401).json({ error: 'Usuario o password incorrectos' });
  }

  intentosLogin.delete(nombreUsuario);
  req.session.usuarioId = u.id_usuario;
  req.session.usuario = u.usuario;
  req.session.esAdmin = Boolean(u.es_admin);

  res.json({ id_usuario: u.id_usuario, usuario: u.usuario, esAdmin: Boolean(u.es_admin) });
}));

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.status(204).end());
});

app.get('/api/me', ar(async (req, res) => {
  if (!req.session.usuarioId) return res.status(401).json({ error: 'No autenticado' });
  res.json({
    id_usuario: req.session.usuarioId,
    usuario: req.session.usuario,
    esAdmin: req.session.esAdmin,
    permisos: await permisosDe(req.session.usuarioId, req.session.esAdmin),
  });
}));

// ---------- Almacenamiento de la base de datos (solo admin) ----------

// Limite de "database size" del plan Free de Supabase: al superarlo el proyecto entra
// en modo de solo lectura. Si el proyecto cambia de plan, actualizar este valor.
const LIMITE_BYTES_ALMACENAMIENTO_BD = 500 * 1024 * 1024;

app.get('/api/sistema/almacenamiento', requireAdmin, ar(async (req, res) => {
  const fila = await db.prepare('SELECT sum(pg_database_size(datname))::bigint AS bytes FROM pg_database').get();
  res.json({
    bytesUsados: Number(fila.bytes || 0),
    bytesLimite: LIMITE_BYTES_ALMACENAMIENTO_BD,
    plan: 'Free',
  });
}));

// ---------- Administracion de usuarios (solo admin) ----------

app.get('/api/usuarios', requireAdmin, ar(async (req, res) => {
  const usuarios = await db.prepare('SELECT id_usuario, usuario, es_admin, creado_en FROM usuarios ORDER BY usuario').all();
  res.json(await Promise.all(usuarios.map(async (u) => ({
    ...u,
    es_admin: Boolean(u.es_admin),
    permisos: await permisosDe(u.id_usuario, u.es_admin),
  }))));
}));

app.post('/api/usuarios', requireAdmin, ar(async (req, res) => {
  const { usuario, password, esAdmin, permisos } = req.body;
  const nombreUsuario = quitarAcentos((usuario || '').trim());
  if (!nombreUsuario) return res.status(400).json({ errores: ['usuario es requerido'] });
  if (!password || password.length < 4) {
    return res.status(400).json({ errores: ['password debe tener al menos 4 caracteres'] });
  }

  let info;
  try {
    info = await db.prepare('INSERT INTO usuarios (usuario, password_hash, es_admin) VALUES (?, ?, ?)')
      .run(nombreUsuario, hashPassword(password), esAdmin ? 1 : 0);
  } catch (e) {
    return res.status(400).json({ errores: ['Ese usuario ya existe'] });
  }

  await guardarPermisos(info.lastInsertRowid, permisos);
  res.status(201).json({ id_usuario: info.lastInsertRowid, usuario: nombreUsuario });
}));

app.put('/api/usuarios/:id', requireAdmin, ar(async (req, res) => {
  const existente = await db.prepare('SELECT * FROM usuarios WHERE id_usuario = ?').get(req.params.id);
  if (!existente) return res.status(404).json({ error: 'Usuario no encontrado' });

  const { password, esAdmin, permisos } = req.body;

  if (password) {
    if (password.length < 4) return res.status(400).json({ errores: ['password debe tener al menos 4 caracteres'] });
    await db.prepare('UPDATE usuarios SET password_hash = ? WHERE id_usuario = ?').run(hashPassword(password), req.params.id);
  }
  if (esAdmin !== undefined) {
    await db.prepare('UPDATE usuarios SET es_admin = ? WHERE id_usuario = ?').run(esAdmin ? 1 : 0, req.params.id);
  }
  if (permisos !== undefined) {
    await guardarPermisos(req.params.id, permisos);
  }

  res.status(204).end();
}));

app.delete('/api/usuarios/:id', requireAdmin, ar(async (req, res) => {
  if (Number(req.params.id) === req.session.usuarioId) {
    return res.status(400).json({ error: 'No puedes borrar tu propio usuario' });
  }
  const info = await db.prepare('DELETE FROM usuarios WHERE id_usuario = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Usuario no encontrado' });
  res.status(204).end();
}));

// ---------- Representantes (Cotizaciones) ----------
// Alta/edicion/borrado solo para administradores; la lista (GET) es visible para cualquier
// usuario con acceso a catalogos, ya que se usa para elegir el Representante en Cotizaciones.

app.get('/api/representantes', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  res.json(await db.prepare('SELECT * FROM representantes ORDER BY representante').all());
}));

app.post('/api/representantes', requireAdmin, ar(async (req, res) => {
  const representante = quitarAcentos((req.body.representante || '').trim());
  if (!representante) return res.status(400).json({ errores: ['representante es requerido'] });

  // La firma es texto libre para el pie de las cotizaciones (nombre, puesto, contacto,
  // empresa, direccion en las lineas que el representante decida): no se le quitan acentos,
  // a diferencia del resto de los catalogos, porque va impresa tal cual en un documento oficial.
  const info = await db.prepare(`
    INSERT INTO representantes (representante, correo_electronico, celular, firma) VALUES (?, ?, ?, ?)
  `).run(
    representante,
    (req.body.correo_electronico || '').trim() || null,
    (req.body.celular || '').trim() || null,
    (req.body.firma || '').trim() || null
  );
  res.status(201).json(await db.prepare('SELECT * FROM representantes WHERE id_representante = ?').get(info.lastInsertRowid));
}));

app.put('/api/representantes/:id', requireAdmin, ar(async (req, res) => {
  const existente = await db.prepare('SELECT * FROM representantes WHERE id_representante = ?').get(req.params.id);
  if (!existente) return res.status(404).json({ error: 'Representante no encontrado' });

  const representante = quitarAcentos((req.body.representante || '').trim());
  if (!representante) return res.status(400).json({ errores: ['representante es requerido'] });

  await db.prepare(`
    UPDATE representantes SET representante = ?, correo_electronico = ?, celular = ?, firma = ? WHERE id_representante = ?
  `).run(
    representante,
    (req.body.correo_electronico || '').trim() || null,
    (req.body.celular || '').trim() || null,
    (req.body.firma || '').trim() || null,
    req.params.id
  );
  res.json(await db.prepare('SELECT * FROM representantes WHERE id_representante = ?').get(req.params.id));
}));

app.delete('/api/representantes/:id', requireAdmin, ar(async (req, res) => {
  const info = await db.prepare('DELETE FROM representantes WHERE id_representante = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Representante no encontrado' });
  res.status(204).end();
}));

function numeroOpcional(valor) {
  if (valor === undefined || valor === null || valor === '') return null;
  const n = Number(valor);
  return Number.isNaN(n) ? undefined : n;
}

function enteroOpcional(valor) {
  if (valor === undefined || valor === null || valor === '') return null;
  const n = Number(valor);
  return Number.isInteger(n) ? n : undefined;
}

function textoOpcional(valor, maxLen) {
  if (valor === undefined || valor === null) return null;
  const limpio = String(valor).trim();
  if (limpio === '') return null;
  return limpio.length <= maxLen ? limpio : undefined;
}

const MAPA_ACENTOS = {
  á: 'a', é: 'e', í: 'i', ó: 'o', ú: 'u', ü: 'u',
  Á: 'A', É: 'E', Í: 'I', Ó: 'O', Ú: 'U', Ü: 'U',
};

// Quita acentos de las vocales (deja la vocal simple); no toca otras letras (ej. la ñ).
function quitarAcentos(valor) {
  if (typeof valor !== 'string') return valor;
  return valor.replace(/[áéíóúüÁÉÍÓÚÜ]/g, (c) => MAPA_ACENTOS[c]);
}

// Usado solo para COMPARAR nombres de Hotel/Local (nunca para decidir como se guardan): acentos,
// mayusculas, puntuacion y notas entre parentesis (ej. "(almacen de mtto)") no deberian impedir
// reconocer el mismo hotel que ya esta en el catalogo.
function normalizarNombreDestino(texto) {
  return quitarAcentos(String(texto || ''))
    .toUpperCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^A-Z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function trigramasDeTexto(texto) {
  const t = `  ${texto} `;
  const set = new Set();
  for (let i = 0; i < t.length - 2; i++) set.add(t.slice(i, i + 3));
  return set;
}

// Similitud de Dice sobre trigramas de caracteres (0 a 1). Sin dependencias externas: alcanza
// para detectar typos/variantes de acentuacion de un MISMO nombre, pero deliberadamente NO
// confunde nombres que solo comparten marca + ciudad pero son sucursales distintas (ver el umbral
// 0.85 en obtenerOCrearDestino: calibrado contra el catalogo real, "Hilton Los Cabos" vs "Hilton
// Beach Los Cabos" -que son 2 hoteles reales distintos- da 0.79, por debajo del umbral).
function similitudTrigramas(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const ta = trigramasDeTexto(a);
  const tb = trigramasDeTexto(b);
  let interseccion = 0;
  for (const tri of ta) if (tb.has(tri)) interseccion++;
  return (2 * interseccion) / (ta.size + tb.size);
}

// El catalogo de Contactos mezcla nombre y telefono en el mismo campo de texto libre "nombre" (ej.
// "Fulano Perez 5512345678"), asi que comparar nombres de contacto significa separar ambas cosas
// primero: confirmado que esta misma automatizacion ya habia creado 2 contactos distintos para la
// misma persona (mismo nombre y telefono, solo con distinto formato: "Nombre 5512345678" vs.
// "Nombre. Cel: 55 1234 5678") antes de este fix.
function normalizarNombreContacto(texto) {
  return quitarAcentos(String(texto || ''))
    .toUpperCase()
    .replace(/\b(CEL(ULAR)?|TEL(EFONO)?|EXT(ENSION)?|OFICINA|WHATSAPP|WSP)\b\.?:?/g, ' ')
    .replace(/[\d+().\-]{5,}/g, ' ')
    .replace(/[^A-Z ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Ultimos 10 digitos (ignora codigo de pais/variaciones de formato) o null si no trae suficientes
// digitos como para ser un telefono.
function extraerTelefonoContacto(texto) {
  const digitos = String(texto || '').replace(/\D/g, '');
  return digitos.length >= 10 ? digitos.slice(-10) : null;
}

// Cuenta cuantas ordenes usan un valor de catalogo, para bloquear el borrado con un
// mensaje claro en vez de dejar que falle en silencio por la restriccion de llave foranea.
async function contarOrdenesQueUsan(columna, id) {
  const fila = await db.prepare(`SELECT COUNT(*) c FROM ordenes WHERE ${columna} = ?`).get(id);
  return Number(fila.c);
}

async function contarProductosQueUsan(columna, id) {
  const fila = await db.prepare(`SELECT COUNT(*) c FROM productos WHERE ${columna} = ?`).get(id);
  return Number(fila.c);
}

async function contarNegociosQueUsan(columna, id) {
  const fila = await db.prepare(`SELECT COUNT(*) c FROM negocios WHERE ${columna} = ?`).get(id);
  return Number(fila.c);
}

// Genera un ID unico de 12 digitos (numerico, aleatorio, no incremental) para Negocios.
async function generarIdNegocio() {
  let id;
  do {
    id = Array.from({ length: 12 }, () => crypto.randomInt(0, 10)).join('');
  } while (await db.prepare('SELECT 1 FROM negocios WHERE id_negocio = ?').get(id));
  return id;
}

// Genera un ID unico de 12 digitos (numerico, aleatorio, no incremental) para Contactos.
// Es un campo adicional solo para identificar/mostrar al contacto: no reemplaza id_contacto,
// la llave interna que ya usan Negocios/Cotizaciones/Ordenes.
async function generarIdContacto() {
  let id;
  do {
    id = Array.from({ length: 12 }, () => crypto.randomInt(0, 10)).join('');
  } while (await db.prepare('SELECT 1 FROM contactos WHERE id_publico = ?').get(id));
  return id;
}

// Genera un ID unico de 6 digitos (numerico, aleatorio, no incremental) para Pendientes (Tareas).
async function generarIdPendiente() {
  let id;
  do {
    id = Array.from({ length: 6 }, () => crypto.randomInt(0, 10)).join('');
  } while (await db.prepare('SELECT 1 FROM pendientes WHERE id_pendiente = ?').get(id));
  return id;
}

// Resta dias a una fecha AAAA-MM-DD (aritmetica en UTC para no depender de la zona horaria
// del proceso de Node). Usada para calcular el periodo anterior en el resumen del panel.
function restarDiasIso(fechaIso, dias) {
  const [y, m, d] = fechaIso.split('-').map(Number);
  const fecha = new Date(Date.UTC(y, m - 1, d));
  fecha.setUTCDate(fecha.getUTCDate() - dias);
  return fecha.toISOString().slice(0, 10);
}

function diasEntre(desde, hasta) {
  const [y1, m1, d1] = desde.split('-').map(Number);
  const [y2, m2, d2] = hasta.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

// Genera un ID unico "COT-" + 12 digitos aleatorios para Cotizaciones.
async function generarIdCotizacion() {
  let id;
  do {
    id = 'COT-' + Array.from({ length: 12 }, () => crypto.randomInt(0, 10)).join('');
  } while (await db.prepare('SELECT 1 FROM cotizaciones WHERE id_cotizacion = ?').get(id));
  return id;
}

// Calculos de una cotizacion a partir de sus partidas:
// Total (por fila) = Cantidad * Precio Unitario
// Sub Total = suma de los totales de fila
// Descuento (monto) = Sub Total * (% Descuento / 100), o el importe fijo capturado si el
// descuento se aplica como monto (nunca mayor al Sub Total, para no generar un total negativo)
// El descuento se prorratea entre partidas gravables y no gravables (causa_impuesto), en
// proporcion a su peso en el Sub Total, antes de calcular el IVA solo sobre lo gravable.
// IVA = (Sub Total gravable - Descuento prorrateado a lo gravable) * 0.16
// Gran Total = (Sub Total - Descuento) + IVA
function calcularTotalesCotizacion(items, descuento) {
  const detalles = items.map((it) => ({
    monto: Number(it.cantidad) * Number(it.precio_unitario),
    gravable: it.causa_impuesto !== false,
  }));
  const subtotal = detalles.reduce((acc, d) => acc + d.monto, 0);
  const subtotalGravable = detalles.filter((d) => d.gravable).reduce((acc, d) => acc + d.monto, 0);

  const tipo = (descuento && descuento.tipo) === 'monto' ? 'monto' : 'porcentaje';
  const valor = Math.max(Number(descuento && descuento.valor) || 0, 0);
  const descuentoMonto = tipo === 'monto' ? Math.min(valor, subtotal) : subtotal * (valor / 100);

  const descuentoGravable = subtotal > 0 ? descuentoMonto * (subtotalGravable / subtotal) : 0;
  const iva = (subtotalGravable - descuentoGravable) * 0.16;

  const base = subtotal - descuentoMonto;
  const granTotal = base + iva;
  return { subtotal, descuentoMonto, iva, granTotal };
}

// Genera el siguiente ID con prefijo (Cat-00001, Lin-00001, M-00001), buscando el
// numero mas alto ya usado en la tabla y sumando 1 (no se guarda un contador aparte).
async function generarSiguienteIdConPrefijo(tabla, columnaId, prefijo) {
  const filas = await db.prepare(`SELECT ${columnaId} AS id FROM ${tabla}`).all();
  let maxNumero = 0;
  const patron = new RegExp(`^${prefijo}(\\d+)$`);
  for (const fila of filas) {
    const coincide = patron.exec(fila.id);
    if (coincide) maxNumero = Math.max(maxNumero, parseInt(coincide[1], 10));
  }
  return `${prefijo}${String(maxNumero + 1).padStart(5, '0')}`;
}

// Normaliza texto para comparar duplicados "casi iguales": sin acentos, minusculas,
// espacios repetidos colapsados y sin espacios al inicio/final.
function normalizarParaComparar(valor) {
  return quitarAcentos(String(valor || '').trim().toLowerCase()).replace(/\s+/g, ' ');
}

// Normaliza fechas a formato ISO (AAAA-MM-DD). Acepta DD/MM/AA o DD/MM/AAAA de entrada.
function normalizarFecha(valor) {
  if (typeof valor !== 'string') return valor;
  const texto = valor.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(texto)) return texto;

  const m = texto.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (!m) return texto;

  const dia = m[1].padStart(2, '0');
  const mes = m[2].padStart(2, '0');
  let anio = m[3];
  if (anio.length === 2) anio = (Number(anio) <= 69 ? '20' : '19') + anio;

  return `${anio}-${mes}-${dia}`;
}

// Parser CSV simple: soporta campos entre comillas con comas y comillas escapadas ("").
function parsearCSV(texto) {
  const filas = [];
  let fila = [];
  let campo = '';
  let dentroComillas = false;

  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];

    if (dentroComillas) {
      if (c === '"') {
        if (texto[i + 1] === '"') {
          campo += '"';
          i++;
        } else {
          dentroComillas = false;
        }
      } else {
        campo += c;
      }
      continue;
    }

    if (c === '"') {
      dentroComillas = true;
    } else if (c === ',') {
      fila.push(campo);
      campo = '';
    } else if (c === '\r') {
      // ignorar, \n maneja el salto de linea
    } else if (c === '\n') {
      fila.push(campo);
      filas.push(fila);
      fila = [];
      campo = '';
    } else {
      campo += c;
    }
  }

  if (campo !== '' || fila.length) {
    fila.push(campo);
    filas.push(fila);
  }

  return filas.filter((f) => !(f.length === 1 && f[0].trim() === ''));
}

function filasCsvAObjetos(filas) {
  if (!filas.length) return [];
  const encabezados = filas[0].map((h) => h.trim().toLowerCase());
  return filas.slice(1).map((fila) => {
    const obj = {};
    encabezados.forEach((h, idx) => {
      const valor = fila[idx] !== undefined ? fila[idx].trim() : '';
      obj[h] = quitarAcentos(valor);
    });
    return obj;
  });
}

// ---------- Destinos ----------
// Las empresas son un catalogo independiente (tabla empresas); destino_empresas
// solo guarda la relacion destino_id <-> empresa_id (3 tablas: Destinos, Empresas, Destino_Empresas).

async function obtenerOCrearEmpresa(nombre, fuente = db) {
  const limpio = quitarAcentos(String(nombre || '').trim());
  if (!limpio) return null;
  const existente = await fuente.prepare('SELECT id_empresa FROM empresas WHERE empresa = ?').get(limpio);
  if (existente) return existente.id_empresa;
  return (await fuente.prepare('INSERT INTO empresas (empresa) VALUES (?)').run(limpio)).lastInsertRowid;
}

// Mismo patron que obtenerOCrearEmpresa: usadas tanto por la carga masiva (CSV/Excel de NetSuite,
// ver procesarRegistrosOrdenes) como por /api/ordenes/:id/completar-direccion-envio (completar
// Hotel/Contacto/Entrega de una sola orden a partir de la "Direccion de envio" de NetSuite).
// opciones.fuzzy: SOLO lo usa /api/ordenes/:id/completar-direccion-envio (texto libre de
// "Direccion de envio" de NetSuite, propenso a typos/notas entre parentesis). La carga normal
// (CSV/Excel) sigue exigiendo coincidencia exacta - no cambiar ese comportamiento existente.
// usuarioId es obligatorio para la fila nueva (destinos.usuario_id es NOT NULL, igual que en el
// alta manual de POST /api/destinos) - sin el, el INSERT truena con "violates not-null constraint".
async function obtenerOCrearDestino(nombre, fuente = db, creados, opciones = {}, usuarioId = null) {
  const limpio = String(nombre || '').trim();
  if (!limpio) return null;
  const existente = await fuente.prepare('SELECT id_destino FROM destinos WHERE destino = ?').get(limpio);
  if (existente) return existente.id_destino;

  if (opciones.fuzzy) {
    const normalizadoBuscado = normalizarNombreDestino(limpio);
    const candidatos = await fuente.prepare('SELECT id_destino, destino FROM destinos').all();
    let mejor = null;
    let mejorPuntaje = 0;
    for (const c of candidatos) {
      const puntaje = similitudTrigramas(normalizadoBuscado, normalizarNombreDestino(c.destino));
      if (puntaje > mejorPuntaje) { mejorPuntaje = puntaje; mejor = c; }
    }
    // Umbral calibrado contra el catalogo real (ver similitudTrigramas): suficiente para typos
    // claros del MISMO nombre, no para confundir sucursales distintas de una misma marca.
    if (mejor && mejorPuntaje >= 0.85) return mejor.id_destino;
  }

  const info = await fuente.prepare('INSERT INTO destinos (destino, usuario_id) VALUES (?, ?)').run(limpio, usuarioId);
  if (creados) creados.add(limpio);
  return info.lastInsertRowid;
}

// usuarioId es obligatorio para la fila nueva (contactos.usuario_id es NOT NULL, igual que en el
// alta manual de POST /api/contactos) - sin el, el INSERT truena con "violates not-null constraint".
// opciones.fuzzy: SOLO lo usa /api/ordenes/:id/completar-direccion-envio. A diferencia de
// obtenerOCrearDestino, en modo fuzzy esta funcion NO crea un contacto nuevo cuando no encuentra
// nada parecido (decision explicita: para Hoteles/Local se prefiere crear tal cual venga de
// NetSuite, pero para Contactos se prefiere dejarlo pendiente de revision humana en vez de poblar
// el catalogo con mas variantes de la misma persona) - devuelve null y el que llama se encarga de
// avisar que quedo pendiente (ver completar-direccion-envio).
async function obtenerOCrearContacto(nombre, fuente = db, creados, usuarioId = null, opciones = {}) {
  const limpio = String(nombre || '').trim();
  if (!limpio) return null;
  const existente = await fuente.prepare('SELECT id_contacto FROM contactos WHERE nombre = ?').get(limpio);
  if (existente) return existente.id_contacto;

  if (opciones.fuzzy) {
    const nombreBuscado = normalizarNombreContacto(limpio);
    const telefonoBuscado = extraerTelefonoContacto(limpio);
    const candidatos = await fuente.prepare('SELECT id_contacto, nombre FROM contactos').all();
    let mejor = null;
    let mejorPuntaje = 0;
    for (const c of candidatos) {
      const telefonoC = extraerTelefonoContacto(c.nombre);
      // Si ambos traen telefono y NO coinciden, se descarta aunque el nombre sea identico: muy
      // probable que sean 2 personas distintas con el mismo nombre comun (el telefono es la unica
      // senal confiable para distinguirlas, ya que el catalogo no separa nombre de cuenta/hotel).
      if (telefonoBuscado && telefonoC && telefonoBuscado !== telefonoC) continue;
      const puntaje = similitudTrigramas(nombreBuscado, normalizarNombreContacto(c.nombre));
      if (puntaje > mejorPuntaje) { mejorPuntaje = puntaje; mejor = c; }
    }
    if (mejor && mejorPuntaje >= 0.85) return mejor.id_contacto;
    return null;
  }

  const info = await fuente.prepare("INSERT INTO contactos (id_publico, nombre, usuario_id, creado_en) VALUES (?, ?, ?, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))").run(await generarIdContacto(), limpio, usuarioId);
  if (creados) creados.add(limpio);
  return info.lastInsertRowid;
}

async function obtenerOCrearEstadoEntrega(nombre, fuente = db, creados) {
  const limpio = String(nombre || '').trim();
  if (!limpio) return null;
  const existente = await fuente.prepare('SELECT id_estado_entrega FROM estados_entrega WHERE estado_entrega = ?').get(limpio);
  if (existente) return existente.id_estado_entrega;
  const info = await fuente.prepare('INSERT INTO estados_entrega (estado_entrega) VALUES (?)').run(limpio);
  if (creados) creados.add(limpio);
  return info.lastInsertRowid;
}

async function empresasDeDestino(destinoId) {
  const filas = await db.prepare(`
    SELECT e.empresa FROM destino_empresas de
    JOIN empresas e ON e.id_empresa = de.empresa_id
    WHERE de.destino_id = ?
    ORDER BY de.id
  `).all(destinoId);
  return filas.map((r) => r.empresa);
}

async function destinoConEmpresas(id) {
  const d = await db.prepare('SELECT * FROM destinos WHERE id_destino = ?').get(id);
  if (!d) return null;
  const [empresas, grupos, cadenas] = await Promise.all([
    empresasDeDestino(id),
    gruposDeDestino(id),
    cadenasDeDestino(id),
  ]);
  return { ...d, empresas, grupos, cadenas };
}

// Version en lote de empresasDeDestino: una sola consulta para todos los destinos en vez de
// una por destino (evita N+1 viajes de red a la base de datos al listar).
async function empresasDeDestinosBatch(destinoIds) {
  const mapa = new Map();
  if (!destinoIds.length) return mapa;
  const filas = await db.prepare(`
    SELECT de.destino_id, e.empresa FROM destino_empresas de
    JOIN empresas e ON e.id_empresa = de.empresa_id
    WHERE de.destino_id = ANY(?)
    ORDER BY de.id
  `).all(destinoIds);
  for (const f of filas) {
    if (!mapa.has(f.destino_id)) mapa.set(f.destino_id, []);
    mapa.get(f.destino_id).push(f.empresa);
  }
  return mapa;
}

// Cuenta, para cada destino (hotel/local), cuantas cotizaciones/ordenes tiene y cuantas tareas
// estan asociadas (via la orden del destino; los negocios no referencian destino_id, asi que
// para destinos las tareas solo se derivan por ese camino, a diferencia de los contactos).
async function conteosAsociadosDestinosBatch(destinoIds) {
  const vacio = new Map();
  if (!destinoIds.length) return { cotizaciones: vacio, ordenes: vacio, tareas: vacio, contactos: vacio };

  const [cotizaciones, ordenes, tareas, contactos] = await Promise.all([
    db.prepare('SELECT destino_id, COUNT(*) c FROM cotizaciones WHERE destino_id = ANY(?) GROUP BY destino_id').all(destinoIds),
    db.prepare('SELECT destino_id, COUNT(*) c FROM ordenes WHERE destino_id = ANY(?) GROUP BY destino_id').all(destinoIds),
    db.prepare(`
      SELECT o.destino_id, COUNT(*) c FROM pendientes p
      JOIN ordenes o ON o.id = p.orden_id
      WHERE o.destino_id = ANY(?)
      GROUP BY o.destino_id
    `).all(destinoIds),
    db.prepare('SELECT destino_id, COUNT(*) c FROM contacto_destinos WHERE destino_id = ANY(?) GROUP BY destino_id').all(destinoIds),
  ]);

  const aMapa = (filas) => new Map(filas.map((f) => [f.destino_id, Number(f.c)]));
  return { cotizaciones: aMapa(cotizaciones), ordenes: aMapa(ordenes), tareas: aMapa(tareas), contactos: aMapa(contactos) };
}

async function reemplazarEmpresasDestino(destinoId, empresas) {
  await db.prepare('DELETE FROM destino_empresas WHERE destino_id = ?').run(destinoId);
  for (const empresa of empresas || []) {
    const empresaId = await obtenerOCrearEmpresa(empresa);
    if (empresaId) {
      await db.prepare('INSERT INTO destino_empresas (destino_id, empresa_id) VALUES (?, ?) ON CONFLICT (destino_id, empresa_id) DO NOTHING').run(destinoId, empresaId);
    }
  }
}

// Grupo y Cadena son catalogos independientes adicionales al de Plaza (tabla empresas), con el
// mismo patron de 3 tablas cada uno: Grupos/Destino_Grupos y Cadenas/Destino_Cadenas.
async function obtenerOCrearGrupo(nombre, fuente = db) {
  const limpio = quitarAcentos(String(nombre || '').trim());
  if (!limpio) return null;
  const existente = await fuente.prepare('SELECT id_grupo FROM grupos WHERE grupo = ?').get(limpio);
  if (existente) return existente.id_grupo;
  return (await fuente.prepare('INSERT INTO grupos (grupo) VALUES (?)').run(limpio)).lastInsertRowid;
}

async function gruposDeDestino(destinoId) {
  const filas = await db.prepare(`
    SELECT g.grupo FROM destino_grupos dg
    JOIN grupos g ON g.id_grupo = dg.grupo_id
    WHERE dg.destino_id = ?
    ORDER BY dg.id
  `).all(destinoId);
  return filas.map((r) => r.grupo);
}

async function gruposDeDestinosBatch(destinoIds) {
  const mapa = new Map();
  if (!destinoIds.length) return mapa;
  const filas = await db.prepare(`
    SELECT dg.destino_id, g.grupo FROM destino_grupos dg
    JOIN grupos g ON g.id_grupo = dg.grupo_id
    WHERE dg.destino_id = ANY(?)
    ORDER BY dg.id
  `).all(destinoIds);
  for (const f of filas) {
    if (!mapa.has(f.destino_id)) mapa.set(f.destino_id, []);
    mapa.get(f.destino_id).push(f.grupo);
  }
  return mapa;
}

async function reemplazarGruposDestino(destinoId, grupos) {
  await db.prepare('DELETE FROM destino_grupos WHERE destino_id = ?').run(destinoId);
  for (const grupo of grupos || []) {
    const grupoId = await obtenerOCrearGrupo(grupo);
    if (grupoId) {
      await db.prepare('INSERT INTO destino_grupos (destino_id, grupo_id) VALUES (?, ?) ON CONFLICT (destino_id, grupo_id) DO NOTHING').run(destinoId, grupoId);
    }
  }
}

async function obtenerOCrearCadena(nombre, fuente = db) {
  const limpio = quitarAcentos(String(nombre || '').trim());
  if (!limpio) return null;
  const existente = await fuente.prepare('SELECT id_cadena FROM cadenas WHERE cadena = ?').get(limpio);
  if (existente) return existente.id_cadena;
  return (await fuente.prepare('INSERT INTO cadenas (cadena) VALUES (?)').run(limpio)).lastInsertRowid;
}

async function cadenasDeDestino(destinoId) {
  const filas = await db.prepare(`
    SELECT c.cadena FROM destino_cadenas dc
    JOIN cadenas c ON c.id_cadena = dc.cadena_id
    WHERE dc.destino_id = ?
    ORDER BY dc.id
  `).all(destinoId);
  return filas.map((r) => r.cadena);
}

async function cadenasDeDestinosBatch(destinoIds) {
  const mapa = new Map();
  if (!destinoIds.length) return mapa;
  const filas = await db.prepare(`
    SELECT dc.destino_id, c.cadena FROM destino_cadenas dc
    JOIN cadenas c ON c.id_cadena = dc.cadena_id
    WHERE dc.destino_id = ANY(?)
    ORDER BY dc.id
  `).all(destinoIds);
  for (const f of filas) {
    if (!mapa.has(f.destino_id)) mapa.set(f.destino_id, []);
    mapa.get(f.destino_id).push(f.cadena);
  }
  return mapa;
}

async function reemplazarCadenasDestino(destinoId, cadenas) {
  await db.prepare('DELETE FROM destino_cadenas WHERE destino_id = ?').run(destinoId);
  for (const cadena of cadenas || []) {
    const cadenaId = await obtenerOCrearCadena(cadena);
    if (cadenaId) {
      await db.prepare('INSERT INTO destino_cadenas (destino_id, cadena_id) VALUES (?, ?) ON CONFLICT (destino_id, cadena_id) DO NOTHING').run(destinoId, cadenaId);
    }
  }
}

app.get('/api/destinos', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const destinos = req.session.esAdmin
    ? await db.prepare('SELECT * FROM destinos ORDER BY destino').all()
    : await db.prepare('SELECT * FROM destinos WHERE usuario_id = ? ORDER BY destino').all(req.session.usuarioId);
  const destinoIds = destinos.map((d) => d.id_destino);
  const [empresasPorDestino, gruposPorDestino, cadenasPorDestino, conteos] = await Promise.all([
    empresasDeDestinosBatch(destinoIds),
    gruposDeDestinosBatch(destinoIds),
    cadenasDeDestinosBatch(destinoIds),
    conteosAsociadosDestinosBatch(destinoIds),
  ]);
  res.json(destinos.map((d) => ({
    ...d,
    empresas: empresasPorDestino.get(d.id_destino) || [],
    grupos: gruposPorDestino.get(d.id_destino) || [],
    cadenas: cadenasPorDestino.get(d.id_destino) || [],
    cotizaciones_count: conteos.cotizaciones.get(d.id_destino) || 0,
    ordenes_count: conteos.ordenes.get(d.id_destino) || 0,
    tareas_count: conteos.tareas.get(d.id_destino) || 0,
    contactos_count: conteos.contactos.get(d.id_destino) || 0,
  })));
}));

// Un solo destino con sus conteos de asociados, para la pantalla de detalle (destino-detalle.html).
app.get('/api/destinos/:id', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const destino = await destinoConEmpresas(req.params.id);
  if (!destino || !esDueno(destino, req)) return res.status(404).json({ error: 'Hotel/local no encontrado' });
  const conteos = await conteosAsociadosDestinosBatch([destino.id_destino]);
  res.json({
    ...destino,
    cotizaciones_count: conteos.cotizaciones.get(destino.id_destino) || 0,
    ordenes_count: conteos.ordenes.get(destino.id_destino) || 0,
    tareas_count: conteos.tareas.get(destino.id_destino) || 0,
    contactos_count: conteos.contactos.get(destino.id_destino) || 0,
  });
}));

// Cotizaciones, ordenes, tareas y contactos asociados a un destino (hotel/local), para el
// detalle desde el catalogo de Hoteles/Locales. Igual que en Contactos, las tareas se derivan
// via la orden (los negocios no referencian destino_id).
app.get('/api/destinos/:id/asociados', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const destino = await db.prepare('SELECT * FROM destinos WHERE id_destino = ?').get(req.params.id);
  if (!destino || !esDueno(destino, req)) return res.status(404).json({ error: 'Hotel/local no encontrado' });

  const [cotizaciones, ordenes, tareas, contactos] = await Promise.all([
    db.prepare(`${SELECT_COTIZACIONES} WHERE q.id_cotizacion IN (SELECT cotizacion_id FROM cotizacion_destinos WHERE destino_id = ?) ORDER BY q.creado_en DESC`).all(req.params.id),
    db.prepare(`${SELECT_ORDENES} WHERE o.destino_id = ? ORDER BY o.creado_en DESC`).all(req.params.id),
    db.prepare(`
      SELECT DISTINCT p.* FROM pendientes p
      LEFT JOIN ordenes o ON o.id = p.orden_id
      WHERE o.destino_id = ? OR p.destino_id = ?
      ORDER BY p.creado_en DESC
    `).all(req.params.id, req.params.id),
    db.prepare(`
      SELECT c.id_contacto, c.nombre, c.apellido, c.correo_electronico FROM contacto_destinos cd
      JOIN contactos c ON c.id_contacto = cd.contacto_id
      WHERE cd.destino_id = ?
      ORDER BY c.nombre, c.apellido
    `).all(req.params.id),
  ]);

  const actividadesPorTarea = await actividadesDePendientesBatch(tareas.map((t) => t.id_pendiente));
  const tareasConActividades = tareas.map((t) => ({ ...t, actividades: actividadesPorTarea.get(t.id_pendiente) || [] }));

  res.json({ cotizaciones: cotizaciones.map(conEstatus), ordenes, tareas: tareasConActividades, contactos });
}));

// Asocia/desasocia un contacto existente a este destino, desde la pantalla de detalle del
// Hotel/Local (el mismo par contacto_destinos que se administra desde el lado de Contactos).
app.post('/api/destinos/:id/contactos', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const destino = await db.prepare('SELECT * FROM destinos WHERE id_destino = ?').get(req.params.id);
  if (!destino || !esDueno(destino, req)) return res.status(404).json({ error: 'Hotel/local no encontrado' });
  if (!(await referenciaPropia('contactos', 'id_contacto', req.body.contacto_id, req)) || !req.body.contacto_id) {
    return res.status(400).json({ errores: ['El contacto seleccionado no existe'] });
  }
  await db.prepare('INSERT INTO contacto_destinos (contacto_id, destino_id) VALUES (?, ?) ON CONFLICT (contacto_id, destino_id) DO NOTHING')
    .run(req.body.contacto_id, req.params.id);
  res.status(201).json({ ok: true });
}));

app.delete('/api/destinos/:id/contactos/:contactoId', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const destino = await db.prepare('SELECT * FROM destinos WHERE id_destino = ?').get(req.params.id);
  if (!destino || !esDueno(destino, req)) return res.status(404).json({ error: 'Hotel/local no encontrado' });
  await db.prepare('DELETE FROM contacto_destinos WHERE destino_id = ? AND contacto_id = ?').run(req.params.id, req.params.contactoId);
  res.status(204).end();
}));

// Catalogos independientes de Plaza (tabla empresas), Grupo y Cadena: se administran tanto desde
// su propia pantalla de catalogo (alta/edicion/borrado) como escribiendo nombres nuevos en el
// formulario de Destino (o con el "+" de alta rapida), que los crea/enlaza automaticamente.
// Cada uno tiene ademas su propia pantalla de detalle (plaza/grupo/cadena-detalle.html) con los
// hoteles/locales asociados y el acumulado de Cotizaciones/Ordenes/Tareas de todos ellos.
async function asociadosDeGrupoCatalogo(tablaJoin, columnaId, id) {
  const enGrupo = `SELECT destino_id FROM ${tablaJoin} WHERE ${columnaId} = ?`;
  const [destinos, cotizaciones, ordenes, tareas] = await Promise.all([
    db.prepare(`SELECT id_destino, destino FROM destinos WHERE id_destino IN (${enGrupo}) ORDER BY destino`).all(id),
    db.prepare(`${SELECT_COTIZACIONES} WHERE q.id_cotizacion IN (SELECT cotizacion_id FROM cotizacion_destinos WHERE destino_id IN (${enGrupo})) ORDER BY q.creado_en DESC`).all(id),
    db.prepare(`${SELECT_ORDENES} WHERE o.destino_id IN (${enGrupo}) ORDER BY o.creado_en DESC`).all(id),
    db.prepare(`
      SELECT DISTINCT p.* FROM pendientes p
      JOIN ordenes o ON o.id = p.orden_id
      WHERE o.destino_id IN (${enGrupo})
      ORDER BY p.creado_en DESC
    `).all(id),
  ]);
  return { destinos, cotizaciones: cotizaciones.map(conEstatus), ordenes, tareas };
}

app.get('/api/empresas', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const empresas = await db.prepare(`
    SELECT e.id_empresa, e.empresa, COUNT(de.id) AS destinos_asociados
    FROM empresas e
    LEFT JOIN destino_empresas de ON de.empresa_id = e.id_empresa
    GROUP BY e.id_empresa
    ORDER BY e.empresa
  `).all();
  res.json(empresas);
}));

app.post('/api/empresas', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const empresa = quitarAcentos((req.body.empresa || '').trim());
  if (!empresa) return res.status(400).json({ errores: ['empresa (plaza) es requerida'] });
  try {
    const info = await db.prepare('INSERT INTO empresas (empresa) VALUES (?)').run(empresa);
    res.status(201).json({ id_empresa: info.lastInsertRowid, empresa, destinos_asociados: 0 });
  } catch (e) {
    res.status(400).json({ errores: ['Esa plaza ya existe'] });
  }
}));

app.put('/api/empresas/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const empresa = quitarAcentos((req.body.empresa || '').trim());
  if (!empresa) return res.status(400).json({ errores: ['empresa (plaza) es requerida'] });
  try {
    const info = await db.prepare('UPDATE empresas SET empresa = ? WHERE id_empresa = ?').run(empresa, req.params.id);
    if (info.changes === 0) return res.status(404).json({ error: 'Plaza no encontrada' });
    res.json({ id_empresa: Number(req.params.id), empresa });
  } catch (e) {
    res.status(400).json({ errores: ['Esa plaza ya existe'] });
  }
}));

app.delete('/api/empresas/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const enUso = await db.prepare('SELECT COUNT(*) c FROM destino_empresas WHERE empresa_id = ?').get(req.params.id);
  if (Number(enUso.c) > 0) {
    return res.status(400).json({ errores: [`No se puede borrar: ${enUso.c} hotel(es)/local(es) usan esta plaza.`] });
  }
  const info = await db.prepare('DELETE FROM empresas WHERE id_empresa = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Plaza no encontrada' });
  res.status(204).end();
}));

app.get('/api/empresas/:id', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const plaza = await db.prepare('SELECT * FROM empresas WHERE id_empresa = ?').get(req.params.id);
  if (!plaza) return res.status(404).json({ error: 'Plaza no encontrada' });
  res.json(plaza);
}));

// Hoteles/locales asociados a esta plaza, y el acumulado de Cotizaciones/Ordenes/Tareas de todos
// ellos, para la pantalla de detalle (plaza-detalle.html).
app.get('/api/empresas/:id/asociados', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  res.json(await asociadosDeGrupoCatalogo('destino_empresas', 'empresa_id', req.params.id));
}));

// Asociar/desasociar hoteles/locales desde el lado de la Plaza (para completar la asociacion
// sin tener que ir uno por uno al formulario de cada Destino).
app.get('/api/empresas/:id/destinos', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const destinos = await db.prepare(`
    SELECT d.id_destino, d.destino FROM destino_empresas de
    JOIN destinos d ON d.id_destino = de.destino_id
    WHERE de.empresa_id = ?
    ORDER BY d.destino
  `).all(req.params.id);
  res.json(destinos);
}));

app.post('/api/empresas/:id/destinos', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  if (!req.body.destino_id) return res.status(400).json({ errores: ['destino_id es requerido'] });
  await db.prepare('INSERT INTO destino_empresas (destino_id, empresa_id) VALUES (?, ?) ON CONFLICT (destino_id, empresa_id) DO NOTHING')
    .run(req.body.destino_id, req.params.id);
  res.status(201).json({ ok: true });
}));

app.delete('/api/empresas/:id/destinos/:destinoId', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  await db.prepare('DELETE FROM destino_empresas WHERE empresa_id = ? AND destino_id = ?').run(req.params.id, req.params.destinoId);
  res.status(204).end();
}));

app.get('/api/grupos', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const grupos = await db.prepare(`
    SELECT g.id_grupo, g.grupo, COUNT(dg.id) AS destinos_asociados
    FROM grupos g
    LEFT JOIN destino_grupos dg ON dg.grupo_id = g.id_grupo
    GROUP BY g.id_grupo
    ORDER BY g.grupo
  `).all();
  res.json(grupos);
}));

app.post('/api/grupos', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const grupo = quitarAcentos((req.body.grupo || '').trim());
  if (!grupo) return res.status(400).json({ errores: ['grupo es requerido'] });
  try {
    const info = await db.prepare('INSERT INTO grupos (grupo) VALUES (?)').run(grupo);
    res.status(201).json({ id_grupo: info.lastInsertRowid, grupo, destinos_asociados: 0 });
  } catch (e) {
    res.status(400).json({ errores: ['Ese grupo ya existe'] });
  }
}));

app.put('/api/grupos/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const grupo = quitarAcentos((req.body.grupo || '').trim());
  if (!grupo) return res.status(400).json({ errores: ['grupo es requerido'] });
  try {
    const info = await db.prepare('UPDATE grupos SET grupo = ? WHERE id_grupo = ?').run(grupo, req.params.id);
    if (info.changes === 0) return res.status(404).json({ error: 'Grupo no encontrado' });
    res.json({ id_grupo: Number(req.params.id), grupo });
  } catch (e) {
    res.status(400).json({ errores: ['Ese grupo ya existe'] });
  }
}));

app.delete('/api/grupos/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const enUso = await db.prepare('SELECT COUNT(*) c FROM destino_grupos WHERE grupo_id = ?').get(req.params.id);
  if (Number(enUso.c) > 0) {
    return res.status(400).json({ errores: [`No se puede borrar: ${enUso.c} hotel(es)/local(es) usan este grupo.`] });
  }
  const info = await db.prepare('DELETE FROM grupos WHERE id_grupo = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Grupo no encontrado' });
  res.status(204).end();
}));

app.get('/api/grupos/:id', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const grupo = await db.prepare('SELECT * FROM grupos WHERE id_grupo = ?').get(req.params.id);
  if (!grupo) return res.status(404).json({ error: 'Grupo no encontrado' });
  res.json(grupo);
}));

// Ademas de destinos/cotizaciones/ordenes/tareas (via asociadosDeGrupoCatalogo), un Grupo
// tambien puede tener Contactos asociados directamente (ej. un comprador corporativo que no
// pertenece a un Hotel/Local especifico dentro del grupo). Tabla propia grupo_contactos, sin
// equivalente en Plaza/Cadena por ahora.
app.get('/api/grupos/:id/asociados', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const base = await asociadosDeGrupoCatalogo('destino_grupos', 'grupo_id', req.params.id);
  const contactos = await db.prepare(`
    SELECT c.id_contacto, TRIM(c.nombre || ' ' || COALESCE(c.apellido, '')) AS nombre_completo
    FROM grupo_contactos gc
    JOIN contactos c ON c.id_contacto = gc.contacto_id
    WHERE gc.grupo_id = ?
    ORDER BY c.nombre, c.apellido
  `).all(req.params.id);
  res.json({ ...base, contactos });
}));

// Asociar/desasociar hoteles/locales desde el lado del Grupo.
app.get('/api/grupos/:id/destinos', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const destinos = await db.prepare(`
    SELECT d.id_destino, d.destino FROM destino_grupos dg
    JOIN destinos d ON d.id_destino = dg.destino_id
    WHERE dg.grupo_id = ?
    ORDER BY d.destino
  `).all(req.params.id);
  res.json(destinos);
}));

app.post('/api/grupos/:id/destinos', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  if (!req.body.destino_id) return res.status(400).json({ errores: ['destino_id es requerido'] });
  await db.prepare('INSERT INTO destino_grupos (destino_id, grupo_id) VALUES (?, ?) ON CONFLICT (destino_id, grupo_id) DO NOTHING')
    .run(req.body.destino_id, req.params.id);
  res.status(201).json({ ok: true });
}));

app.delete('/api/grupos/:id/destinos/:destinoId', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  await db.prepare('DELETE FROM destino_grupos WHERE grupo_id = ? AND destino_id = ?').run(req.params.id, req.params.destinoId);
  res.status(204).end();
}));

// Asociar/desasociar contactos desde el lado del Grupo.
app.get('/api/grupos/:id/contactos', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const contactos = await db.prepare(`
    SELECT c.id_contacto, TRIM(c.nombre || ' ' || COALESCE(c.apellido, '')) AS nombre_completo
    FROM grupo_contactos gc
    JOIN contactos c ON c.id_contacto = gc.contacto_id
    WHERE gc.grupo_id = ?
    ORDER BY c.nombre, c.apellido
  `).all(req.params.id);
  res.json(contactos);
}));

app.post('/api/grupos/:id/contactos', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  if (!req.body.contacto_id) return res.status(400).json({ errores: ['contacto_id es requerido'] });
  await db.prepare('INSERT INTO grupo_contactos (grupo_id, contacto_id) VALUES (?, ?) ON CONFLICT (grupo_id, contacto_id) DO NOTHING')
    .run(req.params.id, req.body.contacto_id);
  res.status(201).json({ ok: true });
}));

app.delete('/api/grupos/:id/contactos/:contactoId', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  await db.prepare('DELETE FROM grupo_contactos WHERE grupo_id = ? AND contacto_id = ?').run(req.params.id, req.params.contactoId);
  res.status(204).end();
}));

app.get('/api/cadenas', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const cadenas = await db.prepare(`
    SELECT c.id_cadena, c.cadena, COUNT(dc.id) AS destinos_asociados
    FROM cadenas c
    LEFT JOIN destino_cadenas dc ON dc.cadena_id = c.id_cadena
    GROUP BY c.id_cadena
    ORDER BY c.cadena
  `).all();
  res.json(cadenas);
}));

app.post('/api/cadenas', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const cadena = quitarAcentos((req.body.cadena || '').trim());
  if (!cadena) return res.status(400).json({ errores: ['cadena es requerida'] });
  try {
    const info = await db.prepare('INSERT INTO cadenas (cadena) VALUES (?)').run(cadena);
    res.status(201).json({ id_cadena: info.lastInsertRowid, cadena, destinos_asociados: 0 });
  } catch (e) {
    res.status(400).json({ errores: ['Esa cadena ya existe'] });
  }
}));

app.put('/api/cadenas/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const cadena = quitarAcentos((req.body.cadena || '').trim());
  if (!cadena) return res.status(400).json({ errores: ['cadena es requerida'] });
  try {
    const info = await db.prepare('UPDATE cadenas SET cadena = ? WHERE id_cadena = ?').run(cadena, req.params.id);
    if (info.changes === 0) return res.status(404).json({ error: 'Cadena no encontrada' });
    res.json({ id_cadena: Number(req.params.id), cadena });
  } catch (e) {
    res.status(400).json({ errores: ['Esa cadena ya existe'] });
  }
}));

app.delete('/api/cadenas/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const enUso = await db.prepare('SELECT COUNT(*) c FROM destino_cadenas WHERE cadena_id = ?').get(req.params.id);
  if (Number(enUso.c) > 0) {
    return res.status(400).json({ errores: [`No se puede borrar: ${enUso.c} hotel(es)/local(es) usan esta cadena.`] });
  }
  const info = await db.prepare('DELETE FROM cadenas WHERE id_cadena = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Cadena no encontrada' });
  res.status(204).end();
}));

app.get('/api/cadenas/:id', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const cadena = await db.prepare('SELECT * FROM cadenas WHERE id_cadena = ?').get(req.params.id);
  if (!cadena) return res.status(404).json({ error: 'Cadena no encontrada' });
  res.json(cadena);
}));

app.get('/api/cadenas/:id/asociados', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  res.json(await asociadosDeGrupoCatalogo('destino_cadenas', 'cadena_id', req.params.id));
}));

// Asociar/desasociar hoteles/locales desde el lado de la Cadena.
app.get('/api/cadenas/:id/destinos', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const destinos = await db.prepare(`
    SELECT d.id_destino, d.destino FROM destino_cadenas dc
    JOIN destinos d ON d.id_destino = dc.destino_id
    WHERE dc.cadena_id = ?
    ORDER BY d.destino
  `).all(req.params.id);
  res.json(destinos);
}));

app.post('/api/cadenas/:id/destinos', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  if (!req.body.destino_id) return res.status(400).json({ errores: ['destino_id es requerido'] });
  await db.prepare('INSERT INTO destino_cadenas (destino_id, cadena_id) VALUES (?, ?) ON CONFLICT (destino_id, cadena_id) DO NOTHING')
    .run(req.body.destino_id, req.params.id);
  res.status(201).json({ ok: true });
}));

app.delete('/api/cadenas/:id/destinos/:destinoId', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  await db.prepare('DELETE FROM destino_cadenas WHERE cadena_id = ? AND destino_id = ?').run(req.params.id, req.params.destinoId);
  res.status(204).end();
}));

app.post('/api/destinos', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const destino = quitarAcentos((req.body.destino || '').trim());
  if (!destino) return res.status(400).json({ errores: ['destino es requerido'] });

  try {
    const info = await db.prepare('INSERT INTO destinos (destino, usuario_id, ubicacion) VALUES (?, ?, ?)')
      .run(destino, req.session.usuarioId, quitarAcentos((req.body.ubicacion || '').trim()) || null);
    await reemplazarEmpresasDestino(info.lastInsertRowid, req.body.empresas);
    await reemplazarGruposDestino(info.lastInsertRowid, req.body.grupos);
    await reemplazarCadenasDestino(info.lastInsertRowid, req.body.cadenas);
    res.status(201).json(await destinoConEmpresas(info.lastInsertRowid));
  } catch (e) {
    res.status(400).json({ errores: ['Ese hotel/local ya existe'] });
  }
}));

app.put('/api/destinos/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const destino = quitarAcentos((req.body.destino || '').trim());
  if (!destino) return res.status(400).json({ errores: ['destino es requerido'] });

  const existente = await db.prepare('SELECT * FROM destinos WHERE id_destino = ?').get(req.params.id);
  if (!existente || !esDueno(existente, req)) return res.status(404).json({ error: 'Hotel/local no encontrado' });

  try {
    await db.prepare('UPDATE destinos SET destino = ?, ubicacion = ? WHERE id_destino = ?')
      .run(destino, quitarAcentos((req.body.ubicacion || '').trim()) || null, req.params.id);
    if (req.body.empresas !== undefined) await reemplazarEmpresasDestino(req.params.id, req.body.empresas);
    if (req.body.grupos !== undefined) await reemplazarGruposDestino(req.params.id, req.body.grupos);
    if (req.body.cadenas !== undefined) await reemplazarCadenasDestino(req.params.id, req.body.cadenas);
    res.json(await destinoConEmpresas(req.params.id));
  } catch (e) {
    res.status(400).json({ errores: ['Ese hotel/local ya existe'] });
  }
}));

app.delete('/api/destinos/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const existente = await db.prepare('SELECT * FROM destinos WHERE id_destino = ?').get(req.params.id);
  if (!existente || !esDueno(existente, req)) return res.status(404).json({ error: 'Hotel/local no encontrado' });

  const enUso = await contarOrdenesQueUsan('destino_id', req.params.id);
  if (enUso > 0) {
    return res.status(400).json({ errores: [`No se puede borrar: ${enUso} orden(es) usan este hotel/local.`] });
  }
  const info = await db.prepare('DELETE FROM destinos WHERE id_destino = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Hotel/local no encontrado' });
  res.status(204).end();
}));

// Unifica los grupos de duplicados que el usuario selecciono manualmente en la app: para cada
// grupo se indica que hotel/local sobrevive (sobreviviente_id) y cuales se eliminan
// (duplicado_ids). Reasigna ordenes y cotizaciones, fusiona (sin perder datos) las plazas/
// grupos/cadenas y los contactos asociados de cada duplicado hacia el sobreviviente.
app.post('/api/destinos/unificar', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const decisiones = Array.isArray(req.body.decisiones) ? req.body.decisiones : [];
  if (!decisiones.length) return res.status(400).json({ errores: ['No hay decisiones de unificacion que aplicar'] });

  const resultado = await transaction(async (db) => {
    let gruposUnificados = 0;
    let duplicadosEliminados = 0;
    let ordenesReasignadas = 0;
    const detalle = [];

    for (const decision of decisiones) {
      const sobreviviente = await db.prepare('SELECT * FROM destinos WHERE id_destino = ?').get(decision.sobreviviente_id);
      const duplicadoIds = Array.isArray(decision.duplicado_ids) ? decision.duplicado_ids : [];
      if (!sobreviviente || !esDueno(sobreviviente, req) || !duplicadoIds.length) continue;

      for (const dupId of duplicadoIds) {
        if (Number(dupId) === Number(decision.sobreviviente_id)) continue;
        const dup = await db.prepare('SELECT * FROM destinos WHERE id_destino = ?').get(dupId);
        // Nunca unificar destinos de otro dueno, aunque el sobreviviente si sea propio.
        if (!dup || dup.usuario_id !== sobreviviente.usuario_id) continue;

        const info = await db.prepare('UPDATE ordenes SET destino_id = ? WHERE destino_id = ?').run(sobreviviente.id_destino, dup.id_destino);
        ordenesReasignadas += info.changes;
        await db.prepare('UPDATE cotizaciones SET destino_id = ? WHERE destino_id = ?').run(sobreviviente.id_destino, dup.id_destino);
        await db.prepare(`
          INSERT INTO contacto_destinos (contacto_id, destino_id)
          SELECT contacto_id, ? FROM contacto_destinos WHERE destino_id = ?
          ON CONFLICT (contacto_id, destino_id) DO NOTHING
        `).run(sobreviviente.id_destino, dup.id_destino);
        await db.prepare(`
          INSERT INTO destino_empresas (destino_id, empresa_id)
          SELECT ?, empresa_id FROM destino_empresas WHERE destino_id = ?
          ON CONFLICT (destino_id, empresa_id) DO NOTHING
        `).run(sobreviviente.id_destino, dup.id_destino);
        await db.prepare(`
          INSERT INTO destino_grupos (destino_id, grupo_id)
          SELECT ?, grupo_id FROM destino_grupos WHERE destino_id = ?
          ON CONFLICT (destino_id, grupo_id) DO NOTHING
        `).run(sobreviviente.id_destino, dup.id_destino);
        await db.prepare(`
          INSERT INTO destino_cadenas (destino_id, cadena_id)
          SELECT ?, cadena_id FROM destino_cadenas WHERE destino_id = ?
          ON CONFLICT (destino_id, cadena_id) DO NOTHING
        `).run(sobreviviente.id_destino, dup.id_destino);
        await db.prepare('DELETE FROM destinos WHERE id_destino = ?').run(dup.id_destino);
        duplicadosEliminados++;
      }

      gruposUnificados++;
      detalle.push({ destino: sobreviviente.destino, duplicadosEliminados: duplicadoIds.length });
    }

    return { gruposUnificados, duplicadosEliminados, ordenesReasignadas, detalle };
  });

  res.json(resultado);
}));

// ---------- Contactos ----------
// Un contacto puede tener varios Destinos asociados (tabla contacto_destinos,
// mismo patron que destino_empresas: solo referencia destino_id, no crea destinos nuevos).

async function destinosDeContacto(contactoId) {
  return db.prepare(`
    SELECT d.id_destino, d.destino FROM contacto_destinos cd
    JOIN destinos d ON d.id_destino = cd.destino_id
    WHERE cd.contacto_id = ?
    ORDER BY d.destino
  `).all(contactoId);
}

// Fecha de ultima actividad: no se guarda, se calcula como la fecha de creacion mas reciente
// entre las ordenes, negocios y cotizaciones que usan a este contacto (o null si no tiene ninguna).
async function fechaUltimaActividadContacto(contactoId) {
  const fila = await db.prepare(`
    SELECT MAX(fecha) AS fecha FROM (
      SELECT creado_en AS fecha FROM ordenes WHERE contacto_id = ?
      UNION ALL
      SELECT creado_en AS fecha FROM negocios WHERE contacto_id = ?
      UNION ALL
      SELECT creado_en AS fecha FROM cotizaciones WHERE contacto_id = ?
    ) t
  `).get(contactoId, contactoId, contactoId);
  return fila.fecha || null;
}

// Versiones en lote de destinosDeContacto/fechaUltimaActividadContacto: una sola consulta
// para todos los contactos en vez de dos por contacto (evita N+1 viajes de red).
async function destinosDeContactosBatch(contactoIds) {
  const mapa = new Map();
  if (!contactoIds.length) return mapa;
  const filas = await db.prepare(`
    SELECT cd.contacto_id, d.id_destino, d.destino FROM contacto_destinos cd
    JOIN destinos d ON d.id_destino = cd.destino_id
    WHERE cd.contacto_id = ANY(?)
    ORDER BY d.destino
  `).all(contactoIds);
  for (const f of filas) {
    if (!mapa.has(f.contacto_id)) mapa.set(f.contacto_id, []);
    mapa.get(f.contacto_id).push({ id_destino: f.id_destino, destino: f.destino });
  }
  return mapa;
}

async function fechasUltimaActividadContactosBatch(contactoIds) {
  const mapa = new Map();
  if (!contactoIds.length) return mapa;
  const filas = await db.prepare(`
    SELECT contacto_id, MAX(fecha) AS fecha FROM (
      SELECT contacto_id, creado_en AS fecha FROM ordenes WHERE contacto_id = ANY(?)
      UNION ALL
      SELECT contacto_id, creado_en AS fecha FROM negocios WHERE contacto_id = ANY(?)
      UNION ALL
      SELECT contacto_id, creado_en AS fecha FROM cotizaciones WHERE contacto_id = ANY(?)
    ) t
    GROUP BY contacto_id
  `).all(contactoIds, contactoIds, contactoIds);
  for (const f of filas) mapa.set(f.contacto_id, f.fecha);
  return mapa;
}

// Cuenta, para cada contacto, cuantas cotizaciones/ordenes tiene y cuantas tareas (pendientes)
// estan asociadas (via el negocio o la orden del contacto). Todo en 3 consultas agrupadas en
// vez de una por contacto (evita N+1).
async function conteosAsociadosContactosBatch(contactoIds) {
  const vacio = new Map();
  if (!contactoIds.length) return { cotizaciones: vacio, ordenes: vacio, tareas: vacio };

  const [cotizaciones, ordenes, tareas] = await Promise.all([
    db.prepare('SELECT contacto_id, COUNT(*) c FROM cotizaciones WHERE contacto_id = ANY(?) GROUP BY contacto_id').all(contactoIds),
    db.prepare('SELECT contacto_id, COUNT(*) c FROM ordenes WHERE contacto_id = ANY(?) GROUP BY contacto_id').all(contactoIds),
    db.prepare(`
      SELECT contacto_id, COUNT(*) c FROM (
        SELECT DISTINCT n.contacto_id, p.id_pendiente FROM pendientes p JOIN negocios n ON n.id_negocio = p.negocio_id WHERE n.contacto_id = ANY(?)
        UNION
        SELECT DISTINCT o.contacto_id, p.id_pendiente FROM pendientes p JOIN ordenes o ON o.id = p.orden_id WHERE o.contacto_id = ANY(?)
      ) t
      GROUP BY contacto_id
    `).all(contactoIds, contactoIds),
  ]);

  const aMapa = (filas) => new Map(filas.map((f) => [f.contacto_id, Number(f.c)]));
  return { cotizaciones: aMapa(cotizaciones), ordenes: aMapa(ordenes), tareas: aMapa(tareas) };
}

async function contactoConDestinos(id) {
  const c = await db.prepare('SELECT * FROM contactos WHERE id_contacto = ?').get(id);
  if (!c) return null;
  return { ...c, destinos: await destinosDeContacto(id), fecha_ultima_actividad: await fechaUltimaActividadContacto(id) };
}

async function reemplazarDestinosContacto(contactoId, destinoIds) {
  await db.prepare('DELETE FROM contacto_destinos WHERE contacto_id = ?').run(contactoId);
  for (const destinoId of destinoIds || []) {
    if (destinoId) {
      await db.prepare('INSERT INTO contacto_destinos (contacto_id, destino_id) VALUES (?, ?) ON CONFLICT (contacto_id, destino_id) DO NOTHING').run(contactoId, destinoId);
    }
  }
}

app.get('/api/contactos', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const contactos = req.session.esAdmin
    ? await db.prepare('SELECT * FROM contactos ORDER BY nombre, apellido').all()
    : await db.prepare('SELECT * FROM contactos WHERE usuario_id = ? ORDER BY nombre, apellido').all(req.session.usuarioId);
  const contactoIds = contactos.map((c) => c.id_contacto);
  const [destinosPorContacto, fechasPorContacto, conteos] = await Promise.all([
    destinosDeContactosBatch(contactoIds),
    fechasUltimaActividadContactosBatch(contactoIds),
    conteosAsociadosContactosBatch(contactoIds),
  ]);
  res.json(contactos.map((c) => {
    const nombreCompleto = [c.nombre, c.apellido].filter(Boolean).join(' ');
    return {
      ...c,
      nombre_completo: nombreCompleto,
      // Version para selects donde se necesita distinguir contactos con el mismo nombre
      // (ej. varias "Paola"): agrega el correo si lo tiene.
      nombre_completo_correo: c.correo_electronico ? `${nombreCompleto} — ${c.correo_electronico}` : nombreCompleto,
      destinos: destinosPorContacto.get(c.id_contacto) || [],
      fecha_ultima_actividad: fechasPorContacto.get(c.id_contacto) || null,
      cotizaciones_count: conteos.cotizaciones.get(c.id_contacto) || 0,
      ordenes_count: conteos.ordenes.get(c.id_contacto) || 0,
      tareas_count: conteos.tareas.get(c.id_contacto) || 0,
    };
  }));
}));

// Un solo contacto con sus conteos de asociados, para la pantalla de detalle (contacto-detalle.html).
app.get('/api/contactos/:id', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const contacto = await contactoConDestinos(req.params.id);
  if (!contacto || !esDueno(contacto, req)) return res.status(404).json({ error: 'Contacto no encontrado' });
  const conteos = await conteosAsociadosContactosBatch([contacto.id_contacto]);
  res.json({
    ...contacto,
    cotizaciones_count: conteos.cotizaciones.get(contacto.id_contacto) || 0,
    ordenes_count: conteos.ordenes.get(contacto.id_contacto) || 0,
    tareas_count: conteos.tareas.get(contacto.id_contacto) || 0,
  });
}));

// El correo (si se captura) es la llave del contacto DENTRO de cada usuario: no puede
// repetirse en otro contacto del mismo dueno (si son de usuarios distintos, no chocan).
async function contactoConEseCorreo(correo, usuarioId, idExcluido) {
  if (!correo) return null;
  const fila = await db.prepare(`
    SELECT id_contacto, nombre, apellido FROM contactos
    WHERE lower(correo_electronico) = lower(?) AND usuario_id = ? AND id_contacto != COALESCE(?, -1)
  `).get(correo, usuarioId, idExcluido || null);
  return fila || null;
}

function nombreCompletoDe(fila) {
  return [fila.nombre, fila.apellido].filter(Boolean).join(' ');
}

// Cotizaciones, ordenes y tareas asociadas a un contacto (para el detalle desde el catalogo
// de Contactos). Las tareas se derivan via el negocio o la orden del contacto (para tareas
// ligadas a esas entidades), y tambien directamente via pendientes.contacto_id (para tareas
// sueltas, ej. Llamada/Correo Electronico/Mensaje de Texto registradas desde Tareas).
app.get('/api/contactos/:id/asociados', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const contacto = await db.prepare('SELECT * FROM contactos WHERE id_contacto = ?').get(req.params.id);
  if (!contacto || !esDueno(contacto, req)) return res.status(404).json({ error: 'Contacto no encontrado' });

  const [cotizaciones, ordenes, tareas] = await Promise.all([
    db.prepare(`${SELECT_COTIZACIONES} WHERE q.contacto_id = ? ORDER BY q.creado_en DESC`).all(req.params.id),
    db.prepare(`${SELECT_ORDENES} WHERE o.contacto_id = ? ORDER BY o.creado_en DESC`).all(req.params.id),
    db.prepare(`
      SELECT DISTINCT p.* FROM pendientes p
      LEFT JOIN negocios n ON n.id_negocio = p.negocio_id
      LEFT JOIN ordenes o ON o.id = p.orden_id
      WHERE n.contacto_id = ? OR o.contacto_id = ? OR p.contacto_id = ?
      ORDER BY p.creado_en DESC
    `).all(req.params.id, req.params.id, req.params.id),
  ]);

  const actividadesPorTarea = await actividadesDePendientesBatch(tareas.map((t) => t.id_pendiente));
  const tareasConActividades = tareas.map((t) => ({ ...t, actividades: actividadesPorTarea.get(t.id_pendiente) || [] }));

  res.json({ cotizaciones: cotizaciones.map(conEstatus), ordenes, tareas: tareasConActividades });
}));

app.post('/api/contactos', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const nombre = quitarAcentos((req.body.nombre || '').trim());
  if (!nombre) return res.status(400).json({ errores: ['nombre es requerido'] });
  const apellido = quitarAcentos((req.body.apellido || '').trim()) || null;

  const correo = (req.body.correo_electronico || '').trim() || null;
  const duplicado = await contactoConEseCorreo(correo, req.session.usuarioId);
  if (duplicado) {
    return res.status(400).json({ errores: [`Ya existe un contacto con ese correo: "${nombreCompletoDe(duplicado)}"`] });
  }

  const info = await db.prepare(`
    INSERT INTO contactos (id_publico, nombre, apellido, correo_electronico, telefono_local, telefono_celular, usuario_id, creado_en)
    VALUES (?, ?, ?, ?, ?, ?, ?, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
  `).run(
    await generarIdContacto(),
    nombre,
    apellido,
    correo,
    (req.body.telefono_local || '').trim() || null,
    (req.body.telefono_celular || '').trim() || null,
    req.session.usuarioId
  );
  await reemplazarDestinosContacto(info.lastInsertRowid, req.body.destinos);
  res.status(201).json(await contactoConDestinos(info.lastInsertRowid));
}));

app.put('/api/contactos/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const existente = await db.prepare('SELECT * FROM contactos WHERE id_contacto = ?').get(req.params.id);
  if (!existente || !esDueno(existente, req)) return res.status(404).json({ error: 'Contacto no encontrado' });

  const nombre = quitarAcentos((req.body.nombre || '').trim());
  if (!nombre) return res.status(400).json({ errores: ['nombre es requerido'] });
  const apellido = quitarAcentos((req.body.apellido || '').trim()) || null;

  const correo = (req.body.correo_electronico || '').trim() || null;
  const duplicado = await contactoConEseCorreo(correo, existente.usuario_id, req.params.id);
  if (duplicado) {
    return res.status(400).json({ errores: [`Ya existe un contacto con ese correo: "${nombreCompletoDe(duplicado)}"`] });
  }

  await db.prepare(`
    UPDATE contactos SET nombre = ?, apellido = ?, correo_electronico = ?, telefono_local = ?, telefono_celular = ?
    WHERE id_contacto = ?
  `).run(
    nombre,
    apellido,
    correo,
    (req.body.telefono_local || '').trim() || null,
    (req.body.telefono_celular || '').trim() || null,
    req.params.id
  );
  if (req.body.destinos !== undefined) await reemplazarDestinosContacto(req.params.id, req.body.destinos);
  res.json(await contactoConDestinos(req.params.id));
}));

app.delete('/api/contactos/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const existente = await db.prepare('SELECT * FROM contactos WHERE id_contacto = ?').get(req.params.id);
  if (!existente || !esDueno(existente, req)) return res.status(404).json({ error: 'Contacto no encontrado' });

  const enUso = await contarOrdenesQueUsan('contacto_id', req.params.id);
  if (enUso > 0) {
    return res.status(400).json({ errores: [`No se puede borrar: ${enUso} orden(es) usan este contacto.`] });
  }
  const info = await db.prepare('DELETE FROM contactos WHERE id_contacto = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Contacto no encontrado' });
  res.status(204).end();
}));

// Carga masiva de contactos por CSV. Upsert por Nombre + Apellido (comparado sin
// acentos/mayusculas): si ya existe un contacto con ese nombre completo se actualizan sus
// datos y se agregan los destinos nuevos (sin borrar los que ya tenia); si no existe, se crea.
// "destinos" en el CSV va separado por ";" dentro de la celda y los destinos que no existan se autocrean.
app.post('/api/contactos/importar-csv', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  if (typeof req.body !== 'string' || !req.body.trim()) {
    return res.status(400).json({ error: 'Envia el contenido del CSV como texto (Content-Type: text/csv)' });
  }

  const registros = filasCsvAObjetos(parsearCSV(req.body));

  const resultado = await transaction(async (db) => {
    const destinosCreados = new Set();
    const errores = [];
    let insertadas = 0;
    let actualizadas = 0;

    async function obtenerOCrearDestino(nombre) {
      const limpio = quitarAcentos(String(nombre || '').trim());
      if (!limpio) return null;
      const existente = await db.prepare('SELECT id_destino FROM destinos WHERE destino = ? AND usuario_id = ?').get(limpio, req.session.usuarioId);
      if (existente) return existente.id_destino;
      const info = await db.prepare('INSERT INTO destinos (destino, usuario_id) VALUES (?, ?)').run(limpio, req.session.usuarioId);
      destinosCreados.add(limpio);
      return info.lastInsertRowid;
    }

    async function buscarContactoExistente(nombreNormalizado, apellidoNormalizado) {
      const todos = await db.prepare('SELECT id_contacto, nombre, apellido FROM contactos WHERE usuario_id = ?').all(req.session.usuarioId);
      return todos.find((c) => normalizarParaComparar(c.nombre) === nombreNormalizado
        && normalizarParaComparar(c.apellido || '') === apellidoNormalizado);
    }

    for (let indice = 0; indice < registros.length; indice++) {
      const registro = registros[indice];
      const numeroFila = indice + 2;
      try {
        if (!registro.nombre) throw new Error('nombre es requerido');

        const nombreNormalizado = normalizarParaComparar(registro.nombre);
        const apellidoNormalizado = normalizarParaComparar(registro.apellido || '');
        const existente = await buscarContactoExistente(nombreNormalizado, apellidoNormalizado);

        const datos = {
          nombre: registro.nombre,
          apellido: registro.apellido || null,
          correo_electronico: registro.correo_electronico || null,
          telefono_local: registro.telefono_local || null,
          telefono_celular: registro.telefono_celular || null,
        };

        if (datos.correo_electronico) {
          const otroConEseCorreo = await db.prepare('SELECT id_contacto, nombre, apellido FROM contactos WHERE lower(correo_electronico) = lower(?) AND usuario_id = ?').get(datos.correo_electronico, req.session.usuarioId);
          if (otroConEseCorreo && (!existente || otroConEseCorreo.id_contacto !== existente.id_contacto)) {
            throw new Error(`El correo "${datos.correo_electronico}" ya pertenece a otro contacto tuyo ("${nombreCompletoDe(otroConEseCorreo)}")`);
          }
        }

        let contactoId;
        if (existente) {
          await db.prepare(`
            UPDATE contactos SET
              correo_electronico = COALESCE(@correo_electronico, correo_electronico),
              telefono_local = COALESCE(@telefono_local, telefono_local),
              telefono_celular = COALESCE(@telefono_celular, telefono_celular)
            WHERE id_contacto = @id_contacto
          `).run({ ...datos, id_contacto: existente.id_contacto });
          contactoId = existente.id_contacto;
          actualizadas++;
        } else {
          const info = await db.prepare(`
            INSERT INTO contactos (id_publico, nombre, apellido, correo_electronico, telefono_local, telefono_celular, usuario_id, creado_en)
            VALUES (@id_publico, @nombre, @apellido, @correo_electronico, @telefono_local, @telefono_celular, @usuario_id, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
          `).run({ ...datos, id_publico: await generarIdContacto(), usuario_id: req.session.usuarioId });
          contactoId = info.lastInsertRowid;
          insertadas++;
        }

        const nombresDestinos = (registro.destinos || '').split(';').map((d) => d.trim()).filter(Boolean);
        for (const nombreDestino of nombresDestinos) {
          const destinoId = await obtenerOCrearDestino(nombreDestino);
          if (destinoId) {
            await db.prepare('INSERT INTO contacto_destinos (contacto_id, destino_id) VALUES (?, ?) ON CONFLICT (contacto_id, destino_id) DO NOTHING').run(contactoId, destinoId);
          }
        }
      } catch (e) {
        errores.push({ fila: numeroFila, id: registro.nombre || '(sin nombre)', error: e.message });
      }
    }

    return { insertadas, actualizadas, errores, destinosCreados: [...destinosCreados] };
  });

  res.json({ total: registros.length, ...resultado });
}));

// Unifica los grupos de duplicados que el usuario selecciono manualmente en la app: para cada
// grupo se indica que contacto sobrevive (sobreviviente_id) y cuales se eliminan (duplicado_ids).
app.post('/api/contactos/unificar', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const decisiones = Array.isArray(req.body.decisiones) ? req.body.decisiones : [];
  if (!decisiones.length) return res.status(400).json({ errores: ['No hay decisiones de unificacion que aplicar'] });

  const resultado = await transaction(async (db) => {
    let gruposUnificados = 0;
    let duplicadosEliminados = 0;
    let ordenesReasignadas = 0;
    const detalle = [];

    for (const decision of decisiones) {
      const sobreviviente = await db.prepare('SELECT * FROM contactos WHERE id_contacto = ?').get(decision.sobreviviente_id);
      const duplicadoIds = Array.isArray(decision.duplicado_ids) ? decision.duplicado_ids : [];
      if (!sobreviviente || !esDueno(sobreviviente, req) || !duplicadoIds.length) continue;

      for (const dupId of duplicadoIds) {
        if (Number(dupId) === Number(decision.sobreviviente_id)) continue;
        const dup = await db.prepare('SELECT * FROM contactos WHERE id_contacto = ?').get(dupId);
        // Nunca unificar contactos de otro dueno, aunque el sobreviviente si sea propio.
        if (!dup || dup.usuario_id !== sobreviviente.usuario_id) continue;

        const info = await db.prepare('UPDATE ordenes SET contacto_id = ? WHERE contacto_id = ?').run(sobreviviente.id_contacto, dup.id_contacto);
        ordenesReasignadas += info.changes;
        await db.prepare('UPDATE cotizaciones SET contacto_id = ? WHERE contacto_id = ?').run(sobreviviente.id_contacto, dup.id_contacto);
        await db.prepare('UPDATE negocios SET contacto_id = ? WHERE contacto_id = ?').run(sobreviviente.id_contacto, dup.id_contacto);
        await db.prepare(`
          INSERT INTO contacto_destinos (contacto_id, destino_id)
          SELECT ?, destino_id FROM contacto_destinos WHERE contacto_id = ?
          ON CONFLICT (contacto_id, destino_id) DO NOTHING
        `).run(sobreviviente.id_contacto, dup.id_contacto);
        await db.prepare('DELETE FROM contactos WHERE id_contacto = ?').run(dup.id_contacto);
        duplicadosEliminados++;
      }

      gruposUnificados++;
      detalle.push({ contacto: nombreCompletoDe(sobreviviente), duplicadosEliminados: duplicadoIds.length });
    }

    return { gruposUnificados, duplicadosEliminados, ordenesReasignadas, detalle };
  });

  res.json(resultado);
}));

// ---------- Estatus y Estado de entrega (catalogos) ----------

app.get('/api/estatus', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  res.json(await db.prepare('SELECT * FROM estatus_catalogo ORDER BY estatus').all());
}));

app.post('/api/estatus', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const estatus = quitarAcentos((req.body.estatus || '').trim());
  if (!estatus) return res.status(400).json({ errores: ['estatus es requerido'] });

  try {
    const info = await db.prepare('INSERT INTO estatus_catalogo (estatus) VALUES (?)').run(estatus);
    res.status(201).json(await db.prepare('SELECT * FROM estatus_catalogo WHERE id_estatus = ?').get(info.lastInsertRowid));
  } catch (e) {
    res.status(400).json({ errores: ['Ese estatus ya existe'] });
  }
}));

app.put('/api/estatus/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const estatus = quitarAcentos((req.body.estatus || '').trim());
  if (!estatus) return res.status(400).json({ errores: ['estatus es requerido'] });

  const existente = await db.prepare('SELECT * FROM estatus_catalogo WHERE id_estatus = ?').get(req.params.id);
  if (!existente) return res.status(404).json({ error: 'Estatus no encontrado' });

  try {
    await db.prepare('UPDATE estatus_catalogo SET estatus = ? WHERE id_estatus = ?').run(estatus, req.params.id);
    res.json(await db.prepare('SELECT * FROM estatus_catalogo WHERE id_estatus = ?').get(req.params.id));
  } catch (e) {
    res.status(400).json({ errores: ['Ese estatus ya existe'] });
  }
}));

app.delete('/api/estatus/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const enUso = await contarOrdenesQueUsan('estatus_id', req.params.id);
  if (enUso > 0) {
    return res.status(400).json({ errores: [`No se puede borrar: ${enUso} orden(es) usan este estatus.`] });
  }
  const info = await db.prepare('DELETE FROM estatus_catalogo WHERE id_estatus = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Estatus no encontrado' });
  res.status(204).end();
}));

app.get('/api/estados-entrega', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  res.json(await db.prepare('SELECT * FROM estados_entrega ORDER BY estado_entrega').all());
}));

app.post('/api/estados-entrega', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const estadoEntrega = quitarAcentos((req.body.estado_entrega || '').trim());
  if (!estadoEntrega) return res.status(400).json({ errores: ['estado_entrega es requerido'] });

  try {
    const info = await db.prepare('INSERT INTO estados_entrega (estado_entrega) VALUES (?)').run(estadoEntrega);
    res.status(201).json(await db.prepare('SELECT * FROM estados_entrega WHERE id_estado_entrega = ?').get(info.lastInsertRowid));
  } catch (e) {
    res.status(400).json({ errores: ['Ese estado de la república ya existe'] });
  }
}));

app.put('/api/estados-entrega/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const estadoEntrega = quitarAcentos((req.body.estado_entrega || '').trim());
  if (!estadoEntrega) return res.status(400).json({ errores: ['estado_entrega es requerido'] });

  const existente = await db.prepare('SELECT * FROM estados_entrega WHERE id_estado_entrega = ?').get(req.params.id);
  if (!existente) return res.status(404).json({ error: 'Estado de la República no encontrado' });

  try {
    await db.prepare('UPDATE estados_entrega SET estado_entrega = ? WHERE id_estado_entrega = ?').run(estadoEntrega, req.params.id);
    res.json(await db.prepare('SELECT * FROM estados_entrega WHERE id_estado_entrega = ?').get(req.params.id));
  } catch (e) {
    res.status(400).json({ errores: ['Ese estado de la república ya existe'] });
  }
}));

app.delete('/api/estados-entrega/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const enUso = await contarOrdenesQueUsan('estado_entrega_id', req.params.id);
  if (enUso > 0) {
    return res.status(400).json({ errores: [`No se puede borrar: ${enUso} orden(es) usan este estado de la república.`] });
  }
  const info = await db.prepare('DELETE FROM estados_entrega WHERE id_estado_entrega = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Estado de la República no encontrado' });
  res.status(204).end();
}));

// ---------- Productos (Cotizaciones): Categoria, Linea, Marca y Productos ----------
// Categoria/Linea/Marca usan un ID de texto con prefijo autogenerado (Cat-00001,
// Lin-00001, M-00001). Productos usa "item" (capturado por el usuario) como llave,
// por eso no puede repetirse.

app.get('/api/categorias', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  res.json(await db.prepare('SELECT * FROM categorias ORDER BY categoria').all());
}));

app.post('/api/categorias', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const categoria = quitarAcentos((req.body.categoria || '').trim());
  if (!categoria) return res.status(400).json({ errores: ['categoria es requerida'] });

  try {
    const id = await generarSiguienteIdConPrefijo('categorias', 'id_categoria', 'Cat-');
    await db.prepare('INSERT INTO categorias (id_categoria, categoria) VALUES (?, ?)').run(id, categoria);
    res.status(201).json(await db.prepare('SELECT * FROM categorias WHERE id_categoria = ?').get(id));
  } catch (e) {
    res.status(400).json({ errores: ['Esa categoria ya existe'] });
  }
}));

app.put('/api/categorias/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const categoria = quitarAcentos((req.body.categoria || '').trim());
  if (!categoria) return res.status(400).json({ errores: ['categoria es requerida'] });

  const existente = await db.prepare('SELECT * FROM categorias WHERE id_categoria = ?').get(req.params.id);
  if (!existente) return res.status(404).json({ error: 'Categoria no encontrada' });

  try {
    await db.prepare('UPDATE categorias SET categoria = ? WHERE id_categoria = ?').run(categoria, req.params.id);
    res.json(await db.prepare('SELECT * FROM categorias WHERE id_categoria = ?').get(req.params.id));
  } catch (e) {
    res.status(400).json({ errores: ['Esa categoria ya existe'] });
  }
}));

app.delete('/api/categorias/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const enUso = await contarProductosQueUsan('categoria_id', req.params.id);
  if (enUso > 0) {
    return res.status(400).json({ errores: [`No se puede borrar: ${enUso} producto(s) usan esta categoria.`] });
  }
  const info = await db.prepare('DELETE FROM categorias WHERE id_categoria = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Categoria no encontrada' });
  res.status(204).end();
}));

app.get('/api/lineas', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  res.json(await db.prepare('SELECT * FROM lineas ORDER BY linea').all());
}));

app.post('/api/lineas', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const linea = quitarAcentos((req.body.linea || '').trim());
  if (!linea) return res.status(400).json({ errores: ['linea es requerida'] });

  try {
    const id = await generarSiguienteIdConPrefijo('lineas', 'id_linea', 'Lin-');
    await db.prepare('INSERT INTO lineas (id_linea, linea) VALUES (?, ?)').run(id, linea);
    res.status(201).json(await db.prepare('SELECT * FROM lineas WHERE id_linea = ?').get(id));
  } catch (e) {
    res.status(400).json({ errores: ['Esa linea ya existe'] });
  }
}));

app.put('/api/lineas/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const linea = quitarAcentos((req.body.linea || '').trim());
  if (!linea) return res.status(400).json({ errores: ['linea es requerida'] });

  const existente = await db.prepare('SELECT * FROM lineas WHERE id_linea = ?').get(req.params.id);
  if (!existente) return res.status(404).json({ error: 'Linea no encontrada' });

  try {
    await db.prepare('UPDATE lineas SET linea = ? WHERE id_linea = ?').run(linea, req.params.id);
    res.json(await db.prepare('SELECT * FROM lineas WHERE id_linea = ?').get(req.params.id));
  } catch (e) {
    res.status(400).json({ errores: ['Esa linea ya existe'] });
  }
}));

app.delete('/api/lineas/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const enUso = await contarProductosQueUsan('linea_id', req.params.id);
  if (enUso > 0) {
    return res.status(400).json({ errores: [`No se puede borrar: ${enUso} producto(s) usan esta linea.`] });
  }
  const info = await db.prepare('DELETE FROM lineas WHERE id_linea = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Linea no encontrada' });
  res.status(204).end();
}));

app.get('/api/marcas', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  res.json(await db.prepare('SELECT * FROM marcas ORDER BY marca').all());
}));

app.post('/api/marcas', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const marca = quitarAcentos((req.body.marca || '').trim());
  if (!marca) return res.status(400).json({ errores: ['marca es requerida'] });

  try {
    const id = await generarSiguienteIdConPrefijo('marcas', 'id_marca', 'M-');
    await db.prepare('INSERT INTO marcas (id_marca, marca) VALUES (?, ?)').run(id, marca);
    res.status(201).json(await db.prepare('SELECT * FROM marcas WHERE id_marca = ?').get(id));
  } catch (e) {
    res.status(400).json({ errores: ['Esa marca ya existe'] });
  }
}));

app.put('/api/marcas/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const marca = quitarAcentos((req.body.marca || '').trim());
  if (!marca) return res.status(400).json({ errores: ['marca es requerida'] });

  const existente = await db.prepare('SELECT * FROM marcas WHERE id_marca = ?').get(req.params.id);
  if (!existente) return res.status(404).json({ error: 'Marca no encontrada' });

  try {
    await db.prepare('UPDATE marcas SET marca = ? WHERE id_marca = ?').run(marca, req.params.id);
    res.json(await db.prepare('SELECT * FROM marcas WHERE id_marca = ?').get(req.params.id));
  } catch (e) {
    res.status(400).json({ errores: ['Esa marca ya existe'] });
  }
}));

app.delete('/api/marcas/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const enUso = await contarProductosQueUsan('marca_id', req.params.id);
  if (enUso > 0) {
    return res.status(400).json({ errores: [`No se puede borrar: ${enUso} producto(s) usan esta marca.`] });
  }
  const info = await db.prepare('DELETE FROM marcas WHERE id_marca = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Marca no encontrada' });
  res.status(204).end();
}));

const SELECT_PRODUCTOS = `
  SELECT p.*, c.categoria AS categoria_nombre, l.linea AS linea_nombre, m.marca AS marca_nombre
  FROM productos p
  LEFT JOIN categorias c ON c.id_categoria = p.categoria_id
  LEFT JOIN lineas l ON l.id_linea = p.linea_id
  LEFT JOIN marcas m ON m.id_marca = p.marca_id
`;

// Buscador de productos: se usa antes de dar de alta un articulo para evitar
// duplicados (el frontend pide a partir de 3 letras, aqui se busca por item o descripcion).
app.get('/api/productos', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) {
    return res.json(await db.prepare(`${SELECT_PRODUCTOS} ORDER BY p.item`).all());
  }
  const like = `%${q}%`;
  res.json(await db.prepare(`
    ${SELECT_PRODUCTOS}
    WHERE p.item ILIKE ? OR p.descripcion ILIKE ?
    ORDER BY p.item
  `).all(like, like));
}));

app.post('/api/productos', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const item = (req.body.item || '').trim();
  if (!item) return res.status(400).json({ errores: ['item es requerido'] });

  const precioUsd = req.body.precio_usd;
  if (precioUsd === undefined || precioUsd === null || precioUsd === '' || Number.isNaN(Number(precioUsd))) {
    return res.status(400).json({ errores: ['precio_usd es requerido'] });
  }

  const erroresCatalogo = [];
  if (!req.body.categoria_id) erroresCatalogo.push('La categoría es requerida');
  if (!req.body.linea_id) erroresCatalogo.push('La línea es requerida');
  if (!req.body.marca_id) erroresCatalogo.push('La marca es requerida');
  if (erroresCatalogo.length) return res.status(400).json({ errores: erroresCatalogo });

  const existente = await db.prepare('SELECT item FROM productos WHERE item = ?').get(item);
  if (existente) return res.status(400).json({ errores: ['Ya existe un producto con ese Item'] });

  await db.prepare(`
    INSERT INTO productos (item, descripcion, categoria_id, linea_id, marca_id, precio_usd, precio_mxn)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    item,
    (req.body.descripcion || '').trim() || null,
    req.body.categoria_id || null,
    req.body.linea_id || null,
    req.body.marca_id || null,
    Number(precioUsd),
    req.body.precio_mxn !== undefined && req.body.precio_mxn !== '' ? Number(req.body.precio_mxn) : null
  );
  res.status(201).json(await db.prepare(`${SELECT_PRODUCTOS} WHERE p.item = ?`).get(item));
}));

app.put('/api/productos/:item', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const existente = await db.prepare('SELECT * FROM productos WHERE item = ?').get(req.params.item);
  if (!existente) return res.status(404).json({ error: 'Producto no encontrado' });

  const precioUsd = req.body.precio_usd;
  if (precioUsd === undefined || precioUsd === null || precioUsd === '' || Number.isNaN(Number(precioUsd))) {
    return res.status(400).json({ errores: ['precio_usd es requerido'] });
  }

  const erroresCatalogo = [];
  if (!req.body.categoria_id) erroresCatalogo.push('La categoría es requerida');
  if (!req.body.linea_id) erroresCatalogo.push('La línea es requerida');
  if (!req.body.marca_id) erroresCatalogo.push('La marca es requerida');
  if (erroresCatalogo.length) return res.status(400).json({ errores: erroresCatalogo });

  const nuevoItem = (req.body.item || '').trim();
  const cambiaItem = nuevoItem && nuevoItem !== req.params.item;
  if (cambiaItem && !req.session.esAdmin) {
    return res.status(403).json({ errores: ['Solo un administrador puede modificar el codigo del producto'] });
  }
  if (cambiaItem) {
    const yaExiste = await db.prepare('SELECT item FROM productos WHERE item = ?').get(nuevoItem);
    if (yaExiste) return res.status(400).json({ errores: ['Ya existe un producto con ese Item'] });
  }

  const descripcion = (req.body.descripcion || '').trim() || null;
  const categoriaId = req.body.categoria_id || null;
  const lineaId = req.body.linea_id || null;
  const marcaId = req.body.marca_id || null;
  const precioMxn = req.body.precio_mxn !== undefined && req.body.precio_mxn !== '' ? Number(req.body.precio_mxn) : null;
  const itemFinal = cambiaItem ? nuevoItem : req.params.item;

  if (cambiaItem) {
    // productos.item es PK referenciada por cotizacion_items.producto_item (FK sin ON UPDATE CASCADE),
    // por lo que se inserta el nuevo item, se reasignan los items de cotizacion y hasta entonces se borra el anterior.
    await transaction(async (db) => {
      await db.prepare(`
        INSERT INTO productos (item, descripcion, categoria_id, linea_id, marca_id, precio_usd, precio_mxn)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(nuevoItem, descripcion, categoriaId, lineaId, marcaId, Number(precioUsd), precioMxn);
      await db.prepare('UPDATE cotizacion_items SET producto_item = ? WHERE producto_item = ?').run(nuevoItem, req.params.item);
      await db.prepare('DELETE FROM productos WHERE item = ?').run(req.params.item);
    });
  } else {
    await db.prepare(`
      UPDATE productos SET descripcion = ?, categoria_id = ?, linea_id = ?, marca_id = ?, precio_usd = ?, precio_mxn = ?
      WHERE item = ?
    `).run(descripcion, categoriaId, lineaId, marcaId, Number(precioUsd), precioMxn, req.params.item);
  }

  res.json(await db.prepare(`${SELECT_PRODUCTOS} WHERE p.item = ?`).get(itemFinal));
}));

app.delete('/api/productos/:item', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const info = await db.prepare('DELETE FROM productos WHERE item = ?').run(req.params.item);
  if (info.changes === 0) return res.status(404).json({ error: 'Producto no encontrado' });
  res.status(204).end();
}));

// Carga masiva de productos por CSV. Upsert por "item" (llave del producto): si ya existe se
// actualiza, si no se inserta. Categoria/Linea/Marca se autocrean por nombre si no existen,
// igual que en la carga de Ordenes con Destino/Contacto.
app.post('/api/productos/importar-csv', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  if (typeof req.body !== 'string' || !req.body.trim()) {
    return res.status(400).json({ error: 'Envia el contenido del CSV como texto (Content-Type: text/csv)' });
  }

  const registros = filasCsvAObjetos(parsearCSV(req.body));

  const resultado = await transaction(async (db) => {
    const categoriasCreadas = new Set();
    const lineasCreadas = new Set();
    const marcasCreadas = new Set();
    const errores = [];
    let insertadas = 0;
    let actualizadas = 0;

    async function obtenerOCrearCategoria(nombre) {
      const limpio = quitarAcentos(String(nombre || '').trim());
      if (!limpio) return null;
      const existente = await db.prepare('SELECT id_categoria FROM categorias WHERE categoria = ?').get(limpio);
      if (existente) return existente.id_categoria;
      const id = await generarSiguienteIdConPrefijo('categorias', 'id_categoria', 'Cat-');
      await db.prepare('INSERT INTO categorias (id_categoria, categoria) VALUES (?, ?)').run(id, limpio);
      categoriasCreadas.add(limpio);
      return id;
    }

    async function obtenerOCrearLinea(nombre) {
      const limpio = quitarAcentos(String(nombre || '').trim());
      if (!limpio) return null;
      const existente = await db.prepare('SELECT id_linea FROM lineas WHERE linea = ?').get(limpio);
      if (existente) return existente.id_linea;
      const id = await generarSiguienteIdConPrefijo('lineas', 'id_linea', 'Lin-');
      await db.prepare('INSERT INTO lineas (id_linea, linea) VALUES (?, ?)').run(id, limpio);
      lineasCreadas.add(limpio);
      return id;
    }

    async function obtenerOCrearMarca(nombre) {
      const limpio = quitarAcentos(String(nombre || '').trim());
      if (!limpio) return null;
      const existente = await db.prepare('SELECT id_marca FROM marcas WHERE marca = ?').get(limpio);
      if (existente) return existente.id_marca;
      const id = await generarSiguienteIdConPrefijo('marcas', 'id_marca', 'M-');
      await db.prepare('INSERT INTO marcas (id_marca, marca) VALUES (?, ?)').run(id, limpio);
      marcasCreadas.add(limpio);
      return id;
    }

    for (let indice = 0; indice < registros.length; indice++) {
      const registro = registros[indice];
      const numeroFila = indice + 2;
      try {
        if (!registro.item) throw new Error('item es requerido');
        if (!registro.categoria) throw new Error('categoria es requerida');
        if (!registro.linea) throw new Error('linea es requerida');
        if (!registro.marca) throw new Error('marca es requerida');

        const precioUsd = numeroOpcional(registro.precio_usd);
        if (!registro.precio_usd) throw new Error('precio_usd es requerido');
        if (precioUsd === undefined) throw new Error('precio_usd debe ser numerico');

        const precioMxn = registro.precio_mxn ? numeroOpcional(registro.precio_mxn) : null;
        if (precioMxn === undefined) throw new Error('precio_mxn debe ser numerico');

        const datos = {
          item: registro.item,
          descripcion: registro.descripcion || null,
          categoria_id: registro.categoria ? await obtenerOCrearCategoria(registro.categoria) : null,
          linea_id: registro.linea ? await obtenerOCrearLinea(registro.linea) : null,
          marca_id: registro.marca ? await obtenerOCrearMarca(registro.marca) : null,
          precio_usd: precioUsd,
          precio_mxn: precioMxn,
        };

        const existeProducto = await db.prepare('SELECT item FROM productos WHERE item = ?').get(registro.item);
        if (existeProducto) {
          await db.prepare(`
            UPDATE productos SET descripcion = @descripcion, categoria_id = @categoria_id, linea_id = @linea_id,
              marca_id = @marca_id, precio_usd = @precio_usd, precio_mxn = @precio_mxn
            WHERE item = @item
          `).run(datos);
          actualizadas++;
        } else {
          await db.prepare(`
            INSERT INTO productos (item, descripcion, categoria_id, linea_id, marca_id, precio_usd, precio_mxn)
            VALUES (@item, @descripcion, @categoria_id, @linea_id, @marca_id, @precio_usd, @precio_mxn)
          `).run(datos);
          insertadas++;
        }
      } catch (e) {
        errores.push({ fila: numeroFila, id: registro.item || '(sin item)', error: e.message });
      }
    }

    return {
      insertadas, actualizadas, errores,
      categoriasCreadas: [...categoriasCreadas], lineasCreadas: [...lineasCreadas], marcasCreadas: [...marcasCreadas],
    };
  });

  res.json({ total: registros.length, ...resultado });
}));

// ---------- Cotizaciones: Etapa del Negocio (catalogo) ----------

app.get('/api/etapas-negocio', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  res.json(await db.prepare('SELECT * FROM etapas_negocio ORDER BY orden NULLS LAST, id_etapa').all());
}));

app.post('/api/etapas-negocio', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const etapa = quitarAcentos((req.body.etapa || '').trim());
  if (!etapa) return res.status(400).json({ errores: ['etapa es requerida'] });

  try {
    // Una etapa agregada a mano (fuera de las 6 del pipeline mas Ganado/Perdido) se coloca al
    // final del orden de despliegue, sin probabilidad asignada todavia.
    const { siguienteOrden } = await db.prepare('SELECT COALESCE(MAX(orden), 0) + 1 AS "siguienteOrden" FROM etapas_negocio').get();
    const info = await db.prepare('INSERT INTO etapas_negocio (etapa, orden) VALUES (?, ?)').run(etapa, siguienteOrden);
    res.status(201).json(await db.prepare('SELECT * FROM etapas_negocio WHERE id_etapa = ?').get(info.lastInsertRowid));
  } catch (e) {
    res.status(400).json({ errores: ['Esa etapa ya existe'] });
  }
}));

app.put('/api/etapas-negocio/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const etapa = quitarAcentos((req.body.etapa || '').trim());
  if (!etapa) return res.status(400).json({ errores: ['etapa es requerida'] });

  const existente = await db.prepare('SELECT * FROM etapas_negocio WHERE id_etapa = ?').get(req.params.id);
  if (!existente) return res.status(404).json({ error: 'Etapa no encontrada' });

  try {
    await db.prepare('UPDATE etapas_negocio SET etapa = ? WHERE id_etapa = ?').run(etapa, req.params.id);
    res.json(await db.prepare('SELECT * FROM etapas_negocio WHERE id_etapa = ?').get(req.params.id));
  } catch (e) {
    res.status(400).json({ errores: ['Esa etapa ya existe'] });
  }
}));

app.delete('/api/etapas-negocio/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const enUso = await contarNegociosQueUsan('etapa_id', req.params.id);
  if (enUso > 0) {
    return res.status(400).json({ errores: [`No se puede borrar: ${enUso} negocio(s) usan esta etapa.`] });
  }
  const info = await db.prepare('DELETE FROM etapas_negocio WHERE id_etapa = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Etapa no encontrada' });
  res.status(204).end();
}));

// ---------- Cotizaciones: Negocios ----------
// Un negocio puede tener varias cotizaciones asociadas. Importe USD/MXN es la sumatoria del
// Sub Total de sus cotizaciones, agrupada por moneda.

const SELECT_NEGOCIOS = `
  SELECT n.*, TRIM(c.nombre || ' ' || COALESCE(c.apellido, '')) AS contacto_nombre, e.etapa AS etapa_nombre,
    e.orden AS etapa_orden, e.probabilidad AS etapa_probabilidad
  FROM negocios n
  LEFT JOIN contactos c ON c.id_contacto = n.contacto_id
  LEFT JOIN etapas_negocio e ON e.id_etapa = n.etapa_id
`;

// Estatus de un negocio: "Vencido" si su Cierre estimado ya paso, o si TODAS sus cotizaciones
// estan vencidas; si tiene al menos una cotizacion vigente (o no tiene cotizaciones ni fecha
// de cierre capturada), el negocio es "Vigente".
async function estatusNegocio(negocioId, fechaEstimadaCierre) {
  if (fechaEstimadaCierre && estatusCotizacion(fechaEstimadaCierre) === 'Vencido') return 'Vencido';
  const vencimientos = await db.prepare('SELECT fecha_vencimiento FROM cotizaciones WHERE negocio_id = ?').all(negocioId);
  if (vencimientos.length === 0) return 'Vigente';
  const todasVencidas = vencimientos.every((v) => estatusCotizacion(v.fecha_vencimiento) === 'Vencido');
  return todasVencidas ? 'Vencido' : 'Vigente';
}

async function negocioConImportes(fila) {
  if (!fila) return fila;
  const importes = await db.prepare(`
    SELECT moneda, SUM(subtotal) AS importe
    FROM cotizaciones WHERE negocio_id = ?
    GROUP BY moneda
  `).all(fila.id_negocio);
  const importeUsd = importes.find((i) => i.moneda === 'USD');
  const importeMxn = importes.find((i) => i.moneda === 'MXN');
  const tienePendiente = await db.prepare('SELECT 1 FROM pendientes WHERE negocio_id = ? LIMIT 1').get(fila.id_negocio);
  return {
    ...fila,
    importe_usd: importeUsd ? importeUsd.importe : 0,
    importe_mxn: importeMxn ? importeMxn.importe : 0,
    estatus: await estatusNegocio(fila.id_negocio, fila.fecha_estimada_cierre),
    tiene_tarea_activa: Boolean(tienePendiente),
  };
}

// Version en lote de negocioConImportes: dos consultas para todos los negocios en vez de
// dos por negocio (evita N+1 viajes de red).
async function negociosConImportesBatch(filas) {
  const negocioIds = filas.map((f) => f.id_negocio);
  if (!negocioIds.length) return [];

  const [importes, vencimientos, conTarea] = await Promise.all([
    db.prepare(`
      SELECT negocio_id, moneda, SUM(subtotal) AS importe
      FROM cotizaciones WHERE negocio_id = ANY(?)
      GROUP BY negocio_id, moneda
    `).all(negocioIds),
    db.prepare('SELECT negocio_id, fecha_vencimiento FROM cotizaciones WHERE negocio_id = ANY(?)').all(negocioIds),
    db.prepare('SELECT DISTINCT negocio_id FROM pendientes WHERE negocio_id = ANY(?)').all(negocioIds),
  ]);

  const importesPorNegocio = new Map();
  for (const i of importes) {
    if (!importesPorNegocio.has(i.negocio_id)) importesPorNegocio.set(i.negocio_id, {});
    importesPorNegocio.get(i.negocio_id)[i.moneda] = i.importe;
  }
  const vencimientosPorNegocio = new Map();
  for (const v of vencimientos) {
    if (!vencimientosPorNegocio.has(v.negocio_id)) vencimientosPorNegocio.set(v.negocio_id, []);
    vencimientosPorNegocio.get(v.negocio_id).push(v.fecha_vencimiento);
  }
  const idsConTarea = new Set(conTarea.map((f) => f.negocio_id));

  return filas.map((fila) => {
    const importesNegocio = importesPorNegocio.get(fila.id_negocio) || {};
    const vencimientosNegocio = vencimientosPorNegocio.get(fila.id_negocio) || [];
    const estatus = (fila.fecha_estimada_cierre && estatusCotizacion(fila.fecha_estimada_cierre) === 'Vencido')
      ? 'Vencido'
      : (vencimientosNegocio.length === 0
        ? 'Vigente'
        : (vencimientosNegocio.every((v) => estatusCotizacion(v) === 'Vencido') ? 'Vencido' : 'Vigente'));
    return {
      ...fila,
      importe_usd: importesNegocio.USD || 0,
      importe_mxn: importesNegocio.MXN || 0,
      estatus,
      tiene_tarea_activa: idsConTarea.has(fila.id_negocio),
    };
  });
}

app.get('/api/negocios', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const negocios = req.session.esAdmin
    ? await db.prepare(`${SELECT_NEGOCIOS} ORDER BY n.creado_en DESC`).all()
    : await db.prepare(`${SELECT_NEGOCIOS} WHERE n.usuario_id = ? ORDER BY n.creado_en DESC`).all(req.session.usuarioId);
  res.json(await negociosConImportesBatch(negocios));
}));

app.post('/api/negocios', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const negocio = (req.body.negocio || '').trim();
  if (!negocio) return res.status(400).json({ errores: ['negocio es requerido'] });
  if (!(await referenciaPropia('contactos', 'id_contacto', req.body.contacto_id, req))) {
    return res.status(400).json({ errores: ['El contacto seleccionado no existe'] });
  }

  const id = await generarIdNegocio();
  await db.prepare(`
    INSERT INTO negocios (id_negocio, negocio, contacto_id, etapa_id, motivo_perdida, usuario_id, fecha_estimada_cierre) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, negocio, req.body.contacto_id || null, req.body.etapa_id || null, (req.body.motivo_perdida || '').trim() || null,
    req.session.usuarioId, req.body.fecha_estimada_cierre || null
  );

  res.status(201).json(await negocioConImportes(await db.prepare(`${SELECT_NEGOCIOS} WHERE n.id_negocio = ?`).get(id)));
}));

app.put('/api/negocios/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const existente = await db.prepare('SELECT * FROM negocios WHERE id_negocio = ?').get(req.params.id);
  if (!existente || !esDueno(existente, req)) return res.status(404).json({ error: 'Negocio no encontrado' });

  const negocio = (req.body.negocio || '').trim();
  if (!negocio) return res.status(400).json({ errores: ['negocio es requerido'] });
  if (!(await referenciaPropia('contactos', 'id_contacto', req.body.contacto_id, req))) {
    return res.status(400).json({ errores: ['El contacto seleccionado no existe'] });
  }

  await db.prepare(`
    UPDATE negocios SET negocio = ?, contacto_id = ?, etapa_id = ?, motivo_perdida = ?, fecha_estimada_cierre = ? WHERE id_negocio = ?
  `).run(
    negocio, req.body.contacto_id || null, req.body.etapa_id || null, (req.body.motivo_perdida || '').trim() || null,
    req.body.fecha_estimada_cierre || null, req.params.id
  );

  res.json(await negocioConImportes(await db.prepare(`${SELECT_NEGOCIOS} WHERE n.id_negocio = ?`).get(req.params.id)));
}));

// Borrar un negocio SI se permite aunque tenga cotizaciones: es la unica forma de eliminar su
// ultima cotizacion, ya que un negocio no puede quedarse sin ninguna (ver DELETE /api/cotizaciones).
// Al borrar el negocio se borran tambien todas sus cotizaciones (y sus partidas, en cascada).
app.delete('/api/negocios/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const negocio = await db.prepare('SELECT * FROM negocios WHERE id_negocio = ?').get(req.params.id);
  if (!negocio || !esDueno(negocio, req)) return res.status(404).json({ error: 'Negocio no encontrado' });

  await transaction(async (db) => {
    await db.prepare('DELETE FROM cotizaciones WHERE negocio_id = ?').run(req.params.id);
    await db.prepare('DELETE FROM negocios WHERE id_negocio = ?').run(req.params.id);
  });

  res.status(204).end();
}));

// Notas de seguimiento de un negocio: bitacora de solo agregar (sin editar/borrar), sin
// limite de longitud, cada una con su fecha y hora de captura.
app.get('/api/negocios/:id/notas', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const negocio = await db.prepare('SELECT * FROM negocios WHERE id_negocio = ?').get(req.params.id);
  if (!negocio || !esDueno(negocio, req)) return res.status(404).json({ error: 'Negocio no encontrado' });

  const notas = await db.prepare(`
    SELECT * FROM negocio_notas WHERE negocio_id = ? ORDER BY creado_en DESC, id DESC
  `).all(req.params.id);
  res.json(notas);
}));

app.post('/api/negocios/:id/notas', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const nota = (req.body.nota || '').trim();
  if (!nota) return res.status(400).json({ errores: ['nota es requerida'] });

  const negocio = await db.prepare('SELECT * FROM negocios WHERE id_negocio = ?').get(req.params.id);
  if (!negocio || !esDueno(negocio, req)) return res.status(404).json({ error: 'Negocio no encontrado' });

  const info = await db.prepare('INSERT INTO negocio_notas (negocio_id, nota) VALUES (?, ?)').run(req.params.id, nota);
  res.status(201).json(await db.prepare('SELECT * FROM negocio_notas WHERE id = ?').get(info.lastInsertRowid));
}));

// ---------- Cotizaciones ----------
// Regla: una cotizacion usa una sola moneda para todas sus partidas. El Precio Unitario de
// cada partida se sugiere desde el Catalogo de Productos (precio_usd o precio_mxn segun la
// moneda de la cotizacion) pero se puede editar libremente en la captura.

const SELECT_COTIZACIONES = `
  SELECT q.*, n.negocio AS negocio_nombre, n.fecha_estimada_cierre AS negocio_fecha_estimada_cierre,
    TRIM(c.nombre || ' ' || COALESCE(c.apellido, '')) AS contacto_nombre,
    c.correo_electronico AS contacto_correo, d.destino AS destino_nombre,
    r.representante AS representante_nombre, r.correo_electronico AS representante_correo, r.celular AS representante_celular,
    r.firma AS representante_firma
  FROM cotizaciones q
  LEFT JOIN negocios n ON n.id_negocio = q.negocio_id
  LEFT JOIN contactos c ON c.id_contacto = q.contacto_id
  LEFT JOIN destinos d ON d.id_destino = q.destino_id
  LEFT JOIN representantes r ON r.id_representante = q.representante_id
`;

// Estatus de una fecha: "Vencido" si hoy es posterior a ella, "Vigente" en cualquier otro caso
// (incluida la ausencia de fecha). Se reutiliza tanto para el vencimiento de una cotizacion
// como para el Cierre estimado de un negocio.
function estatusCotizacion(fechaVencimiento) {
  if (!fechaVencimiento) return 'Vigente';
  // Hora de Mexico (America/Mexico_City), no UTC de Node: evita que "hoy" se adelante un dia
  // por la tarde/noche en Mexico (ver misma nota en /api/panel/resumen).
  const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' });
  return hoy > fechaVencimiento ? 'Vencido' : 'Vigente';
}

// Una cotizacion se ve Vencida por su propia Fecha de vencimiento, o si el negocio al que
// pertenece ya paso su Cierre estimado (un negocio vencido "arrastra" a todas sus cotizaciones,
// aunque alguna todavia no llegue a su propia fecha de vencimiento).
function conEstatus(fila) {
  const negocioVencido = fila.negocio_fecha_estimada_cierre
    && estatusCotizacion(fila.negocio_fecha_estimada_cierre) === 'Vencido';
  const estatus = negocioVencido ? 'Vencido' : estatusCotizacion(fila.fecha_vencimiento);
  return { ...fila, estatus };
}

async function itemsDeCotizacion(cotizacionId) {
  const filas = await db.prepare(`
    SELECT ci.*, p.descripcion AS producto_descripcion
    FROM cotizacion_items ci
    LEFT JOIN productos p ON p.item = ci.producto_item
    WHERE ci.cotizacion_id = ?
    ORDER BY ci.id
  `).all(cotizacionId);
  return filas.map((it) => {
    const total = it.cantidad * it.precio_unitario;
    const gravable = it.causa_impuesto !== false;
    const impuestoPorcentaje = gravable ? 16 : 0;
    const impuestoMonto = gravable ? total * 0.16 : 0;
    return { ...it, total, impuesto_porcentaje: impuestoPorcentaje, impuesto_monto: impuestoMonto, total_con_impuesto: total + impuestoMonto };
  });
}

async function cotizacionConDetalle(id) {
  const cabecera = await db.prepare(`${SELECT_COTIZACIONES} WHERE q.id_cotizacion = ?`).get(id);
  if (!cabecera) return null;
  return {
    ...conEstatus(cabecera),
    items: await itemsDeCotizacion(id),
    ordenes: await ordenesDeCotizacion(id),
    destinos: await destinosDeCotizacion(id),
  };
}

// Ordenes ya asociadas a una cotizacion (ordenes.cotizacion_id), tipicamente al marcarla como
// Ganada: el pedido real del cliente, generado a partir de esta cotizacion.
async function ordenesDeCotizacion(cotizacionId) {
  return db.prepare(`${SELECT_ORDENES} WHERE o.cotizacion_id = ? ORDER BY o.fecha`).all(cotizacionId);
}

async function validarItems(items) {
  if (!Array.isArray(items) || items.length === 0) return ['Agrega al menos un producto'];
  for (const it of items) {
    if (!it.producto_item) return ['Cada partida debe tener un producto'];
    if (!(await db.prepare('SELECT 1 FROM productos WHERE item = ?').get(it.producto_item))) {
      return [`No existe un producto con el código "${it.producto_item}"`];
    }
    if (!(Number(it.cantidad) > 0)) return ['La cantidad de cada partida debe ser mayor a 0'];
    if (Number(it.precio_unitario) < 0 || Number.isNaN(Number(it.precio_unitario))) {
      return ['El precio unitario de cada partida debe ser un numero valido'];
    }
    if (it.observaciones_item && it.observaciones_item.length > 100) {
      return ['Las observaciones de cada partida deben tener 100 caracteres o menos'];
    }
  }
  return [];
}

// Si TODAS las cotizaciones de un negocio quedan en etapa "Ganada" (y tiene al menos una),
// el negocio avanza automaticamente a la etapa del catalogo cuyo nombre contenga "ganado"
// (ej. "Cierre Ganado"). Es de un solo sentido: no revierte la etapa si despues deja de
// cumplirse la condicion (ej. se agrega una cotizacion nueva en Negociacion).
async function avanzarNegocioSiTodoGanado(db, negocioId) {
  if (!negocioId) return;
  const cotizaciones = await db.prepare('SELECT etapa FROM cotizaciones WHERE negocio_id = ?').all(negocioId);
  if (!cotizaciones.length || !cotizaciones.every((c) => c.etapa === 'Ganada')) return;

  const etapaGanada = await db.prepare("SELECT id_etapa FROM etapas_negocio WHERE etapa ILIKE '%ganado%' ORDER BY id_etapa LIMIT 1").get();
  if (!etapaGanada) return;

  await db.prepare('UPDATE negocios SET etapa_id = ? WHERE id_negocio = ? AND etapa_id IS DISTINCT FROM ?')
    .run(etapaGanada.id_etapa, negocioId, etapaGanada.id_etapa);
}

// Espejo de avanzarNegocioSiTodoGanado: si TODAS las cotizaciones de un negocio quedan en
// "Perdida" (y tiene al menos una), el negocio avanza a "Cierre Perdido". Igual de un solo
// sentido: no revierte si despues se agrega una cotizacion nueva en Negociacion.
async function avanzarNegocioSiTodoPerdido(db, negocioId) {
  if (!negocioId) return;
  const cotizaciones = await db.prepare('SELECT etapa FROM cotizaciones WHERE negocio_id = ?').all(negocioId);
  if (!cotizaciones.length || !cotizaciones.every((c) => c.etapa === 'Perdida')) return;

  const etapaPerdida = await db.prepare("SELECT id_etapa FROM etapas_negocio WHERE etapa ILIKE '%perdido%' ORDER BY id_etapa LIMIT 1").get();
  if (!etapaPerdida) return;

  await db.prepare('UPDATE negocios SET etapa_id = ? WHERE id_negocio = ? AND etapa_id IS DISTINCT FROM ?')
    .run(etapaPerdida.id_etapa, negocioId, etapaPerdida.id_etapa);
}

// Una cotizacion puede aplicar a varios Hoteles/Locales del mismo contacto (mismos productos y
// precio, ej. una cadena renovando pantallas en varias propiedades a la vez). cotizacion_destinos
// es la fuente de verdad para "a que hoteles aplica"; destino_id en cotizaciones se mantiene como
// el primero de la lista, por compatibilidad con lo que ya lo usa como valor unico (PDF, filtros
// simples, datos historicos).
async function destinosDeCotizacion(cotizacionId) {
  return db.prepare(`
    SELECT d.id_destino, d.destino FROM cotizacion_destinos cd
    JOIN destinos d ON d.id_destino = cd.destino_id
    WHERE cd.cotizacion_id = ?
    ORDER BY d.destino
  `).all(cotizacionId);
}

async function reemplazarDestinosCotizacion(db, cotizacionId, destinoIds) {
  await db.prepare('DELETE FROM cotizacion_destinos WHERE cotizacion_id = ?').run(cotizacionId);
  for (const destinoId of destinoIds || []) {
    await db.prepare('INSERT INTO cotizacion_destinos (cotizacion_id, destino_id) VALUES (?, ?) ON CONFLICT (cotizacion_id, destino_id) DO NOTHING')
      .run(cotizacionId, destinoId);
  }
}

async function guardarItems(db, cotizacionId, items) {
  await db.prepare('DELETE FROM cotizacion_items WHERE cotizacion_id = ?').run(cotizacionId);
  for (const it of items) {
    await db.prepare(`
      INSERT INTO cotizacion_items (cotizacion_id, producto_item, cantidad, precio_unitario, causa_impuesto, observaciones_item) VALUES (?, ?, ?, ?, ?, ?)
    `).run(cotizacionId, it.producto_item, Number(it.cantidad), Number(it.precio_unitario), it.causa_impuesto !== false, (it.observaciones_item || '').trim() || null);
  }
}

app.get('/api/cotizaciones', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const condiciones = [];
  const parametros = [];
  if (req.query.negocio) {
    condiciones.push('q.negocio_id = ?');
    parametros.push(req.query.negocio);
  }
  if (!req.session.esAdmin) {
    condiciones.push('q.usuario_id = ?');
    parametros.push(req.session.usuarioId);
  }
  const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
  const filas = await db.prepare(`${SELECT_COTIZACIONES} ${where} ORDER BY q.creado_en DESC`).all(...parametros);

  // Un solo query agregado (no una consulta por cotizacion) para saber si cada una tiene alguna
  // solicitud a proveedor todavia Pendiente, y mostrarlo en el listado sin ir cotizacion por
  // cotizacion a preguntarlo.
  const solicitudesPorCotizacion = await db.prepare(`
    SELECT cotizacion_id, bool_or(estatus = 'Pendiente') AS tiene_pendiente
    FROM solicitudes_proveedor
    GROUP BY cotizacion_id
  `).all();
  const mapaSolicitudes = new Map(solicitudesPorCotizacion.map((s) => [s.cotizacion_id, s.tiene_pendiente]));

  res.json(filas.map(conEstatus).map((c) => ({
    ...c,
    solicitud_proveedor_estatus: mapaSolicitudes.has(c.id_cotizacion)
      ? (mapaSolicitudes.get(c.id_cotizacion) ? 'Pendiente' : 'OK')
      : null,
  })));
}));

app.get('/api/cotizaciones/:id', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const cotizacion = await cotizacionConDetalle(req.params.id);
  if (!cotizacion || !esDueno(cotizacion, req)) return res.status(404).json({ error: 'Cotizacion no encontrada' });
  res.json(cotizacion);
}));

// Valida los campos de texto de captura libre (Metodo de pago, Lugar y Tiempo de entrega) y
// la Fecha de vencimiento (si se envia, debe ser una fecha AAAA-MM-DD valida).
function validarCamposCotizacion(body) {
  const errores = [];
  if (body.metodo_pago && String(body.metodo_pago).trim().length > 50) {
    errores.push('metodo_pago no puede tener mas de 50 caracteres');
  }
  if (body.lugar_entrega && String(body.lugar_entrega).trim().length > 50) {
    errores.push('lugar_entrega no puede tener mas de 50 caracteres');
  }
  if (body.tiempo_entrega && String(body.tiempo_entrega).trim().length > 50) {
    errores.push('tiempo_entrega no puede tener mas de 50 caracteres');
  }
  if (body.fecha_vencimiento && !/^\d{4}-\d{2}-\d{2}$/.test(body.fecha_vencimiento)) {
    errores.push('fecha_vencimiento debe tener el formato AAAA-MM-DD');
  }
  if (body.fecha_seguimiento && !/^\d{4}-\d{2}-\d{2}$/.test(body.fecha_seguimiento)) {
    errores.push('fecha_seguimiento debe tener el formato AAAA-MM-DD');
  }
  if (body.descuento_tipo && !['porcentaje', 'monto'].includes(body.descuento_tipo)) {
    errores.push('descuento_tipo debe ser porcentaje o monto');
  }
  if (body.descuento_valor !== undefined && (Number.isNaN(Number(body.descuento_valor)) || Number(body.descuento_valor) < 0)) {
    errores.push('descuento_valor debe ser un numero mayor o igual a 0');
  }
  return errores;
}

app.post('/api/cotizaciones', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const nombre = (req.body.nombre || '').trim();
  if (!nombre) return res.status(400).json({ errores: ['nombre es requerido'] });
  if (!['USD', 'MXN'].includes(req.body.moneda)) return res.status(400).json({ errores: ['moneda debe ser USD o MXN'] });
  const etapa = req.body.etapa || 'Negociacion';
  if (!['Pendiente', 'Negociacion', 'Ganada', 'Perdida'].includes(etapa)) {
    return res.status(400).json({ errores: ['etapa debe ser Pendiente, Negociacion, Ganada o Perdida'] });
  }

  // El negocio ahora es opcional: se reserva para proyectos a largo plazo que ameritan seguir
  // varias cotizaciones como un solo trato; una cotizacion suelta no necesita uno.
  if (req.body.negocio_id) {
    const negocio = await db.prepare('SELECT * FROM negocios WHERE id_negocio = ?').get(req.body.negocio_id);
    if (!negocio || !esDueno(negocio, req)) return res.status(400).json({ errores: ['El negocio seleccionado no existe'] });
  }
  if (!(await referenciaPropia('contactos', 'id_contacto', req.body.contacto_id, req))) {
    return res.status(400).json({ errores: ['El contacto seleccionado no existe'] });
  }

  // Una cotizacion puede aplicar a varios Hoteles/Locales (destino_ids); se acepta tambien el
  // singular destino_id por compatibilidad con quien lo siga mandando asi.
  const destinoIds = Array.isArray(req.body.destino_ids)
    ? [...new Set(req.body.destino_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))]
    : (req.body.destino_id ? [Number(req.body.destino_id)] : []);
  for (const destinoId of destinoIds) {
    if (!(await referenciaPropia('destinos', 'id_destino', destinoId, req))) {
      return res.status(400).json({ errores: ['Uno de los hoteles/locales seleccionados no existe'] });
    }
  }

  const erroresItems = await validarItems(req.body.items);
  if (erroresItems.length) return res.status(400).json({ errores: erroresItems });

  const erroresCampos = validarCamposCotizacion(req.body);
  if (erroresCampos.length) return res.status(400).json({ errores: erroresCampos });

  const descuentoTipo = req.body.descuento_tipo === 'monto' ? 'monto' : 'porcentaje';
  const descuentoValor = Number(req.body.descuento_valor) || 0;
  // descuento_porcentaje solo tiene sentido cuando el descuento se aplica como %; cuando se
  // aplica como importe fijo se guarda en 0 para no mostrar un "(X%)" que no aplica.
  const descuentoPorcentajeGuardado = descuentoTipo === 'porcentaje' ? descuentoValor : 0;
  const { subtotal, descuentoMonto, iva, granTotal } = calcularTotalesCotizacion(req.body.items, { tipo: descuentoTipo, valor: descuentoValor });
  const id = await generarIdCotizacion();

  // fecha_cierre = cuando se gano/perdio (no cuando se creo), para que "Cotizaciones ganadas/
  // perdidas" del panel cuenten por el periodo en que se cerro el trato, no por el de creacion
  // (una cotizacion creada hace un mes y ganada hoy debe contar como ganada "esta semana").
  const fechaCierreInicial = ['Ganada', 'Perdida'].includes(etapa);

  await transaction(async (db) => {
    await db.prepare(`
      INSERT INTO cotizaciones (
        id_cotizacion, negocio_id, nombre, contacto_id, destino_id, moneda, etapa,
        descuento_tipo, descuento_porcentaje, subtotal, descuento_monto, iva, gran_total, fecha_creacion,
        fecha_vencimiento, fecha_seguimiento, metodo_pago, lugar_entrega, tiempo_entrega, observaciones,
        usuario_id, representante_id, mostrar_totales, fecha_cierre
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (CURRENT_DATE)::text, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${fechaCierreInicial ? '(CURRENT_DATE)::text' : 'NULL'})
    `).run(
      id, req.body.negocio_id, nombre, req.body.contacto_id || null, destinoIds[0] || null, req.body.moneda, etapa,
      descuentoTipo, descuentoPorcentajeGuardado, subtotal, descuentoMonto, iva, granTotal,
      req.body.fecha_vencimiento || null,
      req.body.fecha_seguimiento || null,
      (req.body.metodo_pago || '').trim() || null,
      (req.body.lugar_entrega || '').trim() || null,
      (req.body.tiempo_entrega || '').trim() || null,
      (req.body.observaciones || '').trim() || null,
      req.session.usuarioId,
      req.body.representante_id || null,
      req.body.mostrar_totales !== false
    );
    await guardarItems(db, id, req.body.items);
    await reemplazarDestinosCotizacion(db, id, destinoIds);
    await avanzarNegocioSiTodoGanado(db, req.body.negocio_id);
    await avanzarNegocioSiTodoPerdido(db, req.body.negocio_id);
  });

  res.status(201).json(await cotizacionConDetalle(id));
}));

app.put('/api/cotizaciones/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const existente = await db.prepare('SELECT * FROM cotizaciones WHERE id_cotizacion = ?').get(req.params.id);
  if (!existente || !esDueno(existente, req)) return res.status(404).json({ error: 'Cotizacion no encontrada' });

  const nombre = (req.body.nombre || '').trim();
  if (!nombre) return res.status(400).json({ errores: ['nombre es requerido'] });
  if (!['USD', 'MXN'].includes(req.body.moneda)) return res.status(400).json({ errores: ['moneda debe ser USD o MXN'] });
  const etapa = req.body.etapa || 'Negociacion';
  if (!['Pendiente', 'Negociacion', 'Ganada', 'Perdida'].includes(etapa)) {
    return res.status(400).json({ errores: ['etapa debe ser Pendiente, Negociacion, Ganada o Perdida'] });
  }

  // El negocio ahora es opcional (ver nota en el POST): solo se valida si se mando alguno.
  if (req.body.negocio_id) {
    const negocio = await db.prepare('SELECT * FROM negocios WHERE id_negocio = ?').get(req.body.negocio_id);
    if (!negocio || !esDueno(negocio, req)) return res.status(400).json({ errores: ['El negocio seleccionado no existe'] });
  }
  if (!(await referenciaPropia('contactos', 'id_contacto', req.body.contacto_id, req))) {
    return res.status(400).json({ errores: ['El contacto seleccionado no existe'] });
  }

  const destinoIds = Array.isArray(req.body.destino_ids)
    ? [...new Set(req.body.destino_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))]
    : (req.body.destino_id ? [Number(req.body.destino_id)] : []);
  for (const destinoId of destinoIds) {
    if (!(await referenciaPropia('destinos', 'id_destino', destinoId, req))) {
      return res.status(400).json({ errores: ['Uno de los hoteles/locales seleccionados no existe'] });
    }
  }

  const erroresItems = await validarItems(req.body.items);
  if (erroresItems.length) return res.status(400).json({ errores: erroresItems });

  const erroresCampos = validarCamposCotizacion(req.body);
  if (erroresCampos.length) return res.status(400).json({ errores: erroresCampos });

  const descuentoTipo = req.body.descuento_tipo === 'monto' ? 'monto' : 'porcentaje';
  const descuentoValor = Number(req.body.descuento_valor) || 0;
  const descuentoPorcentajeGuardado = descuentoTipo === 'porcentaje' ? descuentoValor : 0;
  const { subtotal, descuentoMonto, iva, granTotal } = calcularTotalesCotizacion(req.body.items, { tipo: descuentoTipo, valor: descuentoValor });

  // fecha_cierre = cuando se gano/perdio, no cuando se creo (ver nota en el POST). Solo se toca
  // si la etapa realmente cambia de/hacia Ganada o Perdida en esta edicion; si ya estaba en esa
  // etapa y se guarda de nuevo sin cambiarla, se conserva la fecha_cierre original.
  let fechaCierreSql = 'fecha_cierre';
  if (etapa !== existente.etapa) {
    fechaCierreSql = ['Ganada', 'Perdida'].includes(etapa) ? '(CURRENT_DATE)::text' : 'NULL';
  }

  await transaction(async (db) => {
    await db.prepare(`
      UPDATE cotizaciones SET
        negocio_id = ?, nombre = ?, contacto_id = ?, destino_id = ?, moneda = ?, etapa = ?,
        descuento_tipo = ?, descuento_porcentaje = ?, subtotal = ?, descuento_monto = ?, iva = ?, gran_total = ?,
        fecha_vencimiento = ?, fecha_seguimiento = ?, metodo_pago = ?, lugar_entrega = ?,
        tiempo_entrega = ?, observaciones = ?, representante_id = ?, mostrar_totales = ?, fecha_cierre = ${fechaCierreSql}
      WHERE id_cotizacion = ?
    `).run(
      req.body.negocio_id, nombre, req.body.contacto_id || null, destinoIds[0] || null, req.body.moneda, etapa,
      descuentoTipo, descuentoPorcentajeGuardado, subtotal, descuentoMonto, iva, granTotal,
      req.body.fecha_vencimiento || null,
      req.body.fecha_seguimiento || null,
      (req.body.metodo_pago || '').trim() || null,
      (req.body.lugar_entrega || '').trim() || null,
      (req.body.tiempo_entrega || '').trim() || null,
      (req.body.observaciones || '').trim() || null,
      req.body.representante_id || null,
      req.body.mostrar_totales !== false,
      req.params.id
    );
    await guardarItems(db, req.params.id, req.body.items);
    await reemplazarDestinosCotizacion(db, req.params.id, destinoIds);
    await avanzarNegocioSiTodoGanado(db, req.body.negocio_id);
    await avanzarNegocioSiTodoPerdido(db, req.body.negocio_id);
  });

  res.json(await cotizacionConDetalle(req.params.id));
}));

// Marca una cotizacion como Ganada o Perdida sin pasar por el formulario completo de edicion
// (no requiere reenviar partidas, negocio, moneda, etc.). Perdida acepta un motivo en texto
// libre, igual que el de Negocios. Al confirmar, se revisa si el negocio completo debe avanzar
// a "Cierre Ganado" (mismo criterio que al guardar la cotizacion desde el formulario).
app.put('/api/cotizaciones/:id/etapa', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const cotizacion = await db.prepare('SELECT * FROM cotizaciones WHERE id_cotizacion = ?').get(req.params.id);
  if (!cotizacion || !esDueno(cotizacion, req)) return res.status(404).json({ error: 'Cotizacion no encontrada' });

  const etapa = req.body.etapa;
  if (!['Ganada', 'Perdida'].includes(etapa)) {
    return res.status(400).json({ errores: ['etapa debe ser Ganada o Perdida'] });
  }
  const motivoPerdida = etapa === 'Perdida' ? (req.body.motivo_perdida || '').trim() || null : null;

  await transaction(async (db) => {
    // fecha_cierre siempre se refresca a hoy: este endpoint es en si mismo la accion de
    // cerrar la cotizacion, asi que cada vez que se llama representa un cierre nuevo (incluye
    // re-cerrar una que se habia reabierto a Negociacion).
    await db.prepare("UPDATE cotizaciones SET etapa = ?, motivo_perdida = ?, fecha_cierre = (CURRENT_DATE)::text WHERE id_cotizacion = ?")
      .run(etapa, motivoPerdida, req.params.id);
    await avanzarNegocioSiTodoGanado(db, cotizacion.negocio_id);
    await avanzarNegocioSiTodoPerdido(db, cotizacion.negocio_id);
  });

  res.json(await cotizacionConDetalle(req.params.id));
}));

// Un negocio no puede quedarse sin cotizaciones: si esta es la unica del negocio, no se puede
// borrar aqui (hay que borrar el negocio completo, que se lleva su ultima cotizacion consigo).
// Una cotizacion sin negocio (ahora opcional) no tiene nada que proteger, se borra directo.
app.delete('/api/cotizaciones/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const cotizacion = await db.prepare('SELECT * FROM cotizaciones WHERE id_cotizacion = ?').get(req.params.id);
  if (!cotizacion || !esDueno(cotizacion, req)) return res.status(404).json({ error: 'Cotizacion no encontrada' });

  if (cotizacion.negocio_id) {
    const totalDelNegocioFila = await db.prepare('SELECT COUNT(*) c FROM cotizaciones WHERE negocio_id = ?').get(cotizacion.negocio_id);
    if (Number(totalDelNegocioFila.c) <= 1) {
      return res.status(400).json({
        errores: ['No se puede borrar: es la única cotización de este negocio. Borra el negocio si deseas eliminarla.'],
      });
    }
  }

  await transaction(async (db) => {
    await db.prepare('DELETE FROM cotizaciones WHERE id_cotizacion = ?').run(req.params.id);
    await avanzarNegocioSiTodoGanado(db, cotizacion.negocio_id);
    await avanzarNegocioSiTodoPerdido(db, cotizacion.negocio_id);
  });
  res.status(204).end();
}));

// Ordenes candidatas para asociar a una cotizacion (tipicamente al marcarla como ganada): del
// mismo Hotel/Local (el destino, no el contacto individual que la firmo: la misma propiedad
// puede tener varios contactos cotizando/ordenando), con fecha igual o posterior a la de
// creacion de la cotizacion (la orden real se levanta el mismo dia que se gana o despues, no
// antes), y que no este Cancelada (una orden cancelada no es la venta real). Incluye las que ya
// estan asociadas A ESTA cotizacion (para mostrarlas pre-marcadas), pero no las que ya
// pertenecen a otra.
app.get('/api/cotizaciones/:id/ordenes-candidatas', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const cotizacion = await db.prepare('SELECT * FROM cotizaciones WHERE id_cotizacion = ?').get(req.params.id);
  if (!cotizacion || !esDueno(cotizacion, req)) return res.status(404).json({ error: 'Cotizacion no encontrada' });

  const ordenes = await db.prepare(`
    ${SELECT_ORDENES}
    WHERE o.destino_id IN (SELECT destino_id FROM cotizacion_destinos WHERE cotizacion_id = ?)
      AND o.fecha >= ? AND (o.cotizacion_id IS NULL OR o.cotizacion_id = ?)
      AND (ec.estatus IS NULL OR ec.estatus != 'Cancelado')
    ORDER BY o.fecha
  `).all(req.params.id, cotizacion.fecha_creacion, req.params.id);

  res.json(ordenes);
}));

// Guarda que ordenes quedan asociadas a esta cotizacion (el pedido real generado a partir de
// ella): las que vienen en orden_ids se marcan, y las que ya estaban asociadas pero ya no
// vienen en la lista se desasocian. Solo toca ordenes que son candidatas validas (algun
// Hotel/Local de los de esta cotizacion, fecha igual o posterior, no Cancelada, libres o ya de
// esta cotizacion) para no "robar" una orden que ya pertenece a otra.
app.put('/api/cotizaciones/:id/ordenes', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const cotizacion = await db.prepare('SELECT * FROM cotizaciones WHERE id_cotizacion = ?').get(req.params.id);
  if (!cotizacion || !esDueno(cotizacion, req)) return res.status(404).json({ error: 'Cotizacion no encontrada' });

  const ordenIds = Array.isArray(req.body.orden_ids) ? req.body.orden_ids.map(String) : [];

  await transaction(async (db) => {
    const candidatas = await db.prepare(`
      SELECT o.id FROM ordenes o
      LEFT JOIN estatus_catalogo ec ON ec.id_estatus = o.estatus_id
      WHERE o.destino_id IN (SELECT destino_id FROM cotizacion_destinos WHERE cotizacion_id = ?)
        AND o.fecha >= ? AND (o.cotizacion_id IS NULL OR o.cotizacion_id = ?)
        AND (ec.estatus IS NULL OR ec.estatus != 'Cancelado')
    `).all(req.params.id, cotizacion.fecha_creacion, req.params.id);
    const idsValidos = new Set(candidatas.map((o) => o.id));

    for (const ordenId of ordenIds) {
      if (!idsValidos.has(ordenId)) continue;
      await db.prepare('UPDATE ordenes SET cotizacion_id = ? WHERE id = ?').run(req.params.id, ordenId);
    }
    await db.prepare('UPDATE ordenes SET cotizacion_id = NULL WHERE cotizacion_id = ? AND NOT (id = ANY(?))')
      .run(req.params.id, ordenIds.length ? ordenIds : ['']);
  });

  res.json(await cotizacionConDetalle(req.params.id));
}));

// Mismos datos de emisor/empresa que usa la vista HTML de "Ver" (cotizaciones.js,
// EMISOR_COTIZACION), para que el PDF descargado se vea consistente con esa vista.
const EMISOR_COTIZACION = {
  nombre: 'Ramón Villanueva',
  puesto: 'Ventas',
  correo: 'rvillanueva@gonpal.com.mx',
  telefono: '+528183660778',
  empresa: 'Comercializadora Gonpal',
  direccion: 'Calle Tauro 205, Nueva Linda Vista, Guadalupe, N.L. 67110, México',
};

const MESES_LARGO_PDF = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
];

function fechaLargaPdf(fechaISO) {
  if (!fechaISO) return '-';
  const [y, m, d] = fechaISO.split('-').map(Number);
  return `${d} de ${MESES_LARGO_PDF[m - 1]} de ${y}`;
}

function referenciaCotizacionPdf(cotizacion) {
  const digitos = String(cotizacion.creado_en || '').replace(/\D/g, '');
  return digitos ? `${digitos}000` : cotizacion.id_cotizacion;
}

function formatoMoneda(valor) {
  const n = Number(valor) || 0;
  return `$${n.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatoCantidadPdf(valor) {
  const n = Number(valor) || 0;
  return Number.isInteger(n)
    ? n.toLocaleString('es-MX')
    : n.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Mismo texto legal que ya ve el cliente en la vista HTML "Ver cotizacion" (cotizaciones.js):
// se duplica aqui porque ese archivo corre en el navegador y este en el servidor, pero el
// contenido debe ser identico en ambos formatos.
const CONSIDERACIONES_OFERTA = [
  'Esta cotización se basa en las cantidades y modelos especificados por el cliente.',
  'Los precios están sujetos a cambio si se modifican las condiciones originales requeridas por el cliente.',
  'Los orden de compra debe coincidir y liquidarse en la moneda en que se ha cotizado. La factura se emitirá en la misma moneda.',
  'Envío: Si no se especifica cargo por flete, los precios incluyen envío a 1 solo punto en la República Mexicana. No incluye gastos no indicados en la cotización.',
];

const PUNTO_IMPORTANTE = [
  'Al momento de la entrega, el cliente debe verificar que los productos lleguen en condiciones óptimas. Una vez recibidos, serán responsabilidad del cliente. LA MERCANCÍA CON DAÑO DEBE REPORTARSE EN LAS PRIMERAS 24 HORAS DE LA RECEPCIÓN',
  'La información sobre las características de los productos a adquirir corresponde única y exclusivamente al cliente.',
  'Los modelos ofertados pueden ser sustituidos sin previo aviso por modelos de características idénticas o superiores.',
  'Las garantías para las pantallas LED ofertadas tienen una duración de 3 años, conforme al certificado de garantía incluido en el empaque del producto. La garantía de los productos varía según el modelo y marca.',
  'Los detalles de la garantía y su funcionamiento se encuentran en el certificado de garantía incluido en el empaque del producto.',
  'La garantía es limitada y no incluye condiciones especiales de servicio (como montaje, instalación y otros). Es importante verificar la mercancía al recibirla, ya que productos dañados o no son haberse reclamado antes no entran en garantía.',
  'Comercializadora Gonpal se deslinda de cualquier daño o perjuicio que el cliente pudiera tener derivado del uso inadecuado de los equipos cotizados/adquiridos.',
  'Una vez generada la orden de compra, esta no podrá ser cancelada ni modificada.',
];

const PDF_ROJO = '#c0392b';
const PDF_BANDA = '#fbf1ee';
const PDF_GRIS = '#6b7280';
const PDF_GRIS_LINEA = '#e7e2df';
const PDF_TINTA = '#1f2124';
const PDF_L = 50;
const PDF_W = 512;
const PDF_R = PDF_L + PDF_W;

function etiquetaSeccionPdf(doc, texto, { x = PDF_L, width = PDF_W, color = PDF_ROJO } = {}) {
  doc.font('Helvetica-Bold').fontSize(8.5).fillColor(color)
    .text(texto.toUpperCase(), x, doc.y, { width, characterSpacing: 0.6 });
  doc.fillColor(PDF_TINTA);
  doc.moveDown(0.35);
}

// Escribe una lista numerada con sangria francesa (numero + parrafo), respetando saltos de
// pagina para no cortar un punto de las condiciones legales a la mitad.
function listaNumeradaPdf(doc, items, { x = PDF_L, width = PDF_W, fontSize = 8, color = '#4b4b4b', gap = 6, indent = 15 } = {}) {
  items.forEach((texto, i) => {
    doc.font('Helvetica').fontSize(fontSize).fillColor(color);
    const altura = doc.heightOfString(texto, { width: width - indent });
    if (doc.y + altura > 715) {
      doc.addPage();
      doc.y = 50;
      doc.font('Helvetica').fontSize(fontSize).fillColor(color);
    }
    const y = doc.y;
    doc.text(`${i + 1}.`, x, y, { width: indent });
    doc.text(texto, x + indent, y, { width: width - indent });
    doc.y = y + altura + gap;
  });
  doc.fillColor(PDF_TINTA);
}

function lineaDivisoriaPdf(doc, { y = doc.y, color = PDF_GRIS_LINEA, grosor = 1 } = {}) {
  doc.moveTo(PDF_L, y).lineTo(PDF_R, y).strokeColor(color).lineWidth(grosor).stroke();
}

// Genera el documento PDF de una cotizacion y lo transmite directo a la respuesta.
// inline (Ver) muestra el PDF en el navegador; attachment (Descargar) fuerza la descarga.
function generarPdfCotizacion(cotizacion, res, { descargar }) {
  const doc = new PDFDocument({ size: 'LETTER', margin: 50 });
  const nombreArchivo = `${cotizacion.id_cotizacion}.pdf`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${descargar ? 'attachment' : 'inline'}; filename="${nombreArchivo}"`);
  // El PDF se genera al vuelo con los datos actuales de la cotizacion: nunca debe quedar en
  // cache (ni del navegador ni de la red de Vercel), o una edicion posterior no se refleja.
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  doc.pipe(res);

  doc.fillColor(PDF_TINTA);

  // ---------- Logotipo ----------
  doc.font('Helvetica-Bold').fontSize(15).fillColor(PDF_ROJO)
    .text('GONPAL', PDF_L, 50, { characterSpacing: 1 });
  doc.font('Helvetica').fontSize(7.5).fillColor(PDF_GRIS)
    .text(EMISOR_COTIZACION.empresa, PDF_L, doc.y + 1);
  doc.fillColor(PDF_TINTA);

  // ---------- Banda de encabezado: titulo + datos de cliente/cotizacion ----------
  const padBanda = 20;
  const colIzqAncho = 270;
  const colDerAncho = PDF_W - padBanda * 2 - colIzqAncho - 20;

  doc.font('Helvetica-Bold').fontSize(16);
  const alturaTitulo = doc.heightOfString(cotizacion.nombre, { width: PDF_W - padBanda * 2 });

  const lineasIzq = [
    { texto: cotizacion.negocio_nombre || '', font: 'Helvetica-Bold', size: 10.5 },
    { texto: (cotizacion.destinos || []).map((d) => d.destino).join(', ') || cotizacion.destino_nombre || '', font: 'Helvetica', size: 10 },
    { texto: '', font: 'Helvetica', size: 5 },
    { texto: cotizacion.contacto_nombre || '', font: 'Helvetica-Bold', size: 10.5 },
    { texto: cotizacion.contacto_correo || '', font: 'Helvetica', size: 10 },
  ];

  const lineasDer = [
    `Referencia: ${referenciaCotizacionPdf(cotizacion)}`,
    `Creación: ${fechaLargaPdf(cotizacion.fecha_creacion)}`,
    `Caducidad: ${fechaLargaPdf(cotizacion.fecha_vencimiento)}`,
    `Presupuesto por: ${cotizacion.representante_nombre || EMISOR_COTIZACION.nombre}`,
    cotizacion.representante_correo || EMISOR_COTIZACION.correo,
  ];

  const alturaIzq = lineasIzq.reduce((acc, l) => {
    doc.font(l.font).fontSize(l.size);
    return acc + doc.heightOfString(l.texto || ' ', { width: colIzqAncho }) + 3;
  }, 0);
  doc.font('Helvetica').fontSize(9);
  const alturaDer = lineasDer.reduce((acc, l) => acc + doc.heightOfString(l, { width: colDerAncho }) + 4, 0);

  const alturaInfo = Math.max(alturaIzq, alturaDer);
  const alturaBanda = padBanda + alturaTitulo + 12 + alturaInfo + padBanda - 4;
  const yBanda = doc.y + 14;

  doc.roundedRect(PDF_L, yBanda, PDF_W, alturaBanda, 8).fill(PDF_BANDA);
  doc.roundedRect(PDF_L + 0.5, yBanda + 0.5, PDF_W - 1, alturaBanda - 1, 8).lineWidth(0.75).strokeColor('#f0d9d2').stroke();

  let yCursor = yBanda + padBanda;
  doc.font('Helvetica-Bold').fontSize(16).fillColor(PDF_TINTA)
    .text(cotizacion.nombre, PDF_L + padBanda, yCursor, { width: PDF_W - padBanda * 2 });
  yCursor += alturaTitulo + 12;

  let yIzq = yCursor;
  for (const l of lineasIzq) {
    doc.font(l.font).fontSize(l.size).fillColor(PDF_TINTA)
      .text(l.texto || ' ', PDF_L + padBanda, yIzq, { width: colIzqAncho });
    yIzq = doc.y + 3;
  }

  let yDer = yCursor;
  doc.font('Helvetica').fontSize(9).fillColor(PDF_GRIS);
  for (const l of lineasDer) {
    doc.text(l, PDF_R - padBanda - colDerAncho, yDer, { width: colDerAncho, align: 'right' });
    yDer = doc.y + 4;
  }
  doc.fillColor(PDF_TINTA);

  doc.y = yBanda + alturaBanda + 22;

  // ---------- Comentarios (caja con borde, como en la vista HTML) ----------
  if (doc.y > 620) { doc.addPage(); doc.y = 50; }
  const yCaja = doc.y;
  const padCaja = 16;

  const lineasComentario = [`Cotización basada en: ${cotizacion.moneda}`];
  if (cotizacion.metodo_pago) lineasComentario.push(`Condiciones de pago: ${cotizacion.metodo_pago}`);
  if (cotizacion.lugar_entrega) lineasComentario.push(`Lugar de envío: ${cotizacion.lugar_entrega}`);
  if (cotizacion.tiempo_entrega) lineasComentario.push(`Tiempo de entrega: ${cotizacion.tiempo_entrega}`);

  // La clausula de "reportar daño en 24 horas" se resalta en rojo/negrita/mas grande que el
  // resto del texto, sin importar en que parte de Observaciones venga escrita.
  const CLAUSULA_DANIO_24H = /mercanc[ií]a con da[ñn]o debe reportarse/i;
  const lineasObservaciones = cotizacion.observaciones ? cotizacion.observaciones.split('\n') : [];

  doc.font('Helvetica-Bold').fontSize(9);
  let alturaCaja = padCaja + doc.heightOfString(`Comentarios de ${cotizacion.representante_nombre || EMISOR_COTIZACION.nombre}`, { width: PDF_W - padCaja * 2 }) + 8;
  doc.font('Helvetica').fontSize(9);
  for (const l of lineasComentario) alturaCaja += doc.heightOfString(l, { width: PDF_W - padCaja * 2 }) + 4;
  if (lineasObservaciones.length) {
    alturaCaja += 6;
    doc.font('Helvetica-Bold').fontSize(9);
    alturaCaja += doc.heightOfString('Observaciones:', { width: PDF_W - padCaja * 2 }) + 4;
    for (const linea of lineasObservaciones) {
      const esClausula = CLAUSULA_DANIO_24H.test(linea);
      doc.font(esClausula ? 'Helvetica-Bold' : 'Helvetica').fontSize(esClausula ? 10.5 : 9);
      alturaCaja += doc.heightOfString(linea || ' ', { width: PDF_W - padCaja * 2 }) + 4;
    }
  }
  alturaCaja += padCaja;

  doc.roundedRect(PDF_L, yCaja, PDF_W, alturaCaja, 8).lineWidth(1).strokeColor('#dcdcdc').stroke();

  let yCajaCursor = yCaja + padCaja;
  doc.font('Helvetica-Bold').fontSize(9).fillColor(PDF_TINTA)
    .text(`Comentarios de ${cotizacion.representante_nombre || EMISOR_COTIZACION.nombre}`, PDF_L + padCaja, yCajaCursor, { width: PDF_W - padCaja * 2 });
  yCajaCursor = doc.y + 8;

  doc.font('Helvetica').fontSize(9).fillColor(PDF_TINTA);
  for (const l of lineasComentario) {
    doc.text(l, PDF_L + padCaja, yCajaCursor, { width: PDF_W - padCaja * 2 });
    yCajaCursor = doc.y + 4;
  }

  if (lineasObservaciones.length) {
    yCajaCursor += 2;
    doc.font('Helvetica-Bold').fontSize(9).fillColor(PDF_TINTA)
      .text('Observaciones:', PDF_L + padCaja, yCajaCursor, { width: PDF_W - padCaja * 2 });
    yCajaCursor = doc.y + 4;
    for (const linea of lineasObservaciones) {
      const esClausula = CLAUSULA_DANIO_24H.test(linea);
      doc.font(esClausula ? 'Helvetica-Bold' : 'Helvetica').fontSize(esClausula ? 10.5 : 9).fillColor(esClausula ? PDF_ROJO : PDF_TINTA)
        .text(linea || ' ', PDF_L + padCaja, yCajaCursor, { width: PDF_W - padCaja * 2 });
      yCajaCursor = doc.y + 4;
    }
  }
  doc.fillColor(PDF_TINTA);

  doc.y = yCaja + alturaCaja + 26;

  // ---------- Tabla de partidas ----------
  // El Impuesto solo se muestra si al menos una partida "Causa impuesto"; si ninguna causa,
  // las columnas de Impuesto se omiten por completo (no solo se muestran en 0).
  const mostrarImpuesto = cotizacion.items.some((it) => it.causa_impuesto !== false);
  const columnas = mostrarImpuesto ? [
    { etiqueta: 'Producto', ancho: 162 },
    { etiqueta: 'Cant.', ancho: 40 },
    { etiqueta: 'P. unitario', ancho: 80 },
    { etiqueta: 'Imp. %', ancho: 65 },
    { etiqueta: 'Impuesto', ancho: 75 },
    { etiqueta: 'Total', ancho: 90 },
  ] : [
    { etiqueta: 'Producto', ancho: 232 },
    { etiqueta: 'Cant.', ancho: 60 },
    { etiqueta: 'P. unitario', ancho: 110 },
    { etiqueta: 'Total', ancho: 110 },
  ];

  function encabezadoTabla(continuacion) {
    if (continuacion) {
      // El nombre se recorta a una sola linea corta: es solo una referencia de contexto al
      // pasar de pagina, no necesita repetir el titulo completo (que puede medir varias lineas).
      const nombreCorto = cotizacion.nombre.length > 70 ? `${cotizacion.nombre.slice(0, 70)}…` : cotizacion.nombre;
      doc.font('Helvetica').fontSize(8).fillColor(PDF_GRIS)
        .text(`GONPAL — ${nombreCorto} (continuación)`, PDF_L, 40, { width: PDF_W, height: 12, ellipsis: true });
      doc.fillColor(PDF_TINTA);
      doc.y = 50;
    }
    doc.roundedRect(PDF_L, doc.y, PDF_W, 22, 3).fill('#f4f4f5');
    let x = PDF_L + 10;
    const y = doc.y + 6;
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#3f3f46');
    for (const c of columnas) {
      doc.text(c.etiqueta.toUpperCase(), x, y, { width: c.ancho - (c.etiqueta === 'Producto' ? 10 : 0), align: c.etiqueta === 'Producto' ? 'left' : 'right', characterSpacing: 0.4 });
      x += c.ancho;
    }
    doc.fillColor(PDF_TINTA);
    doc.y += 22;
  }

  encabezadoTabla(false);

  cotizacion.items.forEach((it, i) => {
    doc.font('Helvetica').fontSize(9);
    const alturaDesc = it.producto_descripcion ? doc.heightOfString(it.producto_descripcion, { width: columnas[0].ancho - 10, fontSize: 8 }) + 3 : 0;
    const alturaObs = it.observaciones_item ? doc.heightOfString(it.observaciones_item, { width: columnas[0].ancho - 10, fontSize: 8 }) + 3 : 0;
    const alturaFila = Math.max(14 + alturaDesc + alturaObs, 14) + 16;

    if (doc.y + alturaFila > 725) { doc.addPage(); encabezadoTabla(true); }

    if (i % 2 === 1) {
      doc.rect(PDF_L, doc.y, PDF_W, alturaFila).fill('#fafafa');
      doc.fillColor(PDF_TINTA);
    }

    const y = doc.y + 8;
    let x = PDF_L + 10;
    doc.font('Helvetica-Bold').fontSize(9).fillColor(PDF_TINTA).text(it.producto_item || '', x, y, { width: columnas[0].ancho - 10 });
    if (it.producto_descripcion) {
      doc.font('Helvetica').fontSize(8).fillColor(PDF_GRIS).text(it.producto_descripcion, x, doc.y + 2, { width: columnas[0].ancho - 10 });
      doc.fillColor(PDF_TINTA);
    }
    if (it.observaciones_item) {
      doc.font('Helvetica-Oblique').fontSize(8).fillColor(PDF_GRIS).text(it.observaciones_item, x, doc.y + 2, { width: columnas[0].ancho - 10 });
      doc.fillColor(PDF_TINTA);
    }
    x += columnas[0].ancho;
    doc.font('Helvetica').fontSize(9).fillColor(PDF_TINTA).text(formatoCantidadPdf(it.cantidad), x, y, { width: columnas[1].ancho, align: 'right' });
    x += columnas[1].ancho;
    doc.text(formatoMoneda(it.precio_unitario), x, y, { width: columnas[2].ancho, align: 'right' });
    x += columnas[2].ancho;
    if (mostrarImpuesto) {
      doc.text(`${it.impuesto_porcentaje}%`, x, y, { width: columnas[3].ancho, align: 'right' });
      x += columnas[3].ancho;
      doc.text(formatoMoneda(it.impuesto_monto), x, y, { width: columnas[4].ancho, align: 'right' });
      x += columnas[4].ancho;
      doc.font('Helvetica-Bold').text(formatoMoneda(it.total), x, y, { width: columnas[5].ancho, align: 'right' });
    } else {
      doc.font('Helvetica-Bold').text(formatoMoneda(it.total), x, y, { width: columnas[3].ancho, align: 'right' });
    }

    doc.y = y - 8 + alturaFila;
    lineaDivisoriaPdf(doc, { y: doc.y });
  });

  doc.y += 18;

  // ---------- Totales ----------
  if (cotizacion.mostrar_totales === false) {
    doc.moveDown(0.5);
  } else {
    if (doc.y > 660) { doc.addPage(); doc.y = 50; }
    const anchoTotales = 230;
    const xTotales = PDF_R - anchoTotales;

    function filaTotal(etiqueta, valor, { colorValor = PDF_TINTA } = {}) {
      const y = doc.y;
      doc.font('Helvetica').fontSize(9).fillColor(PDF_GRIS).text(etiqueta, xTotales, y, { width: anchoTotales - 100 });
      doc.font('Helvetica').fontSize(9).fillColor(colorValor).text(valor, xTotales, y, { width: anchoTotales, align: 'right' });
      doc.y = y + doc.currentLineHeight() + 5;
    }

    filaTotal('Subtotal', formatoMoneda(cotizacion.subtotal));
    if (Number(cotizacion.descuento_monto) > 0) {
      const etiquetaDescuento = cotizacion.descuento_tipo === 'monto' ? 'Descuento' : `Descuento (${cotizacion.descuento_porcentaje}%)`;
      filaTotal(etiquetaDescuento, `-${formatoMoneda(cotizacion.descuento_monto)}`, { colorValor: PDF_ROJO });
    }
    if (mostrarImpuesto) filaTotal('IVA (16%)', formatoMoneda(cotizacion.iva));
    doc.moveDown(0.1);

    lineaDivisoriaPdf(doc, { y: doc.y, color: PDF_TINTA, grosor: 1.2 });
    doc.moveDown(0.5);

    doc.font('Helvetica-Bold').fontSize(9.5).fillColor(PDF_TINTA).text('Total', xTotales, doc.y, { width: anchoTotales - 130 });
    doc.font('Helvetica-Bold').fontSize(15).fillColor(PDF_ROJO).text(formatoMoneda(cotizacion.gran_total), xTotales, doc.y - 4, { width: anchoTotales, align: 'right' });

    doc.y += 12;
  }
  doc.fillColor(PDF_TINTA);

  // ---------- Condiciones de compra ----------
  if (doc.y > 640) { doc.addPage(); doc.y = 50; }
  doc.moveDown(2);
  etiquetaSeccionPdf(doc, 'Condiciones de compra');
  doc.font('Helvetica').fontSize(7.8).fillColor('#4b4b4b').text(
    'NOTA: Toda nuestra mercancía está asegurada en transporte; cualquier incidencia se debe reportar en las '
    + 'primeras 24 horas de la recepción para aplicar el seguro, ya que de lo contrario el transporte deja de hacerse responsable.',
    PDF_L, doc.y, { width: PDF_W, align: 'justify' }
  );
  doc.fillColor(PDF_TINTA);
  doc.moveDown(1);

  etiquetaSeccionPdf(doc, 'Consideraciones de la oferta');
  listaNumeradaPdf(doc, CONSIDERACIONES_OFERTA, { x: PDF_L, width: PDF_W });
  doc.moveDown(0.6);

  etiquetaSeccionPdf(doc, 'Punto importante');
  listaNumeradaPdf(doc, PUNTO_IMPORTANTE, { x: PDF_L, width: PDF_W });

  // ---------- Firma / contacto ----------
  if (doc.y > 660) { doc.addPage(); doc.y = 50; }
  doc.moveDown(1.2);
  lineaDivisoriaPdf(doc, { y: doc.y });
  doc.moveDown(0.9);

  doc.fontSize(9.5).font('Helvetica-Bold').fillColor(PDF_TINTA).text('¿Tienes alguna pregunta? Ponte en contacto conmigo');
  doc.moveDown(0.3);
  doc.font('Helvetica').fontSize(9).fillColor(PDF_GRIS);
  // La firma del representante seleccionado (texto libre, tal cual la capturo) reemplaza el
  // bloque fijo de Ramon Villanueva/Gonpal cuando esta capturada; si no, se usa ese bloque como
  // respaldo para no dejar el pie de la cotizacion en blanco.
  const lineasFirma = (cotizacion.representante_firma || '').trim()
    ? cotizacion.representante_firma.split('\n').map((l) => l.trim()).filter(Boolean)
    : [EMISOR_COTIZACION.nombre, EMISOR_COTIZACION.puesto, EMISOR_COTIZACION.correo, EMISOR_COTIZACION.telefono, EMISOR_COTIZACION.empresa, EMISOR_COTIZACION.direccion];
  lineasFirma.forEach((linea, i) => {
    doc.fillColor(i === 0 ? PDF_TINTA : PDF_GRIS).font(i === 0 ? 'Helvetica-Bold' : 'Helvetica').text(linea);
  });
  doc.fillColor(PDF_TINTA);

  doc.end();
}

app.get('/api/cotizaciones/:id/pdf', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const cotizacion = await cotizacionConDetalle(req.params.id);
  if (!cotizacion || !esDueno(cotizacion, req)) return res.status(404).json({ error: 'Cotizacion no encontrada' });
  generarPdfCotizacion(cotizacion, res, { descargar: req.query.descargar === '1' });
}));

// ---------- Ordenes ----------

const SELECT_ORDENES = `
  SELECT o.*, d.destino AS destino_nombre, TRIM(c.nombre || ' ' || COALESCE(c.apellido, '')) AS contacto_nombre,
    ec.estatus AS estatus_nombre, ee.estado_entrega AS estado_entrega_nombre,
    q.nombre AS cotizacion_nombre,
    EXISTS(SELECT 1 FROM pendientes p WHERE p.orden_id = o.id) AS tiene_tarea_activa,
    EXISTS(
      SELECT 1 FROM facturacion_pedido_id fp
      JOIN facturacion f ON f.id = fp.id
      WHERE fp.pedido_id = o.id
    ) AS tiene_facturas
  FROM ordenes o
  LEFT JOIN destinos d ON d.id_destino = o.destino_id
  LEFT JOIN contactos c ON c.id_contacto = o.contacto_id
  LEFT JOIN estatus_catalogo ec ON ec.id_estatus = o.estatus_id
  LEFT JOIN estados_entrega ee ON ee.id_estado_entrega = o.estado_entrega_id
  LEFT JOIN cotizaciones q ON q.id_cotizacion = o.cotizacion_id
`;

function validarOrden(body, { parcial = false } = {}) {
  const errores = [];
  const {
    id, fecha, destino_id, contacto_id, moneda, importe, importe_moneda_extranjera,
    estatus_id, estado_entrega_id,
  } = body;

  if (!parcial) {
    if (typeof id !== 'string' || id.trim() === '') errores.push('id es requerido y debe ser texto no vacio');
    if (typeof fecha !== 'string' || fecha.trim() === '') errores.push('fecha es requerida');
  }

  if (destino_id !== undefined && enteroOpcional(destino_id) === undefined) {
    errores.push('destino_id debe ser un numero entero');
  }
  if (contacto_id !== undefined && enteroOpcional(contacto_id) === undefined) {
    errores.push('contacto_id debe ser un numero entero');
  }
  if (estatus_id !== undefined && enteroOpcional(estatus_id) === undefined) {
    errores.push('estatus_id debe ser un numero entero');
  }
  if (estado_entrega_id !== undefined && enteroOpcional(estado_entrega_id) === undefined) {
    errores.push('estado_entrega_id debe ser un numero entero');
  }
  if (moneda !== undefined && textoOpcional(moneda, 5) === undefined) {
    errores.push('moneda debe ser texto de maximo 5 caracteres');
  }
  if (importe !== undefined && numeroOpcional(importe) === undefined) errores.push('importe debe ser numerico');
  if (importe_moneda_extranjera !== undefined && numeroOpcional(importe_moneda_extranjera) === undefined) {
    errores.push('importe_moneda_extranjera debe ser numerico');
  }

  return errores;
}

app.get('/api/ordenes', requirePermiso('ordenes', 'ver'), ar(async (req, res) => {
  const { q, estatus, anio } = req.query;
  const condiciones = [];
  const parametros = [];

  if (q) {
    condiciones.push(`(
      o.id ILIKE ? OR o.nombre ILIKE ? OR o.numero_oc ILIKE ? OR d.destino ILIKE ?
      OR o.id IN (SELECT id FROM detalle_de_compra WHERE articulo ILIKE ?)
    )`);
    parametros.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  if (estatus) {
    const ids = String(estatus).split(',').map((v) => v.trim()).filter(Boolean);
    if (ids.length) {
      condiciones.push(`o.estatus_id IN (${ids.map(() => '?').join(',')})`);
      parametros.push(...ids);
    }
  }
  if (anio) {
    condiciones.push('o.fecha LIKE ?');
    parametros.push(`${anio}-%`);
  }

  const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
  const rows = await db.prepare(`${SELECT_ORDENES} ${where} ORDER BY o.fecha DESC`).all(...parametros);
  res.json(rows);
}));

// Anios con al menos una orden (para el filtro de anio: por default solo se ve el actual, pero
// se ofrecen los anteriores que si tengan datos, no un rango arbitrario).
app.get('/api/ordenes/anios', requirePermiso('ordenes', 'ver'), ar(async (req, res) => {
  const filas = await db.prepare(`
    SELECT DISTINCT SUBSTRING(fecha, 1, 4) AS anio FROM ordenes WHERE fecha IS NOT NULL ORDER BY anio DESC
  `).all();
  res.json(filas.map((f) => f.anio));
}));

// Ordenes a las que les falta Hotel/Local, Contacto o Entrega (estado) - normalmente las que
// acaban de llegar de NetSuite via el reporte masivo, que no trae esos 3 campos (solo viven en
// "Direccion de envio" del registro individual de cada orden). Usado por
// scripts/completar_direccion_envio_ordenes.js para saber que ordenes consultar en NetSuite.
// Debe ir antes de '/api/ordenes/:id' (mismo motivo que '/api/ordenes/anios' arriba): si no,
// Express la interpreta como :id = "sin-direccion-envio" y nunca llega aqui.
//
// ?limit=N (default 20, tope 500): cuando se agrego esta funcion ya habia ~376 ordenes historicas
// sin estos 3 campos (de antes de que existiera esta automatizacion). Consultarlas TODAS en cada
// sincronizacion (~45s por orden en NetSuite) tomaria horas y haria que "Actualizar" dejara de ser
// rapido, asi que el default se queda chico; un N mas grande es solo para un barrido manual puntual
// del rezago historico (ver scripts/completar_direccion_envio_ordenes.js).
app.get('/api/ordenes/sin-direccion-envio', requirePermiso('ordenes', 'ver'), ar(async (req, res) => {
  const limite = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 500);
  const filas = await db.prepare(`
    SELECT id FROM ordenes
    WHERE destino_id IS NULL OR contacto_id IS NULL OR estado_entrega_id IS NULL
    ORDER BY fecha DESC
    LIMIT ?
  `).all(limite);
  res.json(filas.map((f) => f.id));
}));

app.get('/api/ordenes/:id', requirePermiso('ordenes', 'ver'), ar(async (req, res) => {
  const row = await db.prepare(`${SELECT_ORDENES} WHERE o.id = ?`).get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Orden no encontrada' });
  res.json(row);
}));

// Facturas (Facturacion) asociadas a esta orden via el pedido_id capturado a mano en
// facturacion_pedido_id. Gate por permiso de Ordenes (no de Facturacion): quien administra
// ordenes puede ver que se facturo de ellas aunque no tenga acceso al modulo de Facturacion.
app.get('/api/ordenes/:id/facturas', requirePermiso('ordenes', 'ver'), ar(async (req, res) => {
  const rows = await db.prepare(`
    SELECT f.*, fp.estatus_factura FROM facturacion f
    JOIN facturacion_pedido_id fp ON fp.id = f.id
    WHERE fp.pedido_id = ?
    ORDER BY f.fecha DESC
  `).all(req.params.id);
  res.json(rows);
}));

// Articulos "vigentes" de esta orden (una fila por articulo real, sin las filas duplicadas que
// Detalle de compra acumula en cada sincronizacion de NetSuite - ver CTE_DETALLE_VIGENTE). Lo usa
// la vista de detalle de la orden para no mostrar el mismo renglon repetido ni inflar el chequeo
// de "Comprometido" contra la cantidad total.
app.get('/api/ordenes/:id/articulos-vigentes', requirePermiso('ordenes', 'ver'), ar(async (req, res) => {
  const rows = await db.prepare(`
    ${CTE_DETALLE_VIGENTE}
    SELECT * FROM detalle_vigente WHERE id = ? ORDER BY articulo
  `).all(req.params.id);
  res.json(rows);
}));

// "Comprometido" (cantidad de inventario comprometida) no viene en ningun reporte masivo de
// NetSuite, solo en el registro individual de cada orden - se consulta bajo demanda (agente
// Playwright local, ver scripts/descargar_reportes_netsuite.py --comprometido) y se guarda aqui
// en su propia tabla para no depender de ningun reimport masivo.
app.get('/api/ordenes/:id/comprometido', requirePermiso('ordenes', 'ver'), ar(async (req, res) => {
  const rows = await db.prepare('SELECT * FROM comprometido_orden WHERE orden_id = ? ORDER BY id').all(req.params.id);
  res.json(rows);
}));

app.post('/api/ordenes/:id/comprometido', requirePermiso('ordenes', 'editar'), ar(async (req, res) => {
  const orden = await db.prepare('SELECT id FROM ordenes WHERE id = ?').get(req.params.id);
  if (!orden) return res.status(404).json({ error: 'Orden no encontrada' });

  const items = Array.isArray(req.body.items) ? req.body.items : [];

  await transaction(async (db) => {
    await db.prepare('DELETE FROM comprometido_orden WHERE orden_id = ?').run(req.params.id);
    for (const it of items) {
      if (!it.articulo) continue;
      await db.prepare('INSERT INTO comprometido_orden (orden_id, articulo, comprometido) VALUES (?, ?, ?)')
        .run(req.params.id, it.articulo, numeroOpcional(it.comprometido));
    }
  });

  const rows = await db.prepare('SELECT * FROM comprometido_orden WHERE orden_id = ? ORDER BY id').all(req.params.id);
  res.json(rows);
}));

// Completa Hotel/Local, Contacto y/o Entrega (estado) de UNA orden a partir del texto de
// "Direccion de envio" que lee el agente de NetSuite (ver consultar_direccion_envio en
// descargar_reportes_netsuite.py). Solo llena lo que esta vacio - nunca pisa un dato ya
// capturado a mano (igual que el resto de la carga de NetSuite no sobreescribe estos campos).
app.post('/api/ordenes/:id/completar-direccion-envio', requirePermiso('ordenes', 'editar'), ar(async (req, res) => {
  const orden = await db.prepare('SELECT * FROM ordenes WHERE id = ?').get(req.params.id);
  if (!orden) return res.status(404).json({ error: 'Orden no encontrada' });

  const cambios = {};
  let contactoPendiente = null;
  if (!orden.destino_id && req.body.hotel) {
    cambios.destino_id = await obtenerOCrearDestino(req.body.hotel, db, undefined, { fuzzy: true }, req.session.usuarioId);
  }
  if (!orden.contacto_id && req.body.contacto) {
    const contactoId = await obtenerOCrearContacto(req.body.contacto, db, undefined, req.session.usuarioId, { fuzzy: true });
    if (contactoId) {
      cambios.contacto_id = contactoId;
    } else {
      // No se encontro un contacto ya existente lo bastante parecido (ver obtenerOCrearContacto):
      // en vez de crear uno nuevo a ciegas y arriesgar otro duplicado de la misma persona, se deja
      // anotado en la orden para que alguien lo revise y decida (crear el contacto correcto o
      // reusar uno existente con el nombre bien escrito).
      contactoPendiente = req.body.contacto;
      const notaActual = orden.nota || '';
      const lineaNota = `Contacto pendiente de revisar (NetSuite): "${contactoPendiente}"`;
      if (!notaActual.includes(lineaNota)) {
        cambios.nota = notaActual ? `${notaActual}\n${lineaNota}` : lineaNota;
      }
    }
  }
  if (!orden.estado_entrega_id && req.body.estado) {
    cambios.estado_entrega_id = await obtenerOCrearEstadoEntrega(req.body.estado);
  }

  if (!Object.keys(cambios).length) return res.json({ ok: true, sinCambios: true, contactoPendiente });

  const campos = Object.keys(cambios);
  await db.prepare(`UPDATE ordenes SET ${campos.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`)
    .run({ ...cambios, id: req.params.id });

  res.json({ ok: true, cambios, contactoPendiente });
}));

// Cotizaciones candidatas para asociar a esta orden (la direccion inversa de "Marcar como
// ganada" en Cotizaciones): del mismo Hotel/Local que la orden (no el contacto individual: la
// misma propiedad puede tener varios contactos cotizando/ordenando), todavia en Negociacion y
// vigentes (no vencidas). Al asociar una, esa cotizacion se cierra como Ganada en el mismo paso.
app.get('/api/ordenes/:id/cotizaciones-candidatas', requirePermiso('ordenes', 'ver'), ar(async (req, res) => {
  const orden = await db.prepare('SELECT * FROM ordenes WHERE id = ?').get(req.params.id);
  if (!orden) return res.status(404).json({ error: 'Orden no encontrada' });
  if (!orden.destino_id) return res.json([]);

  const cotizaciones = (await db.prepare(`
    ${SELECT_COTIZACIONES}
    WHERE q.id_cotizacion IN (SELECT cotizacion_id FROM cotizacion_destinos WHERE destino_id = ?)
      AND q.etapa IN ('Negociacion', 'Pendiente')
  `).all(orden.destino_id)).map(conEstatus).filter((c) => c.estatus === 'Vigente');

  res.json(cotizaciones);
}));

// Asocia esta orden a una cotizacion vigente de alguno de sus Hoteles/Locales y, en el mismo
// paso, cierra esa cotizacion como Ganada (el pedido real que llego confirma que se gano la venta).
app.put('/api/ordenes/:id/asociar-cotizacion', requirePermiso('ordenes', 'editar'), ar(async (req, res) => {
  const orden = await db.prepare('SELECT * FROM ordenes WHERE id = ?').get(req.params.id);
  if (!orden) return res.status(404).json({ error: 'Orden no encontrada' });

  const cotizacion = await db.prepare('SELECT * FROM cotizaciones WHERE id_cotizacion = ?').get(req.body.cotizacion_id);
  const destinoValido = cotizacion && orden.destino_id && await db.prepare(
    'SELECT 1 FROM cotizacion_destinos WHERE cotizacion_id = ? AND destino_id = ?'
  ).get(cotizacion.id_cotizacion, orden.destino_id);
  if (!cotizacion || !destinoValido || !['Negociacion', 'Pendiente'].includes(cotizacion.etapa)) {
    return res.status(400).json({ errores: ['La cotización no es una candidata válida para esta orden'] });
  }

  await transaction(async (db) => {
    await db.prepare('UPDATE ordenes SET cotizacion_id = ? WHERE id = ?').run(cotizacion.id_cotizacion, orden.id);
    await db.prepare("UPDATE cotizaciones SET etapa = 'Ganada', fecha_cierre = (CURRENT_DATE)::text WHERE id_cotizacion = ?")
      .run(cotizacion.id_cotizacion);
    await avanzarNegocioSiTodoGanado(db, cotizacion.negocio_id);
  });

  res.json(await db.prepare(`${SELECT_ORDENES} WHERE o.id = ?`).get(orden.id));
}));

app.post('/api/ordenes', requirePermiso('ordenes', 'editar'), ar(async (req, res) => {
  const errores = validarOrden(req.body);
  if (errores.length) return res.status(400).json({ errores });

  const b = req.body;
  const idLimpio = quitarAcentos(b.id.trim());
  const existente = await db.prepare('SELECT id FROM ordenes WHERE id = ?').get(idLimpio);
  if (existente) return res.status(400).json({ errores: ['Ya existe una orden con ese ID'] });

  await db.prepare(`
    INSERT INTO ordenes (
      id, fecha, imprimir, nombre, numero_oc, estatus_sistema, numero_seguimiento, nota,
      moneda, importe_moneda_extranjera, importe, estatus_id, observaciones,
      destino_id, contacto_id, estado_entrega_id, fecha_autorizacion
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    idLimpio, normalizarFecha(b.fecha), quitarAcentos(b.imprimir) || null, quitarAcentos(b.nombre) || null, quitarAcentos(b.numero_oc) || null,
    quitarAcentos(b.estatus_sistema) || null, quitarAcentos(b.numero_seguimiento) || null, quitarAcentos(b.nota) || null,
    textoOpcional(quitarAcentos(b.moneda), 5), numeroOpcional(b.importe_moneda_extranjera), numeroOpcional(b.importe),
    enteroOpcional(b.estatus_id), quitarAcentos(b.observaciones) || null,
    enteroOpcional(b.destino_id), enteroOpcional(b.contacto_id), enteroOpcional(b.estado_entrega_id),
    normalizarFecha(b.fecha_autorizacion) || null
  );

  const ordenesActualizadasPorNombre = await propagarContactoDestinoPorNombre(
    idLimpio, quitarAcentos(b.nombre) || null, enteroOpcional(b.contacto_id), enteroOpcional(b.destino_id)
  );

  res.status(201).json({ ...await db.prepare(`${SELECT_ORDENES} WHERE o.id = ?`).get(idLimpio), ordenesActualizadasPorNombre });
}));

// Muchas ordenes cargadas de NetSuite comparten el mismo "nombre" (texto libre del cliente/hotel)
// pero llegan sin contacto_id/destino_id (NetSuite no trae esa relacion). En vez de asociarlas
// una por una, al capturar Contacto/Hotel en UNA orden se replica a las demas ordenes con el
// mismo nombre que todavia no tengan alguno de los dos capturado. Nunca sobreescribe: si una
// orden hermana ya tiene su propio contacto o destino, ese campo se deja intacto (COALESCE).
async function propagarContactoDestinoPorNombre(ordenId, nombre, contactoId, destinoId) {
  if (!nombre || (!contactoId && !destinoId)) return 0;
  const info = await db.prepare(`
    UPDATE ordenes
    SET contacto_id = COALESCE(contacto_id, ?), destino_id = COALESCE(destino_id, ?)
    WHERE nombre = ? AND id != ? AND (contacto_id IS NULL OR destino_id IS NULL)
  `).run(contactoId, destinoId, nombre, ordenId);
  return info.changes;
}

app.put('/api/ordenes/:id', requirePermiso('ordenes', 'editar'), ar(async (req, res) => {
  const existente = await db.prepare('SELECT * FROM ordenes WHERE id = ?').get(req.params.id);
  if (!existente) return res.status(404).json({ error: 'Orden no encontrada' });

  const errores = validarOrden(req.body, { parcial: true });
  if (errores.length) return res.status(400).json({ errores });

  const b = req.body;
  const campo = (nombre, transform = quitarAcentos) => (b[nombre] !== undefined ? transform(b[nombre]) : existente[nombre]);
  const nombreFinal = campo('nombre');
  const contactoIdFinal = campo('contacto_id', enteroOpcional);
  const destinoIdFinal = campo('destino_id', enteroOpcional);

  await db.prepare(`
    UPDATE ordenes SET
      fecha = ?, imprimir = ?, nombre = ?, numero_oc = ?, estatus_sistema = ?, numero_seguimiento = ?, nota = ?,
      moneda = ?, importe_moneda_extranjera = ?, importe = ?, estatus_id = ?, observaciones = ?,
      destino_id = ?, contacto_id = ?, estado_entrega_id = ?, fecha_autorizacion = ?
    WHERE id = ?
  `).run(
    campo('fecha', normalizarFecha), campo('imprimir'), nombreFinal, campo('numero_oc'), campo('estatus_sistema'),
    campo('numero_seguimiento'), campo('nota'),
    campo('moneda', (v) => textoOpcional(quitarAcentos(v), 5)), campo('importe_moneda_extranjera', numeroOpcional), campo('importe', numeroOpcional),
    campo('estatus_id', enteroOpcional), campo('observaciones'),
    destinoIdFinal, contactoIdFinal, campo('estado_entrega_id', enteroOpcional),
    campo('fecha_autorizacion', normalizarFecha),
    req.params.id
  );

  const ordenesActualizadasPorNombre = await propagarContactoDestinoPorNombre(req.params.id, nombreFinal, contactoIdFinal, destinoIdFinal);

  res.json({ ...await db.prepare(`${SELECT_ORDENES} WHERE o.id = ?`).get(req.params.id), ordenesActualizadasPorNombre });
}));

app.delete('/api/ordenes/:id', requirePermiso('ordenes', 'borrar'), ar(async (req, res) => {
  const info = await db.prepare('DELETE FROM ordenes WHERE id = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Orden no encontrada' });
  res.status(204).end();
}));

// Carga inicial masiva por CSV. Columnas esperadas (encabezado, sin importar mayusculas):
// id, fecha, imprimir, nombre, numero_oc, estatus_sistema, numero_seguimiento, nota,
// moneda, importe_moneda_extranjera, importe, estatus, observaciones, destino, contacto, empresa, estado_entrega
// "destino" y "contacto" van como texto; si no existen en su catalogo se crean automaticamente.
// Si "destino" trae "empresa", esa empresa se agrega al catalogo de ese destino (sin duplicar).
// Logica compartida por la carga de CSV (importar-csv) y la carga de Excel de NetSuite
// (importar-excel-netsuite): ambas terminan con el mismo arreglo "registros" (mismos nombres de
// campo) y aqui se decide, fila por fila, si se inserta una orden nueva o se actualiza una que
// ya existe (protegiendo Estatus/Observaciones/Destino/Contacto/Empresa/Estado de la Republica,
// que solo se cargan la primera vez).
async function procesarRegistrosOrdenes(db, registros, usuarioId = null) {
  const destinosCreados = new Set();
    const contactosCreados = new Set();
    const empresasAgregadas = new Set();
    const estatusCreados = new Set();
    const estadosEntregaCreados = new Set();
    const errores = [];
    let insertadas = 0;
    let actualizadas = 0;

    async function agregarEmpresaSiNoExiste(destinoId, empresa) {
      const limpio = (empresa || '').trim();
      if (!limpio || !destinoId) return;
      const empresaId = await obtenerOCrearEmpresa(limpio, db);
      const existente = await db.prepare('SELECT id FROM destino_empresas WHERE destino_id = ? AND empresa_id = ?').get(destinoId, empresaId);
      if (!existente) {
        await db.prepare('INSERT INTO destino_empresas (destino_id, empresa_id) VALUES (?, ?)').run(destinoId, empresaId);
        empresasAgregadas.add(limpio);
      }
    }

    async function obtenerOCrearEstatus(nombre) {
      const limpio = nombre.trim();
      if (!limpio) return null;
      const existente = await db.prepare('SELECT id_estatus FROM estatus_catalogo WHERE estatus = ?').get(limpio);
      if (existente) return existente.id_estatus;
      const info = await db.prepare('INSERT INTO estatus_catalogo (estatus) VALUES (?)').run(limpio);
      estatusCreados.add(limpio);
      return info.lastInsertRowid;
    }

    for (let indice = 0; indice < registros.length; indice++) {
      const registro = registros[indice];
      const numeroFila = indice + 2; // +1 por encabezado, +1 por indice base 1
      try {
        if (!registro.id) throw new Error('id es requerido');
        if (!registro.fecha) throw new Error('fecha es requerida');

        const moneda = textoOpcional(registro.moneda, 5);
        if (moneda === undefined) throw new Error('moneda debe ser texto de maximo 5 caracteres');
        const importeMonedaExtranjera = registro.importe_moneda_extranjera
          ? numeroOpcional(registro.importe_moneda_extranjera) : null;
        if (importeMonedaExtranjera === undefined) throw new Error('importe_moneda_extranjera debe ser numerico');
        const importe = registro.importe ? numeroOpcional(registro.importe) : null;
        if (importe === undefined) throw new Error('importe debe ser numerico');

        const yaExiste = Boolean(await db.prepare('SELECT id FROM ordenes WHERE id = ?').get(registro.id));

        if (yaExiste) {
          await db.prepare(`
            UPDATE ordenes SET
              fecha = @fecha, imprimir = @imprimir, nombre = @nombre, numero_oc = @numero_oc,
              estatus_sistema = @estatus_sistema, numero_seguimiento = @numero_seguimiento, nota = @nota,
              moneda = @moneda, importe_moneda_extranjera = @importe_moneda_extranjera, importe = @importe
            WHERE id = @id
          `).run({
            id: registro.id,
            fecha: normalizarFecha(registro.fecha),
            imprimir: registro.imprimir || null,
            nombre: registro.nombre || null,
            numero_oc: registro.numero_oc || null,
            estatus_sistema: registro.estatus_sistema || null,
            numero_seguimiento: registro.numero_seguimiento || null,
            nota: registro.nota || null,
            moneda,
            importe_moneda_extranjera: importeMonedaExtranjera,
            importe,
          });
          actualizadas++;
        } else {
          const estatusId = registro.estatus ? await obtenerOCrearEstatus(registro.estatus) : null;
          const destinoId = registro.destino ? await obtenerOCrearDestino(registro.destino, db, destinosCreados, {}, usuarioId) : null;
          const contactoId = registro.contacto ? await obtenerOCrearContacto(registro.contacto, db, contactosCreados, usuarioId) : null;
          const estadoEntregaId = registro.estado_entrega ? await obtenerOCrearEstadoEntrega(registro.estado_entrega, db, estadosEntregaCreados) : null;
          if (destinoId && registro.empresa) await agregarEmpresaSiNoExiste(destinoId, registro.empresa);

          await db.prepare(`
            INSERT INTO ordenes (
              id, fecha, imprimir, nombre, numero_oc, estatus_sistema, numero_seguimiento, nota,
              moneda, importe_moneda_extranjera, importe, estatus_id, observaciones,
              destino_id, contacto_id, estado_entrega_id
            ) VALUES (
              @id, @fecha, @imprimir, @nombre, @numero_oc, @estatus_sistema, @numero_seguimiento, @nota,
              @moneda, @importe_moneda_extranjera, @importe, @estatus_id, @observaciones,
              @destino_id, @contacto_id, @estado_entrega_id
            )
          `).run({
            id: registro.id,
            fecha: normalizarFecha(registro.fecha),
            imprimir: registro.imprimir || null,
            nombre: registro.nombre || null,
            numero_oc: registro.numero_oc || null,
            estatus_sistema: registro.estatus_sistema || null,
            numero_seguimiento: registro.numero_seguimiento || null,
            nota: registro.nota || null,
            moneda,
            importe_moneda_extranjera: importeMonedaExtranjera,
            importe,
            estatus_id: estatusId,
            observaciones: registro.observaciones || null,
            destino_id: destinoId,
            contacto_id: contactoId,
            estado_entrega_id: estadoEntregaId,
          });
          insertadas++;
        }
      } catch (e) {
        errores.push({ fila: numeroFila, id: registro.id || '(sin id)', error: e.message });
      }
    }

    return {
      insertadas, actualizadas, errores,
      destinosCreados: [...destinosCreados], contactosCreados: [...contactosCreados],
      empresasAgregadas: [...empresasAgregadas], estatusCreados: [...estatusCreados],
      estadosEntregaCreados: [...estadosEntregaCreados],
    };
}

app.post('/api/ordenes/importar-csv', requirePermiso('ordenes', 'editar'), ar(async (req, res) => {
  if (typeof req.body !== 'string' || !req.body.trim()) {
    return res.status(400).json({ error: 'Envia el contenido del CSV como texto (Content-Type: text/csv)' });
  }

  const registros = filasCsvAObjetos(parsearCSV(req.body));
  const resultado = await transaction((db) => procesarRegistrosOrdenes(db, registros, req.session.usuarioId));
  res.json({ total: registros.length, ...resultado });
}));

// Mismo mapeo de encabezados que MAPA_ENCABEZADOS_NETSUITE en public/carga.js (ruta CSV), pero
// para el archivo .xlsx que exporta NetSuite directamente (reporte "Vista predeterminada
// Transaccion"): a diferencia del CSV, aqui las celdas de fecha/importe ya vienen tipadas
// (Date/number), no como texto con formato.
const MAPA_ENCABEZADOS_NETSUITE_XLSX = {
  'fecha': 'fecha',
  'imprimir': 'imprimir',
  'numero de documento': 'id',
  'nombre': 'nombre',
  'numero de oc/cheque': 'numero_oc',
  'estado': 'estatus_sistema',
  'numeros de seguimiento': 'numero_seguimiento',
  'nota': 'nota',
  'moneda': 'moneda',
  'importe (moneda extranjera)': 'importe_moneda_extranjera',
  'importe': 'importe',
};

function normalizarEncabezadoXlsx(valor) {
  return quitarAcentos(String(valor || '').trim().toLowerCase());
}

function celdaXlsxATexto(valor, esFecha) {
  if (valor instanceof Date) {
    return esFecha
      ? `${valor.getUTCFullYear()}-${String(valor.getUTCMonth() + 1).padStart(2, '0')}-${String(valor.getUTCDate()).padStart(2, '0')}`
      : valor.toISOString();
  }
  if (valor && typeof valor === 'object' && 'result' in valor) valor = valor.result; // celda con formula
  if (valor === null || valor === undefined) return '';
  return String(valor).trim();
}

async function netsuiteXlsxARegistros(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const hoja = workbook.worksheets[0];
  if (!hoja) return [];

  const encabezados = [];
  hoja.getRow(1).eachCell({ includeEmpty: true }, (celda, columna) => {
    encabezados[columna] = normalizarEncabezadoXlsx(celda.value);
  });

  const registros = [];
  for (let numeroFila = 2; numeroFila <= hoja.rowCount; numeroFila++) {
    const registro = {};
    hoja.getRow(numeroFila).eachCell({ includeEmpty: true }, (celda, columna) => {
      const destino = MAPA_ENCABEZADOS_NETSUITE_XLSX[encabezados[columna]];
      if (!destino) return;
      registro[destino] = celdaXlsxATexto(celda.value, destino === 'fecha');
    });
    if (registro.id) registros.push(registro);
  }
  return registros;
}

app.post('/api/ordenes/importar-excel-netsuite', requirePermiso('ordenes', 'editar'), ar(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) {
    return res.status(400).json({ error: 'Envia el archivo .xlsx de NetSuite como binario (Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet)' });
  }

  let registros;
  try {
    registros = await netsuiteXlsxARegistros(req.body);
  } catch (e) {
    return res.status(400).json({ error: `No se pudo leer el archivo Excel: ${e.message}` });
  }

  const resultado = await transaction((db) => procesarRegistrosOrdenes(db, registros, req.session.usuarioId));
  res.json({ total: registros.length, ...resultado });
}));

// ---------- Integracion con Google Tasks ----------
//
// Sincroniza las Tareas (pendientes) del CRM con una sola lista de Google Tasks compartida
// (una unica cuenta de Google autoriza el acceso, ver /api/google-tasks/conectar). La Tasks API
// de Google no tiene webhooks/notificaciones push, asi que el sentido CRM->Google es inmediato
// (al crear/editar/borrar un pendiente) y el sentido Google->CRM se resuelve bajo demanda via
// POST /api/pendientes/sincronizar-google (se llama al abrir Tareas y con el boton "Sincronizar").
// Borrar un pendiente en el CRM (= ya se resolvio) marca la tarea como completada en Google, no la
// borra. Completar una tarea en Google (o borrarla) se traduce a borrar el pendiente en el CRM.
// Tareas creadas directo en Google (sin pasar por el CRM) se ignoran: un pendiente del CRM
// requiere Negocio y Actividades, datos que esas tareas no tienen.

const GOOGLE_TASKS_SCOPE = 'https://www.googleapis.com/auth/tasks';
const GOOGLE_TASKS_NOMBRE_LISTA = 'CRM-ON';

function googleTasksConfigurado() {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

function googleRedirectUri(req) {
  return `${req.protocol}://${req.get('host')}/api/google-tasks/callback`;
}

async function obtenerConexionGoogle() {
  return db.prepare('SELECT * FROM google_tasks_conexion WHERE id = 1').get();
}

// Devuelve un access_token vigente (lo refresca si esta por expirar). null si no hay conexion.
async function accessTokenGoogleValido() {
  const conexion = await obtenerConexionGoogle();
  if (!conexion || !conexion.refresh_token) return null;

  const expiraEn = conexion.token_expira_en ? new Date(conexion.token_expira_en).getTime() : 0;
  if (conexion.access_token && expiraEn > Date.now() + 60000) return conexion.access_token;

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: conexion.refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  if (!resp.ok) {
    console.error('No se pudo refrescar el token de Google Tasks:', await resp.text().catch(() => ''));
    return null;
  }
  const datos = await resp.json();
  const expiraEnNueva = new Date(Date.now() + datos.expires_in * 1000);
  await db.prepare('UPDATE google_tasks_conexion SET access_token = ?, token_expira_en = ? WHERE id = 1')
    .run(datos.access_token, expiraEnNueva.toISOString());
  return datos.access_token;
}

async function googleTasksApi(metodo, ruta, cuerpo) {
  const token = await accessTokenGoogleValido();
  if (!token) return null;
  const resp = await fetch(`https://tasks.googleapis.com/tasks/v1${ruta}`, {
    method: metodo,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });
  if (resp.status === 404 || resp.status === 410) return { noEncontrada: true };
  if (!resp.ok) {
    console.error(`Google Tasks API ${metodo} ${ruta} -> ${resp.status}:`, await resp.text().catch(() => ''));
    return null;
  }
  if (resp.status === 204) return {};
  return resp.json();
}

function fechaLimiteGoogle(fechaCompromiso) {
  return fechaCompromiso ? `${fechaCompromiso}T00:00:00.000Z` : null;
}

function notasTareaGoogle(pendiente) {
  const actividades = (pendiente.actividades || []).map((a) => a.actividad).join(', ');
  return `Sincronizado desde CRM-ON (ID ${pendiente.id_pendiente})${actividades ? `\nActividades: ${actividades}` : ''}`;
}

// Las siguientes tres funciones son "best-effort": si Google no esta conectado o la llamada
// falla, no deben interrumpir el flujo normal del CRM (solo queda sin sincronizar esa tarea).

async function sincronizarCreacionPendienteGoogle(pendiente) {
  const conexion = await obtenerConexionGoogle();
  if (!conexion || !conexion.tasklist_id) return;
  try {
    const tarea = await googleTasksApi('POST', `/lists/${conexion.tasklist_id}/tasks`, {
      title: pendiente.nombre,
      notes: notasTareaGoogle(pendiente),
      due: fechaLimiteGoogle(pendiente.fecha_compromiso),
    });
    if (tarea && tarea.id) {
      await db.prepare('UPDATE pendientes SET google_task_id = ? WHERE id_pendiente = ?').run(tarea.id, pendiente.id_pendiente);
    }
  } catch (e) {
    console.error('No se pudo crear la tarea en Google Tasks:', e);
  }
}

async function sincronizarEdicionPendienteGoogle(pendiente) {
  if (!pendiente.google_task_id) return sincronizarCreacionPendienteGoogle(pendiente);
  const conexion = await obtenerConexionGoogle();
  if (!conexion || !conexion.tasklist_id) return;
  try {
    await googleTasksApi('PATCH', `/lists/${conexion.tasklist_id}/tasks/${pendiente.google_task_id}`, {
      title: pendiente.nombre,
      notes: notasTareaGoogle(pendiente),
      due: fechaLimiteGoogle(pendiente.fecha_compromiso),
    });
  } catch (e) {
    console.error('No se pudo actualizar la tarea en Google Tasks:', e);
  }
}

async function sincronizarBorradoPendienteGoogle(googleTaskId) {
  if (!googleTaskId) return;
  const conexion = await obtenerConexionGoogle();
  if (!conexion || !conexion.tasklist_id) return;
  try {
    await googleTasksApi('PATCH', `/lists/${conexion.tasklist_id}/tasks/${googleTaskId}`, { status: 'completed' });
  } catch (e) {
    console.error('No se pudo marcar como completada la tarea en Google Tasks:', e);
  }
}

app.get('/api/google-tasks/estado', requireAdmin, ar(async (req, res) => {
  const conexion = await obtenerConexionGoogle();
  res.json({
    disponible: googleTasksConfigurado(),
    conectado: Boolean(conexion && conexion.refresh_token),
    conectadoPor: conexion?.conectado_por || null,
    conectadoEn: conexion?.conectado_en || null,
  });
}));

app.get('/api/google-tasks/conectar', requireAdmin, (req, res) => {
  if (!googleTasksConfigurado()) {
    return res.status(400).send('Google Tasks no esta configurado (faltan las variables de entorno GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).');
  }
  const state = crypto.randomBytes(16).toString('hex');
  req.session.googleOauthState = state;
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: googleRedirectUri(req),
    response_type: 'code',
    scope: GOOGLE_TASKS_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

app.get('/api/google-tasks/callback', requireAdmin, ar(async (req, res) => {
  const { code, state, error } = req.query;
  if (error) return res.redirect('/configuracion.html?google_tasks=error');
  if (!code || !state || state !== req.session.googleOauthState) {
    return res.status(400).send('Solicitud invalida (state no coincide).');
  }
  delete req.session.googleOauthState;

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      code,
      grant_type: 'authorization_code',
      redirect_uri: googleRedirectUri(req),
    }),
  });
  if (!resp.ok) {
    console.error('Error al intercambiar el codigo de Google:', await resp.text().catch(() => ''));
    return res.redirect('/configuracion.html?google_tasks=error');
  }
  const datos = await resp.json();
  const expiraEn = new Date(Date.now() + datos.expires_in * 1000);

  await db.prepare(`
    INSERT INTO google_tasks_conexion (id, access_token, refresh_token, token_expira_en, conectado_por, conectado_en)
    VALUES (1, ?, ?, ?, ?, now())
    ON CONFLICT (id) DO UPDATE SET
      access_token = EXCLUDED.access_token,
      refresh_token = COALESCE(EXCLUDED.refresh_token, google_tasks_conexion.refresh_token),
      token_expira_en = EXCLUDED.token_expira_en,
      conectado_por = EXCLUDED.conectado_por,
      conectado_en = now()
  `).run(datos.access_token, datos.refresh_token || null, expiraEn.toISOString(), req.session.usuario || null);

  const listas = await googleTasksApi('GET', '/users/@me/lists');
  let lista = listas?.items?.find((l) => l.title === GOOGLE_TASKS_NOMBRE_LISTA);
  if (!lista) lista = await googleTasksApi('POST', '/users/@me/lists', { title: GOOGLE_TASKS_NOMBRE_LISTA });
  if (lista && lista.id) {
    await db.prepare('UPDATE google_tasks_conexion SET tasklist_id = ? WHERE id = 1').run(lista.id);
  }

  res.redirect('/configuracion.html?google_tasks=ok');
}));

app.post('/api/google-tasks/desconectar', requireAdmin, ar(async (req, res) => {
  await db.prepare('DELETE FROM google_tasks_conexion WHERE id = 1').run();
  res.status(204).end();
}));

// El agente NetSuite corre en la Mac de Ramon (Playwright con sesion de NetSuite) y se expone
// a internet via un Cloudflare Quick Tunnel cuya URL cambia cada vez que el servicio reinicia.
// El agente registra aqui su URL vigente (autenticado con AGENTE_NETSUITE_SECRET) y el frontend
// la consulta por sesion de CRM para hablarle directo, sin depender de que el navegador este
// en esa misma Mac (antes el frontend llamaba a http://127.0.0.1:4567 a secas).
app.post('/api/agente-netsuite/registrar', ar(async (req, res) => {
  const secreto = process.env.AGENTE_NETSUITE_SECRET || '';
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!secreto || token !== secreto) {
    return res.status(401).json({ error: 'No autorizado' });
  }

  const url = typeof req.body.url === 'string' ? req.body.url.trim().replace(/\/+$/, '') : '';
  if (!url) return res.status(400).json({ error: 'Falta "url"' });

  await db.prepare(`
    INSERT INTO agente_netsuite_conexion (id, url, actualizado_en)
    VALUES (1, ?, now())
    ON CONFLICT (id) DO UPDATE SET url = EXCLUDED.url, actualizado_en = now()
  `).run(url);
  res.json({ ok: true });
}));

app.get('/api/agente-netsuite/url', requirePermiso('ordenes', 'ver'), ar(async (req, res) => {
  const secreto = process.env.AGENTE_NETSUITE_SECRET || '';
  if (!secreto) return res.status(503).json({ error: 'El agente NetSuite no esta configurado en este servidor (falta AGENTE_NETSUITE_SECRET)' });

  const fila = await db.prepare('SELECT url, actualizado_en FROM agente_netsuite_conexion WHERE id = 1').get();
  if (!fila || !fila.url) return res.status(503).json({ error: 'El agente NetSuite de la Mac aun no se ha registrado' });

  res.json({ url: fila.url, token: secreto, actualizadoEn: fila.actualizado_en });
}));

// Sentido Google -> CRM: revisa cada pendiente ya enlazado a una tarea de Google; si esa tarea
// esta completada o ya no existe, borra el pendiente del CRM (se considera resuelto).
app.post('/api/pendientes/sincronizar-google', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const conexion = await obtenerConexionGoogle();
  if (!conexion || !conexion.tasklist_id) return res.json({ conectado: false, eliminados: [], exportados: 0 });

  // Push: pendientes que todavia no tienen tarea en Google (creados antes de conectar, o cuando
  // la conexion estaba caida) se exportan ahora.
  const pendientesSinGoogle = await db.prepare(
    'SELECT id_pendiente FROM pendientes WHERE google_task_id IS NULL'
  ).all();
  for (const p of pendientesSinGoogle) {
    await sincronizarCreacionPendienteGoogle(await pendienteConActividades(p.id_pendiente));
  }

  // Pull: pendientes ya enlazados cuya tarea en Google ya se completo o se borro, se dan por
  // resueltos y se borran del CRM. IMPORTANTE: si la consulta a Google falla por cualquier otro
  // motivo (red, rate limit, token, etc.) NO se borra nada; "no se pudo verificar" nunca debe
  // tratarse como "ya se resolvio" (un bug anterior aqui borro tareas reales por esta confusion).
  const pendientesConGoogle = await db.prepare(
    'SELECT id_pendiente, nombre, google_task_id FROM pendientes WHERE google_task_id IS NOT NULL'
  ).all();

  const eliminados = [];
  for (const p of pendientesConGoogle) {
    const tarea = await googleTasksApi('GET', `/lists/${conexion.tasklist_id}/tasks/${p.google_task_id}`);
    if (!tarea) continue; // no se pudo verificar el estado: se deja intacta, no se asume nada.
    const resuelta = tarea.noEncontrada || tarea.status === 'completed';
    if (resuelta) {
      await db.prepare('DELETE FROM pendientes WHERE id_pendiente = ?').run(p.id_pendiente);
      eliminados.push({ id_pendiente: p.id_pendiente, nombre: p.nombre });
    }
  }
  res.json({ conectado: true, eliminados, exportados: pendientesSinGoogle.length });
}));

// ---------- Tareas: Actividades (catalogo) y Pendientes ----------

app.get('/api/actividades', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  res.json(await db.prepare('SELECT * FROM actividades ORDER BY actividad').all());
}));

app.post('/api/actividades', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const actividad = quitarAcentos((req.body.actividad || '').trim());
  if (!actividad) return res.status(400).json({ errores: ['actividad es requerida'] });

  try {
    const info = await db.prepare('INSERT INTO actividades (actividad) VALUES (?)').run(actividad);
    res.status(201).json(await db.prepare('SELECT * FROM actividades WHERE id_actividad = ?').get(info.lastInsertRowid));
  } catch (e) {
    res.status(400).json({ errores: ['Esa actividad ya existe'] });
  }
}));

app.put('/api/actividades/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const actividad = quitarAcentos((req.body.actividad || '').trim());
  if (!actividad) return res.status(400).json({ errores: ['actividad es requerida'] });

  const existente = await db.prepare('SELECT * FROM actividades WHERE id_actividad = ?').get(req.params.id);
  if (!existente) return res.status(404).json({ error: 'Actividad no encontrada' });

  try {
    await db.prepare('UPDATE actividades SET actividad = ? WHERE id_actividad = ?').run(actividad, req.params.id);
    res.json(await db.prepare('SELECT * FROM actividades WHERE id_actividad = ?').get(req.params.id));
  } catch (e) {
    res.status(400).json({ errores: ['Esa actividad ya existe'] });
  }
}));

app.delete('/api/actividades/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const info = await db.prepare('DELETE FROM actividades WHERE id_actividad = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Actividad no encontrada' });
  res.status(204).end();
}));

// ---------- Proveedores (quien le vende a Gonpal, no el cliente) ----------
// Catalogo simple, mismo patron que Actividades, para poder mandarles una Solicitud de
// cotizacion (ver mas abajo) desde un producto de una cotizacion.

// SELECT explicito (nunca *): password_hash del proveedor nunca debe llegar al navegador del
// staff interno; en su lugar se manda tiene_acceso para que Catalogos pueda mostrar si ya tiene
// usuario/contraseña configurados para el Portal de Proveedores.
const SELECT_PROVEEDORES = `
  SELECT id_proveedor, nombre, empresa, correo_electronico, telefono, usuario_id, creado_en, usuario,
    (password_hash IS NOT NULL) AS tiene_acceso
  FROM proveedores
`;

app.get('/api/proveedores', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const proveedores = req.session.esAdmin
    ? await db.prepare(`${SELECT_PROVEEDORES} ORDER BY nombre`).all()
    : await db.prepare(`${SELECT_PROVEEDORES} WHERE usuario_id = ? ORDER BY nombre`).all(req.session.usuarioId);
  res.json(proveedores);
}));

// El Usuario/Contraseña del Portal de Proveedores son opcionales: un proveedor solo puede
// responder ligas publicas (RFQ por token) hasta que alguien le configure acceso al portal.
async function validarUsuarioPortalProveedor(usuarioDeseado, idProveedorActual) {
  const usuario = quitarAcentos((usuarioDeseado || '').trim());
  if (!usuario) return { usuario: null, errores: [] };
  const enUso = await db.prepare('SELECT id_proveedor FROM proveedores WHERE usuario = ?').get(usuario);
  if (enUso && enUso.id_proveedor !== idProveedorActual) {
    return { usuario, errores: ['Ese usuario de Portal ya esta en uso por otro proveedor'] };
  }
  return { usuario, errores: [] };
}

app.post('/api/proveedores', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const nombre = quitarAcentos((req.body.nombre || '').trim());
  if (!nombre) return res.status(400).json({ errores: ['nombre es requerido'] });

  const { usuario, errores } = await validarUsuarioPortalProveedor(req.body.usuario, null);
  if (errores.length) return res.status(400).json({ errores });
  if (usuario && (!req.body.password || req.body.password.length < 4)) {
    return res.status(400).json({ errores: ['password debe tener al menos 4 caracteres'] });
  }

  const info = await db.prepare(`
    INSERT INTO proveedores (nombre, empresa, correo_electronico, telefono, usuario_id, creado_en, usuario, password_hash)
    VALUES (?, ?, ?, ?, ?, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), ?, ?)
  `).run(
    nombre,
    quitarAcentos((req.body.empresa || '').trim()) || null,
    (req.body.correo_electronico || '').trim() || null,
    (req.body.telefono || '').trim() || null,
    req.session.usuarioId,
    usuario,
    usuario ? hashPassword(req.body.password) : null
  );
  res.status(201).json(await db.prepare(`${SELECT_PROVEEDORES} WHERE id_proveedor = ?`).get(info.lastInsertRowid));
}));

app.put('/api/proveedores/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const existente = await db.prepare('SELECT * FROM proveedores WHERE id_proveedor = ?').get(req.params.id);
  if (!existente || !esDueno(existente, req)) return res.status(404).json({ error: 'Proveedor no encontrado' });

  const nombre = quitarAcentos((req.body.nombre || '').trim());
  if (!nombre) return res.status(400).json({ errores: ['nombre es requerido'] });

  const { usuario, errores } = await validarUsuarioPortalProveedor(req.body.usuario, existente.id_proveedor);
  if (errores.length) return res.status(400).json({ errores });
  if (req.body.password && req.body.password.length < 4) {
    return res.status(400).json({ errores: ['password debe tener al menos 4 caracteres'] });
  }
  if (usuario && !existente.password_hash && !req.body.password) {
    return res.status(400).json({ errores: ['Asigna una password para este usuario de Portal'] });
  }

  // Sin usuario no puede haber contraseña. Con usuario, la contraseña solo se toca si se mando
  // una nueva; dejar el campo en blanco al editar conserva la contraseña actual (igual que en
  // Usuarios internos).
  const passwordHashSql = !usuario ? 'NULL' : req.body.password ? '?' : 'password_hash';
  const params = [
    nombre,
    quitarAcentos((req.body.empresa || '').trim()) || null,
    (req.body.correo_electronico || '').trim() || null,
    (req.body.telefono || '').trim() || null,
    usuario,
  ];
  if (usuario && req.body.password) params.push(hashPassword(req.body.password));
  params.push(req.params.id);

  await db.prepare(`
    UPDATE proveedores SET nombre = ?, empresa = ?, correo_electronico = ?, telefono = ?, usuario = ?,
      password_hash = ${passwordHashSql}
    WHERE id_proveedor = ?
  `).run(...params);
  res.json(await db.prepare(`${SELECT_PROVEEDORES} WHERE id_proveedor = ?`).get(req.params.id));
}));

app.delete('/api/proveedores/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const existente = await db.prepare('SELECT * FROM proveedores WHERE id_proveedor = ?').get(req.params.id);
  if (!existente || !esDueno(existente, req)) return res.status(404).json({ error: 'Proveedor no encontrado' });
  const enUso = await db.prepare('SELECT COUNT(*) c FROM solicitudes_proveedor WHERE proveedor_id = ?').get(req.params.id);
  if (Number(enUso.c) > 0) {
    return res.status(400).json({ errores: [`No se puede borrar: tiene ${enUso.c} solicitud(es) de cotización.`] });
  }
  await db.prepare('DELETE FROM proveedores WHERE id_proveedor = ?').run(req.params.id);
  res.status(204).end();
}));

// ---------- Solicitudes de cotizacion a Proveedor ----------
// Al capturar una cotizacion para un hotel, a veces no se sabe el costo de un producto todavia:
// esto genera una liga publica (sin login) para que el proveedor responda precio y tiempo de
// entrega, sin exponerle nada de la cotizacion real (ni el precio de venta al hotel).

async function generarIdSolicitudProveedor() {
  let id;
  do {
    id = 'SOL-' + Array.from({ length: 12 }, () => crypto.randomInt(0, 10)).join('');
  } while (await db.prepare('SELECT 1 FROM solicitudes_proveedor WHERE id_solicitud = ?').get(id));
  return id;
}

const SELECT_SOLICITUDES_PROVEEDOR = `
  SELECT s.*, p.nombre AS proveedor_nombre, p.empresa AS proveedor_empresa,
    p.correo_electronico AS proveedor_correo, p.telefono AS proveedor_telefono,
    d.destino AS destino_nombre, TRIM(c.nombre || ' ' || COALESCE(c.apellido, '')) AS contacto_nombre,
    q.nombre AS cotizacion_nombre
  FROM solicitudes_proveedor s
  LEFT JOIN proveedores p ON p.id_proveedor = s.proveedor_id
  LEFT JOIN destinos d ON d.id_destino = s.destino_id
  LEFT JOIN contactos c ON c.id_contacto = s.contacto_id
  LEFT JOIN cotizaciones q ON q.id_cotizacion = s.cotizacion_id
`;

async function itemsDeSolicitudProveedor(solicitudId) {
  return db.prepare('SELECT * FROM solicitud_proveedor_items WHERE solicitud_id = ? ORDER BY id').all(solicitudId);
}

// fecha_creacion/fecha_respuesta se guardan como texto 'YYYY-MM-DD HH24:MI:SS' en hora de Mexico
// (America/Mexico_City, sin horario de verano desde 2022), asi que restar sus milisegundos como
// si fueran UTC da directamente la duracion real transcurrida entre una y otra.
function parseFechaHoraMexico(texto) {
  const [fecha, hora] = texto.split(' ');
  const [y, m, d] = fecha.split('-').map(Number);
  const [hh, mm, ss] = (hora || '00:00:00').split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh, mm, ss || 0);
}

// Indicador de cuanto tardo el proveedor en responder, para dar seguimiento a su rapidez.
function tiempoRespuestaSolicitud(fechaCreacion, fechaRespuesta) {
  if (!fechaCreacion || !fechaRespuesta) return null;
  const ms = parseFechaHoraMexico(fechaRespuesta) - parseFechaHoraMexico(fechaCreacion);
  if (ms < 0) return null;
  const totalHoras = Math.floor(ms / 3600000);
  const dias = Math.floor(totalHoras / 24);
  const horas = totalHoras % 24;
  return { dias, horas, texto: dias > 0 ? `${dias}d ${horas}h` : `${horas}h` };
}

function conTiempoRespuesta(solicitud) {
  return { ...solicitud, tiempo_respuesta: tiempoRespuestaSolicitud(solicitud.fecha_creacion, solicitud.fecha_respuesta) };
}

async function solicitudProveedorConDetalle(id) {
  const cabecera = await db.prepare(`${SELECT_SOLICITUDES_PROVEEDOR} WHERE s.id_solicitud = ?`).get(id);
  if (!cabecera) return null;
  return { ...cabecera, items: await itemsDeSolicitudProveedor(id) };
}

// Todas las solicitudes a proveedor de todas las cotizaciones (catalogo global, no atado a una
// cotizacion en particular): mismo alcance privado que Cotizaciones/Contactos/Destinos (cada
// usuario ve solo lo que el mismo creo, salvo administrador).
app.get('/api/solicitudes-proveedor', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const condiciones = [];
  const parametros = [];
  if (!req.session.esAdmin) {
    condiciones.push('s.usuario_id = ?');
    parametros.push(req.session.usuarioId);
  }
  const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
  const filas = await db.prepare(`${SELECT_SOLICITUDES_PROVEEDOR} ${where} ORDER BY s.fecha_creacion DESC`).all(...parametros);
  const conItems = await Promise.all(filas.map(async (f) => ({ ...conTiempoRespuesta(f), items: await itemsDeSolicitudProveedor(f.id_solicitud) })));
  res.json(conItems);
}));

// Borra una solicitud a proveedor (ej. una que se mando de mas por error). No afecta la
// cotizacion ni el proveedor, solo esa solicitud y sus items (ON DELETE CASCADE); no se puede
// deshacer, pero no hay problema en volver a generar otra si hiciera falta.
app.delete('/api/solicitudes-proveedor/:id', requirePermiso('catalogos', 'borrar'), ar(async (req, res) => {
  const solicitud = await db.prepare('SELECT * FROM solicitudes_proveedor WHERE id_solicitud = ?').get(req.params.id);
  if (!solicitud || !esDueno(solicitud, req)) return res.status(404).json({ error: 'Solicitud no encontrada' });
  await db.prepare('DELETE FROM solicitudes_proveedor WHERE id_solicitud = ?').run(req.params.id);
  res.status(204).end();
}));

// Solicitudes ya mandadas para esta cotizacion (para mostrar su estatus/respuesta en la pantalla).
app.get('/api/cotizaciones/:id/solicitudes-proveedor', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const cotizacion = await db.prepare('SELECT * FROM cotizaciones WHERE id_cotizacion = ?').get(req.params.id);
  if (!cotizacion || !esDueno(cotizacion, req)) return res.status(404).json({ error: 'Cotizacion no encontrada' });

  const filas = await db.prepare(`${SELECT_SOLICITUDES_PROVEEDOR} WHERE s.cotizacion_id = ? ORDER BY s.fecha_creacion DESC`).all(req.params.id);
  const conItems = await Promise.all(filas.map(async (f) => ({ ...conTiempoRespuesta(f), items: await itemsDeSolicitudProveedor(f.id_solicitud) })));
  res.json(conItems);
}));

// Genera una nueva solicitud (y su liga publica) para un producto de esta cotizacion. Hotel y
// Contacto se toman de la cotizacion por default, pero se pueden mandar distintos si el lugar de
// entrega real es otro.
app.post('/api/cotizaciones/:id/solicitudes-proveedor', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const cotizacion = await db.prepare('SELECT * FROM cotizaciones WHERE id_cotizacion = ?').get(req.params.id);
  if (!cotizacion || !esDueno(cotizacion, req)) return res.status(404).json({ error: 'Cotizacion no encontrada' });

  const proveedor = await db.prepare('SELECT * FROM proveedores WHERE id_proveedor = ?').get(req.body.proveedor_id);
  if (!proveedor || !esDueno(proveedor, req)) return res.status(400).json({ errores: ['El proveedor seleccionado no existe'] });

  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (!items.length) return res.status(400).json({ errores: ['Agrega al menos un producto'] });
  for (const it of items) {
    if (!(it.codigo || '').trim() || !(Number(it.cantidad) > 0)) {
      return res.status(400).json({ errores: ['Cada producto necesita código y cantidad mayor a 0'] });
    }
  }

  const id = await generarIdSolicitudProveedor();
  const token = crypto.randomBytes(24).toString('hex');

  await transaction(async (db) => {
    await db.prepare(`
      INSERT INTO solicitudes_proveedor (
        id_solicitud, cotizacion_id, proveedor_id, destino_id, contacto_id, lugar_entrega,
        token_publico, estatus, fecha_creacion, usuario_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Pendiente', to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), ?)
    `).run(
      id, req.params.id, req.body.proveedor_id,
      req.body.destino_id || cotizacion.destino_id || null,
      req.body.contacto_id || cotizacion.contacto_id || null,
      (req.body.lugar_entrega || '').trim() || null,
      token, req.session.usuarioId
    );
    for (const it of items) {
      await db.prepare(`
        INSERT INTO solicitud_proveedor_items (solicitud_id, cantidad, codigo, descripcion, marca)
        VALUES (?, ?, ?, ?, ?)
      `).run(id, Number(it.cantidad), it.codigo.trim(), (it.descripcion || '').trim() || null, (it.marca || '').trim() || null);
    }
  });

  res.status(201).json(await solicitudProveedorConDetalle(id));
}));

// Copia el precio_venta que respondio el proveedor a la partida de la cotizacion cuyo
// producto_item coincida con el codigo solicitado (si no hay una partida con ese codigo en la
// cotizacion, ese renglon simplemente no se toca).
app.put('/api/cotizaciones/:cotId/solicitudes-proveedor/:id/aplicar', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const cotizacion = await db.prepare('SELECT * FROM cotizaciones WHERE id_cotizacion = ?').get(req.params.cotId);
  if (!cotizacion || !esDueno(cotizacion, req)) return res.status(404).json({ error: 'Cotizacion no encontrada' });
  const solicitud = await db.prepare('SELECT * FROM solicitudes_proveedor WHERE id_solicitud = ? AND cotizacion_id = ?')
    .get(req.params.id, req.params.cotId);
  if (!solicitud) return res.status(404).json({ error: 'Solicitud no encontrada' });

  const items = await itemsDeSolicitudProveedor(req.params.id);
  let actualizados = 0;
  for (const it of items) {
    if (it.precio_venta === null || it.precio_venta === undefined) continue;
    const info = await db.prepare('UPDATE cotizacion_items SET precio_unitario = ? WHERE cotizacion_id = ? AND producto_item = ?')
      .run(it.precio_venta, req.params.cotId, it.codigo);
    actualizados += info.changes;
  }
  res.json({ actualizados, cotizacion: await cotizacionConDetalle(req.params.cotId) });
}));

// ---- Liga publica (sin login): la abre el Proveedor para responder ----

app.get('/api/rfq/:token', ar(async (req, res) => {
  const solicitud = await db.prepare(`${SELECT_SOLICITUDES_PROVEEDOR} WHERE s.token_publico = ?`).get(req.params.token);
  if (!solicitud) return res.status(404).json({ error: 'Solicitud no encontrada' });
  const items = await itemsDeSolicitudProveedor(solicitud.id_solicitud);
  // No se expone nada de la cotizacion real (precio de venta al hotel, negocio, etc.), solo lo
  // que el proveedor necesita ver para cotizar.
  res.json({
    id_solicitud: solicitud.id_solicitud,
    proveedor_nombre: solicitud.proveedor_nombre,
    destino_nombre: solicitud.destino_nombre,
    contacto_nombre: solicitud.contacto_nombre,
    lugar_entrega: solicitud.lugar_entrega,
    estatus: solicitud.estatus,
    fecha_creacion: solicitud.fecha_creacion,
    comentarios: solicitud.comentarios,
    items: items.map((it) => ({
      id: it.id, cantidad: it.cantidad, codigo: it.codigo, descripcion: it.descripcion, marca: it.marca,
      precio_venta: it.precio_venta, tiempo_entrega: it.tiempo_entrega, comentarios: it.comentarios,
    })),
  });
}));

async function responderSolicitudProveedor(solicitud, body) {
  const respuestas = Array.isArray(body.items) ? body.items : [];
  for (const r of respuestas) {
    if (!r.id) continue;
    await db.prepare('UPDATE solicitud_proveedor_items SET precio_venta = ?, tiempo_entrega = ?, comentarios = ? WHERE id = ? AND solicitud_id = ?')
      .run(numeroOpcional(r.precio_venta), (r.tiempo_entrega || '').trim() || null, (r.comentarios || '').trim() || null, r.id, solicitud.id_solicitud);
  }
  await db.prepare("UPDATE solicitudes_proveedor SET estatus = 'Respondida', fecha_respuesta = to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), comentarios = ? WHERE id_solicitud = ?")
    .run((body.comentarios || '').trim() || null, solicitud.id_solicitud);
}

app.post('/api/rfq/:token/responder', ar(async (req, res) => {
  const solicitud = await db.prepare('SELECT * FROM solicitudes_proveedor WHERE token_publico = ?').get(req.params.token);
  if (!solicitud) return res.status(404).json({ error: 'Solicitud no encontrada' });
  await responderSolicitudProveedor(solicitud, req.body);
  res.json({ ok: true });
}));

// ---- Portal de Proveedores: login con usuario/password (independiente de la sesion de Usuarios
// internos) para que un proveedor vea TODAS sus solicitudes pendientes en un solo lugar, sin
// depender de que le reenvien cada liga individual por token. ----

const intentosLoginProveedor = new Map();

app.post('/api/proveedor-portal/login', ar(async (req, res) => {
  const { usuario, password } = req.body;
  if (!usuario || !password) return res.status(400).json({ error: 'Usuario y password son requeridos' });

  const nombreUsuario = usuario.trim();
  let estado = intentosLoginProveedor.get(nombreUsuario);

  if (estado && estado.bloqueadoHasta) {
    if (estado.bloqueadoHasta > Date.now()) {
      const minutos = Math.ceil((estado.bloqueadoHasta - Date.now()) / 60000);
      return res.status(429).json({ error: `Demasiados intentos fallidos. Intenta de nuevo en ${minutos} minuto(s).` });
    }
    intentosLoginProveedor.delete(nombreUsuario);
    estado = undefined;
  }

  const p = await db.prepare('SELECT * FROM proveedores WHERE usuario = ?').get(nombreUsuario);
  if (!p || !p.password_hash || !verificarPassword(password, p.password_hash)) {
    const intentos = (estado ? estado.intentos : 0) + 1;
    if (intentos >= MAX_INTENTOS_LOGIN) {
      intentosLoginProveedor.set(nombreUsuario, { intentos, bloqueadoHasta: Date.now() + BLOQUEO_LOGIN_MS });
      return res.status(429).json({ error: 'Demasiados intentos fallidos. Intenta de nuevo en 60 minutos.' });
    }
    intentosLoginProveedor.set(nombreUsuario, { intentos, bloqueadoHasta: null });
    return res.status(401).json({ error: 'Usuario o password incorrectos' });
  }

  intentosLoginProveedor.delete(nombreUsuario);
  req.session.proveedorId = p.id_proveedor;
  req.session.proveedorNombre = p.nombre;

  res.json({ id_proveedor: p.id_proveedor, nombre: p.nombre });
}));

app.post('/api/proveedor-portal/logout', (req, res) => {
  req.session.destroy(() => res.status(204).end());
});

function requireProveedor(req, res, next) {
  if (!req.session.proveedorId) return res.status(401).json({ error: 'No autenticado' });
  next();
}

app.get('/api/proveedor-portal/me', requireProveedor, (req, res) => {
  res.json({ id_proveedor: req.session.proveedorId, nombre: req.session.proveedorNombre });
});

// Todas las solicitudes de este proveedor (de cualquier cotizacion), igual que la liga publica
// pero sin exponer nunca datos de otras cotizaciones o de otros proveedores.
app.get('/api/proveedor-portal/solicitudes', requireProveedor, ar(async (req, res) => {
  const filas = await db.prepare(`
    ${SELECT_SOLICITUDES_PROVEEDOR} WHERE s.proveedor_id = ? ORDER BY s.fecha_creacion DESC
  `).all(req.session.proveedorId);
  const conItems = await Promise.all(filas.map(async (f) => ({
    id_solicitud: f.id_solicitud, destino_nombre: f.destino_nombre, contacto_nombre: f.contacto_nombre,
    lugar_entrega: f.lugar_entrega, estatus: f.estatus, fecha_creacion: f.fecha_creacion, comentarios: f.comentarios,
    tiempo_respuesta: tiempoRespuestaSolicitud(f.fecha_creacion, f.fecha_respuesta),
    items: await itemsDeSolicitudProveedor(f.id_solicitud),
  })));
  res.json(conItems);
}));

app.post('/api/proveedor-portal/solicitudes/:id/responder', requireProveedor, ar(async (req, res) => {
  const solicitud = await db.prepare('SELECT * FROM solicitudes_proveedor WHERE id_solicitud = ? AND proveedor_id = ?')
    .get(req.params.id, req.session.proveedorId);
  if (!solicitud) return res.status(404).json({ error: 'Solicitud no encontrada' });
  await responderSolicitudProveedor(solicitud, req.body);
  res.json({ ok: true });
}));

async function actividadesDePendiente(pendienteId) {
  return db.prepare(`
    SELECT a.id_actividad, a.actividad FROM pendiente_actividades pa
    JOIN actividades a ON a.id_actividad = pa.actividad_id
    WHERE pa.pendiente_id = ?
    ORDER BY a.actividad
  `).all(pendienteId);
}

async function pendienteConActividades(id) {
  const p = await db.prepare('SELECT * FROM pendientes WHERE id_pendiente = ?').get(id);
  if (!p) return null;
  return { ...p, actividades: await actividadesDePendiente(id) };
}

async function reemplazarActividadesPendiente(pendienteId, actividadIds) {
  await db.prepare('DELETE FROM pendiente_actividades WHERE pendiente_id = ?').run(pendienteId);
  for (const actividadId of actividadIds || []) {
    if (actividadId) {
      await db.prepare('INSERT INTO pendiente_actividades (pendiente_id, actividad_id) VALUES (?, ?) ON CONFLICT (pendiente_id, actividad_id) DO NOTHING').run(pendienteId, actividadId);
    }
  }
}

async function contarNotasPendiente(pendienteId) {
  const fila = await db.prepare('SELECT COUNT(*) c FROM pendiente_notas WHERE pendiente_id = ?').get(pendienteId);
  return Number(fila.c);
}

// Versiones en lote de actividadesDePendiente/contarNotasPendiente: evita N+1 al listar.
async function actividadesDePendientesBatch(pendienteIds) {
  const mapa = new Map();
  if (!pendienteIds.length) return mapa;
  const filas = await db.prepare(`
    SELECT pa.pendiente_id, a.id_actividad, a.actividad FROM pendiente_actividades pa
    JOIN actividades a ON a.id_actividad = pa.actividad_id
    WHERE pa.pendiente_id = ANY(?)
    ORDER BY a.actividad
  `).all(pendienteIds);
  for (const f of filas) {
    if (!mapa.has(f.pendiente_id)) mapa.set(f.pendiente_id, []);
    mapa.get(f.pendiente_id).push({ id_actividad: f.id_actividad, actividad: f.actividad });
  }
  return mapa;
}

async function conteosNotasPendientesBatch(pendienteIds) {
  const mapa = new Map();
  if (!pendienteIds.length) return mapa;
  const filas = await db.prepare('SELECT pendiente_id, COUNT(*) c FROM pendiente_notas WHERE pendiente_id = ANY(?) GROUP BY pendiente_id').all(pendienteIds);
  for (const f of filas) mapa.set(f.pendiente_id, Number(f.c));
  return mapa;
}

app.get('/api/pendientes', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const pendientes = await db.prepare('SELECT * FROM pendientes ORDER BY fecha_compromiso IS NULL, fecha_compromiso, nombre').all();
  const pendienteIds = pendientes.map((p) => p.id_pendiente);
  const [actividadesPorPendiente, notasPorPendiente] = await Promise.all([
    actividadesDePendientesBatch(pendienteIds),
    conteosNotasPendientesBatch(pendienteIds),
  ]);
  res.json(pendientes.map((p) => ({
    ...p,
    actividades: actividadesPorPendiente.get(p.id_pendiente) || [],
    tiene_notas: (notasPorPendiente.get(p.id_pendiente) || 0) > 0,
  })));
}));

// Llamada, Correo Electronico y Mensaje de Texto son actividades de comunicacion: siempre
// deben quedar ligadas a un Contacto o un Hotel/Local, para que se puedan ver despues en el
// historial de ese catalogo (no se checa por ID de actividad porque esos IDs no son fijos,
// se busca por nombre normalizado).
const ACTIVIDADES_COMUNICACION = ['llamada', 'correo electronico', 'mensaje de texto'];

async function esActividadDeComunicacion(actividadIds) {
  if (!actividadIds || !actividadIds.length) return false;
  const filas = await db.prepare('SELECT actividad FROM actividades WHERE id_actividad = ANY(?)').all(actividadIds);
  return filas.some((f) => ACTIVIDADES_COMUNICACION.includes(quitarAcentos(f.actividad || '').toLowerCase()));
}

app.post('/api/pendientes', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const nombre = (req.body.nombre || '').trim();
  if (!nombre) return res.status(400).json({ errores: ['nombre es requerido'] });
  if (!Array.isArray(req.body.actividades) || req.body.actividades.length === 0) {
    return res.status(400).json({ errores: ['Selecciona al menos una actividad'] });
  }
  if (!(await referenciaPropia('negocios', 'id_negocio', req.body.negocio_id, req))) {
    return res.status(400).json({ errores: ['El negocio seleccionado no existe'] });
  }
  if (req.body.orden_id && !(await db.prepare('SELECT 1 FROM ordenes WHERE id = ?').get(req.body.orden_id))) {
    return res.status(400).json({ errores: ['La orden seleccionada no existe'] });
  }
  if (!(await referenciaPropia('contactos', 'id_contacto', req.body.contacto_id, req))) {
    return res.status(400).json({ errores: ['El contacto seleccionado no existe'] });
  }
  if (!(await referenciaPropia('destinos', 'id_destino', req.body.destino_id, req))) {
    return res.status(400).json({ errores: ['El hotel/local seleccionado no existe'] });
  }
  if (!req.body.contacto_id && !req.body.destino_id && await esActividadDeComunicacion(req.body.actividades)) {
    return res.status(400).json({ errores: ['Para Llamada, Correo Electrónico o Mensaje de Texto, selecciona un Contacto o un Hotel/Local'] });
  }

  const id = await generarIdPendiente();
  await db.prepare(`
    INSERT INTO pendientes (id_pendiente, nombre, fecha_compromiso, negocio_id, orden_id, contacto_id, destino_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, nombre, req.body.fecha_compromiso || null, req.body.negocio_id || null, req.body.orden_id || null,
    req.body.contacto_id || null, req.body.destino_id || null
  );
  await reemplazarActividadesPendiente(id, req.body.actividades);
  const pendiente = await pendienteConActividades(id);
  await sincronizarCreacionPendienteGoogle(pendiente);
  res.status(201).json(await pendienteConActividades(id));
}));

app.put('/api/pendientes/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const existente = await db.prepare('SELECT id_pendiente FROM pendientes WHERE id_pendiente = ?').get(req.params.id);
  if (!existente) return res.status(404).json({ error: 'Pendiente no encontrado' });

  const nombre = (req.body.nombre || '').trim();
  if (!nombre) return res.status(400).json({ errores: ['nombre es requerido'] });
  if (!Array.isArray(req.body.actividades) || req.body.actividades.length === 0) {
    return res.status(400).json({ errores: ['Selecciona al menos una actividad'] });
  }
  if (!(await referenciaPropia('contactos', 'id_contacto', req.body.contacto_id, req))) {
    return res.status(400).json({ errores: ['El contacto seleccionado no existe'] });
  }
  if (!(await referenciaPropia('destinos', 'id_destino', req.body.destino_id, req))) {
    return res.status(400).json({ errores: ['El hotel/local seleccionado no existe'] });
  }
  if (!req.body.contacto_id && !req.body.destino_id && await esActividadDeComunicacion(req.body.actividades)) {
    return res.status(400).json({ errores: ['Para Llamada, Correo Electrónico o Mensaje de Texto, selecciona un Contacto o un Hotel/Local'] });
  }

  await db.prepare(`
    UPDATE pendientes SET nombre = ?, fecha_compromiso = ?, contacto_id = ?, destino_id = ? WHERE id_pendiente = ?
  `).run(nombre, req.body.fecha_compromiso || null, req.body.contacto_id || null, req.body.destino_id || null, req.params.id);
  await reemplazarActividadesPendiente(req.params.id, req.body.actividades);
  const pendiente = await pendienteConActividades(req.params.id);
  await sincronizarEdicionPendienteGoogle(pendiente);
  res.json(await pendienteConActividades(req.params.id));
}));

app.delete('/api/pendientes/:id', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const existente = await db.prepare('SELECT google_task_id FROM pendientes WHERE id_pendiente = ?').get(req.params.id);
  if (!existente) return res.status(404).json({ error: 'Pendiente no encontrado' });
  await db.prepare('DELETE FROM pendientes WHERE id_pendiente = ?').run(req.params.id);
  await sincronizarBorradoPendienteGoogle(existente.google_task_id);
  res.status(204).end();
}));

// Notas de seguimiento de una tarea: bitacora de solo agregar (sin editar/borrar), sin
// limite de longitud, cada una con su fecha y hora de captura.
app.get('/api/pendientes/:id/notas', requirePermiso('catalogos', 'ver'), ar(async (req, res) => {
  const notas = await db.prepare(`
    SELECT * FROM pendiente_notas WHERE pendiente_id = ? ORDER BY creado_en DESC, id DESC
  `).all(req.params.id);
  res.json(notas);
}));

app.post('/api/pendientes/:id/notas', requirePermiso('catalogos', 'editar'), ar(async (req, res) => {
  const nota = (req.body.nota || '').trim();
  if (!nota) return res.status(400).json({ errores: ['nota es requerida'] });

  const pendiente = await db.prepare('SELECT id_pendiente FROM pendientes WHERE id_pendiente = ?').get(req.params.id);
  if (!pendiente) return res.status(404).json({ error: 'Pendiente no encontrado' });

  const info = await db.prepare('INSERT INTO pendiente_notas (pendiente_id, nota) VALUES (?, ?)').run(req.params.id, nota);
  res.status(201).json(await db.prepare('SELECT * FROM pendiente_notas WHERE id = ?').get(info.lastInsertRowid));
}));

// ---------- Reportes ----------

// Cantidades por Hotel (destino) + Articulo, para ordenes en un estatus determinado
// (por defecto "Pendiente" si existe en el catalogo). Filtro opcional por texto de articulo.
// Detalle de compra ACUMULA una fila por cada sincronizacion de NetSuite en la que aparece una
// orden+articulo (no reemplaza), asi que sumar todas las filas infla cantidad/importe segun
// cuantas veces se haya corrido el sync (mismo problema ya resuelto una vez para "Cantidad
// pedida" en Facturacion). "detalle_vigente" se queda solo con la fila del import mas reciente
// por (id, articulo) - la vigente - y es lo que deben usar TODOS los reportes de aqui en
// adelante que agreguen cantidades/importes de Detalle de compra.
//
// NetSuite tambien renombra items: cuando descontinua un codigo, el historico de ese renglon
// queda a veces sincronizado con el sufijo "_OLD" (el nombre viejo del item) y otras veces con el
// nombre nuevo, segun el momento exacto del sync (confirmado contra NetSuite en SO5910: el mismo
// renglon de 90 piezas aparece importado una vez como "HG55U800FNFXZA" y otra como
// "HG55U800FNFXZA_OLD", NO son 180 piezas reales). Por eso el agrupado de "vigente" ignora el
// sufijo "_OLD" al decidir que es el "mismo" articulo, y usa como nombre visible el mas reciente.
//
// A veces NetSuite renombra un articulo por completo, sin sufijo "_OLD" ni relacion textual (ej.
// confirmado en SO7808: el mismo renglon de 171 piezas aparece como "43UK670" y luego como
// "43UJ770H"). Eso no se puede detectar por texto, asi que se resuelve a mano con la tabla
// "articulos_alias" (articulo_viejo -> articulo_actual) conforme se van encontrando estos casos.
const CTE_DETALLE_VIGENTE = `
  WITH detalle_vigente AS (
    SELECT DISTINCT ON (dc.id, COALESCE(aa.articulo_actual, REGEXP_REPLACE(dc.articulo, '_OLD$', '')))
      dc.id, dc.articulo, dc.tipo, dc.numero_serie, dc.cantidad_vendida, dc.importe, dc.fecha
    FROM detalle_de_compra dc
    LEFT JOIN articulos_alias aa ON aa.articulo_viejo = dc.articulo
    WHERE dc.articulo IS NOT NULL AND dc.articulo != ''
    ORDER BY dc.id, COALESCE(aa.articulo_actual, REGEXP_REPLACE(dc.articulo, '_OLD$', '')), dc.creado_en DESC
  )
`;

// Los reportes de esta seccion solo interesan a partir de 2026 (lo anterior ya no es operativo).
const FECHA_DESDE_REPORTES = "o.fecha >= '2026-01-01'";

app.get('/api/reportes/articulos', requirePermiso('ordenes', 'ver'), ar(async (req, res) => {
  const { estatus, articulo, hotel } = req.query;

  let estatusIds;
  if (estatus !== undefined) {
    estatusIds = String(estatus).split(',').map((v) => v.trim()).filter(Boolean);
  } else {
    const pendiente = await db.prepare("SELECT id_estatus FROM estatus_catalogo WHERE estatus = 'Pendiente'").get();
    estatusIds = pendiente ? [String(pendiente.id_estatus)] : [];
  }

  const condiciones = [FECHA_DESDE_REPORTES];
  const parametros = [];

  if (estatusIds.length) {
    condiciones.push(`o.estatus_id IN (${estatusIds.map(() => '?').join(',')})`);
    parametros.push(...estatusIds);
  }
  if (articulo) {
    condiciones.push('dv.articulo ILIKE ?');
    parametros.push(`%${articulo}%`);
  }
  if (hotel) {
    condiciones.push('d.destino ILIKE ?');
    parametros.push(`%${hotel}%`);
  }

  const where = `WHERE ${condiciones.join(' AND ')}`;
  const filas = await db.prepare(`
    ${CTE_DETALLE_VIGENTE}
    SELECT
      d.destino AS hotel,
      dv.articulo,
      SUM(dv.cantidad_vendida) AS cantidad_total,
      SUM(dv.importe) AS importe_total,
      COUNT(DISTINCT dv.id) AS num_ordenes,
      STRING_AGG(DISTINCT dv.id, ', ' ORDER BY dv.id) AS pedidos
    FROM detalle_vigente dv
    JOIN ordenes o ON o.id = dv.id
    LEFT JOIN destinos d ON d.id_destino = o.destino_id
    ${where}
    GROUP BY d.destino, dv.articulo
    ORDER BY d.destino, dv.articulo
  `).all(...parametros);

  res.json({ estatusUsados: estatusIds, filas });
}));

// Ordenes que forman una combinacion Hotel+Articulo del reporte anterior (para mostrarlas como tarjetas).
app.get('/api/reportes/ordenes', requirePermiso('ordenes', 'ver'), ar(async (req, res) => {
  const { hotel, articulo, estatus } = req.query;
  if (!articulo) return res.status(400).json({ error: 'articulo es requerido' });

  let estatusIds;
  if (estatus !== undefined) {
    estatusIds = String(estatus).split(',').map((v) => v.trim()).filter(Boolean);
  } else {
    const pendiente = await db.prepare("SELECT id_estatus FROM estatus_catalogo WHERE estatus = 'Pendiente'").get();
    estatusIds = pendiente ? [String(pendiente.id_estatus)] : [];
  }

  const condiciones = ['dv.articulo = ?', FECHA_DESDE_REPORTES];
  const parametros = [articulo];

  if (hotel) {
    condiciones.push('d.destino = ?');
    parametros.push(hotel);
  } else {
    condiciones.push('o.destino_id IS NULL');
  }

  if (estatusIds.length) {
    condiciones.push(`o.estatus_id IN (${estatusIds.map(() => '?').join(',')})`);
    parametros.push(...estatusIds);
  }

  const where = `WHERE ${condiciones.join(' AND ')}`;
  const rows = await db.prepare(`
    ${CTE_DETALLE_VIGENTE}
    SELECT DISTINCT o.*, d.destino AS destino_nombre, TRIM(c.nombre || ' ' || COALESCE(c.apellido, '')) AS contacto_nombre,
      ec.estatus AS estatus_nombre, ee.estado_entrega AS estado_entrega_nombre
    FROM ordenes o
    JOIN detalle_vigente dv ON dv.id = o.id
    LEFT JOIN destinos d ON d.id_destino = o.destino_id
    LEFT JOIN contactos c ON c.id_contacto = o.contacto_id
    LEFT JOIN estatus_catalogo ec ON ec.id_estatus = o.estatus_id
    LEFT JOIN estados_entrega ee ON ee.id_estado_entrega = o.estado_entrega_id
    ${where}
    ORDER BY o.fecha DESC
  `).all(...parametros);

  res.json(rows);
}));

// ---------- Pendiente por facturar / Pendiente por entregar (por modelo) ----------
// Dos reportes "por modelo" (no por hotel, como el de arriba): cuanto falta por facturar o por
// entregar de cada articulo, sumado entre TODAS las ordenes/hoteles, con detalle por cliente y
// fecha de pedido al hacer clic en un modelo.
//
// "Pendiente por facturar" = sin ninguna factura asociada (mismo criterio que el chip
// "Pendientes de facturar" de Ordenes), excluyendo Cerrada/Cancelada: esas, sin factura, ya
// estan muertas (nunca se van a facturar) y se excluyen tambien alla (ver ordenEsOcultaPorDefecto
// en app.js).
//
// "Pendiente por entregar" = Estatus del sistema todavia no llega a facturacion/cierre:
// "Ejecución de la orden pendiente" (nada entregado) o "Parcialmente ejecutada" (entrega
// parcial) - el equivalente en español de los estatus nativos de NetSuite "Pending Fulfillment"/
// "Partially Fulfilled".
const ESTATUS_SISTEMA_PENDIENTE_ENTREGA = ['Ejecución de la orden pendiente', 'Parcialmente ejecutada'];

function condicionPendienteFacturar() {
  return `
    NOT EXISTS (
      SELECT 1 FROM facturacion_pedido_id fp JOIN facturacion f ON f.id = fp.id WHERE fp.pedido_id = o.id
    )
    AND o.estatus_sistema NOT IN ('Cerrada', 'Cancelada', 'Facturada')
    AND ${FECHA_DESDE_REPORTES}
  `;
}

// Una fila por Pedido (no por Modelo): un mismo modelo fisico a veces queda partido en dos
// codigos de NetSuite (ej. "HG55U800FNFXZA" y "HG55U800FNFXZA_OLD" cuando NetSuite renombra el
// SKU), lo que inflaba/fragmentaba el reporte agrupado por articulo. Agrupando por pedido cada
// orden aparece una sola vez con su hotel, estatus y el/los modelo(s) que trae, sin importar
// cuantos codigos distintos use NetSuite para el mismo producto.
//
// "reportes_ocultos" es un escape manual: a veces el sistema no puede distinguir una orden que
// ya esta resuelta en la realidad (ej. factura hecha fuera de NetSuite, o un desfase de
// sincronizacion) de una pendiente de verdad. El usuario la oculta a mano desde la UI y queda
// fuera del reporte (sin borrar la orden), con opcion de revertir.
// Filas "crudas" (una por Orden+Articulo, sin agregar): el cliente arma desde aqui las 3 vistas
// (por pedido, por cliente/hotel, detalle por producto) sin pedirle al servidor un endpoint por
// vista. Un pedido con varios articulos aparece en varias filas aqui, cada una con su propio
// cantidad/importe. Se registra igual para "pendiente-facturar" y "pendiente-entregar".
function registrarReportePendiente(clave, condicionSql, parametrosCondicion) {
  app.get(`/api/reportes/${clave}`, requirePermiso('ordenes', 'ver'), ar(async (req, res) => {
    const soloOcultas = req.query.ocultas === '1';
    const filas = await db.prepare(`
      ${CTE_DETALLE_VIGENTE}
      SELECT o.id AS orden_id, d.destino AS hotel, o.estatus_sistema,
        dv.articulo AS modelo, dv.cantidad_vendida AS cantidad, dv.importe AS importe
      FROM detalle_vigente dv
      JOIN ordenes o ON o.id = dv.id
      LEFT JOIN destinos d ON d.id_destino = o.destino_id
      WHERE ${condicionSql}
        AND ${soloOcultas ? 'EXISTS' : 'NOT EXISTS'} (
          SELECT 1 FROM reportes_ocultos ro WHERE ro.reporte = ? AND ro.orden_id = o.id
        )
      ORDER BY o.id, dv.articulo
    `).all(...parametrosCondicion, clave);
    const { n: totalOcultas } = await db.prepare(`
      SELECT COUNT(*) AS n FROM reportes_ocultos WHERE reporte = ?
    `).get(clave);
    res.json({ filas, totalOcultas: Number(totalOcultas) });
  }));

  app.post(`/api/reportes/${clave}/ocultar`, requirePermiso('ordenes', 'ver'), ar(async (req, res) => {
    const ordenes = Array.isArray(req.body.ordenes) ? req.body.ordenes.filter((v) => typeof v === 'string' && v.trim()) : [];
    if (!ordenes.length) return res.status(400).json({ error: 'ordenes es requerido y debe ser un arreglo no vacio' });

    for (const ordenId of ordenes) {
      await db.prepare(`
        INSERT INTO reportes_ocultos (reporte, orden_id) VALUES (?, ?)
        ON CONFLICT (reporte, orden_id) DO NOTHING
      `).run(clave, ordenId);
    }
    res.status(204).end();
  }));

  app.post(`/api/reportes/${clave}/restaurar`, requirePermiso('ordenes', 'ver'), ar(async (req, res) => {
    const ordenes = Array.isArray(req.body.ordenes) ? req.body.ordenes.filter((v) => typeof v === 'string' && v.trim()) : [];
    if (!ordenes.length) return res.status(400).json({ error: 'ordenes es requerido y debe ser un arreglo no vacio' });

    for (const ordenId of ordenes) {
      await db.prepare(`DELETE FROM reportes_ocultos WHERE reporte = ? AND orden_id = ?`).run(clave, ordenId);
    }
    res.status(204).end();
  }));
}

registrarReportePendiente('pendiente-facturar', condicionPendienteFacturar(), []);
registrarReportePendiente(
  'pendiente-entregar',
  `o.estatus_sistema IN (${ESTATUS_SISTEMA_PENDIENTE_ENTREGA.map(() => '?').join(',')}) AND ${FECHA_DESDE_REPORTES}`,
  ESTATUS_SISTEMA_PENDIENTE_ENTREGA
);

// ---------- Detalle de compra ----------
// "id" enlaza con ordenes.id pero NO es unico aqui: una orden puede tener varios articulos.

const SELECT_DETALLE = `
  SELECT dc.*, o.nombre AS orden_nombre, o.fecha AS orden_fecha
  FROM detalle_de_compra dc
  LEFT JOIN ordenes o ON o.id = dc.id
`;

function validarDetalle(body, { parcial = false } = {}) {
  const errores = [];
  const { id, cantidad_vendida, importe } = body;

  if (!parcial && (typeof id !== 'string' || id.trim() === '')) {
    errores.push('id es requerido y debe ser texto no vacio');
  }
  if (cantidad_vendida !== undefined && numeroOpcional(cantidad_vendida) === undefined) {
    errores.push('cantidad_vendida debe ser numerico');
  }
  if (importe !== undefined && numeroOpcional(importe) === undefined) {
    errores.push('importe debe ser numerico');
  }

  return errores;
}

app.get('/api/detalle-compra', requirePermiso('detalle_compra', 'ver'), ar(async (req, res) => {
  const { id, q } = req.query;
  let rows;
  if (id) {
    rows = await db.prepare(`${SELECT_DETALLE} WHERE dc.id = ? ORDER BY dc.id_detalle_compra`).all(id);
  } else if (q) {
    rows = await db.prepare(`${SELECT_DETALLE} WHERE dc.id ILIKE ? OR dc.articulo ILIKE ? OR dc.numero_serie ILIKE ? ORDER BY dc.fecha DESC`)
      .all(`%${q}%`, `%${q}%`, `%${q}%`);
  } else {
    rows = await db.prepare(`${SELECT_DETALLE} ORDER BY dc.fecha DESC`).all();
  }
  res.json(rows);
}));

app.get('/api/detalle-compra/:idDetalle', requirePermiso('detalle_compra', 'ver'), ar(async (req, res) => {
  const row = await db.prepare(`${SELECT_DETALLE} WHERE dc.id_detalle_compra = ?`).get(req.params.idDetalle);
  if (!row) return res.status(404).json({ error: 'Detalle no encontrado' });
  res.json(row);
}));

app.post('/api/detalle-compra', requirePermiso('detalle_compra', 'editar'), ar(async (req, res) => {
  const errores = validarDetalle(req.body);
  if (errores.length) return res.status(400).json({ errores });

  const b = req.body;
  const info = await db.prepare(`
    INSERT INTO detalle_de_compra (id, articulo, tipo, fecha, numero_serie, cantidad_vendida, importe)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    quitarAcentos(b.id.trim()),
    quitarAcentos(b.articulo) || null,
    quitarAcentos(b.tipo) || null,
    normalizarFecha(b.fecha) || null,
    quitarAcentos(b.numero_serie) || null,
    numeroOpcional(b.cantidad_vendida),
    numeroOpcional(b.importe)
  );

  res.status(201).json(await db.prepare(`${SELECT_DETALLE} WHERE dc.id_detalle_compra = ?`).get(info.lastInsertRowid));
}));

app.put('/api/detalle-compra/:idDetalle', requirePermiso('detalle_compra', 'editar'), ar(async (req, res) => {
  const existente = await db.prepare('SELECT * FROM detalle_de_compra WHERE id_detalle_compra = ?').get(req.params.idDetalle);
  if (!existente) return res.status(404).json({ error: 'Detalle no encontrado' });

  const errores = validarDetalle(req.body, { parcial: true });
  if (errores.length) return res.status(400).json({ errores });

  const b = req.body;
  const campo = (nombre, transform = quitarAcentos) => (b[nombre] !== undefined ? transform(b[nombre]) : existente[nombre]);

  await db.prepare(`
    UPDATE detalle_de_compra SET
      id = ?, articulo = ?, tipo = ?, fecha = ?, numero_serie = ?, cantidad_vendida = ?, importe = ?
    WHERE id_detalle_compra = ?
  `).run(
    campo('id'), campo('articulo'), campo('tipo'), campo('fecha', normalizarFecha), campo('numero_serie'),
    campo('cantidad_vendida', numeroOpcional), campo('importe', numeroOpcional),
    req.params.idDetalle
  );

  res.json(await db.prepare(`${SELECT_DETALLE} WHERE dc.id_detalle_compra = ?`).get(req.params.idDetalle));
}));

app.delete('/api/detalle-compra/:idDetalle', requirePermiso('detalle_compra', 'borrar'), ar(async (req, res) => {
  const info = await db.prepare('DELETE FROM detalle_de_compra WHERE id_detalle_compra = ?').run(req.params.idDetalle);
  if (info.changes === 0) return res.status(404).json({ error: 'Detalle no encontrado' });
  res.status(204).end();
}));

// Carga masiva por CSV. Columnas esperadas: id, articulo, tipo, fecha, numero_serie, cantidad_vendida, importe.
// "id" no es unico: cada fila se inserta (una orden puede repetirse con varios articulos).
app.post('/api/detalle-compra/importar-csv', requirePermiso('detalle_compra', 'editar'), ar(async (req, res) => {
  if (typeof req.body !== 'string' || !req.body.trim()) {
    return res.status(400).json({ error: 'Envia el contenido del CSV como texto (Content-Type: text/csv)' });
  }

  const registros = filasCsvAObjetos(parsearCSV(req.body));

  const resultado = await transaction(async (db) => {
    const errores = [];
    let insertadas = 0;

    for (let indice = 0; indice < registros.length; indice++) {
      const registro = registros[indice];
      const numeroFila = indice + 2;
      try {
        if (!registro.id) throw new Error('id es requerido');

        const cantidadVendida = registro.cantidad_vendida ? numeroOpcional(registro.cantidad_vendida) : null;
        if (cantidadVendida === undefined) throw new Error('cantidad_vendida debe ser numerico');
        const importe = registro.importe ? numeroOpcional(registro.importe) : null;
        if (importe === undefined) throw new Error('importe debe ser numerico');

        await db.prepare(`
          INSERT INTO detalle_de_compra (id, articulo, tipo, fecha, numero_serie, cantidad_vendida, importe)
          VALUES (@id, @articulo, @tipo, @fecha, @numero_serie, @cantidad_vendida, @importe)
        `).run({
          id: registro.id,
          articulo: registro.articulo || null,
          tipo: registro.tipo || null,
          fecha: registro.fecha ? normalizarFecha(registro.fecha) : null,
          numero_serie: registro.numero_serie || null,
          cantidad_vendida: cantidadVendida,
          importe,
        });

        insertadas++;
      } catch (e) {
        errores.push({ fila: numeroFila, id: registro.id || '(sin id)', error: e.message });
      }
    }

    return { insertadas, errores };
  });

  res.json({ total: registros.length, ...resultado });
}));

// El reporte "Detalle de ordenes de venta por articulo" de NetSuite viene agrupado: el codigo de
// articulo aparece una sola vez (fila con solo esa columna llena) y las lineas de esa venta van
// debajo sin repetirlo; tambien intercala filas de subtotal ("Total - <articulo>", "Total") y de
// categoria ("Articulo de inventario"). La unica columna que distingue una fila de datos real de
// cualquier otra fila (encabezado de articulo, categoria o subtotal) es que "Numero de documento"
// (columna D) tiene valor.
async function netsuiteDetalleXlsxARegistros(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const hoja = workbook.worksheets[0];
  if (!hoja) return [];

  // El reporte trae unas filas de titulo antes del encabezado real (con celdas combinadas A:G),
  // que ExcelJS expone repitiendo el mismo texto en todas las columnas de la fila; sin ubicar el
  // encabezado real esas filas de titulo se leerian como si fueran datos.
  let filaEncabezado = null;
  for (let numeroFila = 1; numeroFila <= Math.min(hoja.rowCount, 20); numeroFila++) {
    const fila = hoja.getRow(numeroFila);
    if (normalizarEncabezadoXlsx(fila.getCell(1).value) === 'articulo'
      && normalizarEncabezadoXlsx(fila.getCell(2).value) === 'tipo') {
      filaEncabezado = numeroFila;
      break;
    }
  }
  if (!filaEncabezado) return [];

  const registros = [];
  let articuloActual = null;

  for (let numeroFila = filaEncabezado + 1; numeroFila <= hoja.rowCount; numeroFila++) {
    const fila = hoja.getRow(numeroFila);
    const articulo = celdaXlsxATexto(fila.getCell(1).value, false);
    const idDocumento = celdaXlsxATexto(fila.getCell(4).value, false);

    if (idDocumento) {
      registros.push({
        id: idDocumento,
        articulo: articuloActual,
        tipo: celdaXlsxATexto(fila.getCell(2).value, false) || null,
        fecha: celdaXlsxATexto(fila.getCell(3).value, true) || null,
        numero_serie: celdaXlsxATexto(fila.getCell(5).value, false) || null,
        cantidad_vendida: celdaXlsxATexto(fila.getCell(6).value, false),
        importe: celdaXlsxATexto(fila.getCell(7).value, false),
      });
    } else if (articulo && !articulo.startsWith('Total')) {
      articuloActual = articulo;
    }
  }
  return registros;
}

// A diferencia de importar-csv (pensado para cargas manuales controladas, donde cada fila se
// inserta sin revisar duplicados), el reporte de NetSuite trae el historial completo cada vez que
// se descarga: si se insertara todo de nuevo en cada carga, el mismo detalle quedaria duplicado.
// Aqui una linea solo se inserta si no existe ya una identica (mismo id, articulo, fecha,
// numero_serie, cantidad_vendida e importe); no modifica ni borra nada agregado a mano.
async function procesarRegistrosDetalleCompra(db, registros) {
  const errores = [];
  let insertadas = 0;
  let omitidas = 0;

  for (let indice = 0; indice < registros.length; indice++) {
    const registro = registros[indice];
    const numeroFila = indice + 2;
    try {
      if (!registro.id) throw new Error('id es requerido');

      const cantidadVendida = registro.cantidad_vendida ? numeroOpcional(registro.cantidad_vendida) : null;
      if (cantidadVendida === undefined) throw new Error('cantidad_vendida debe ser numerico');
      const importe = registro.importe ? numeroOpcional(registro.importe) : null;
      if (importe === undefined) throw new Error('importe debe ser numerico');

      const fecha = registro.fecha ? normalizarFecha(registro.fecha) : null;
      const articulo = registro.articulo || null;
      const tipo = registro.tipo || null;
      const numeroSerie = registro.numero_serie || null;

      const existente = await db.prepare(`
        SELECT COUNT(*) c FROM detalle_de_compra
        WHERE id = ? AND articulo IS NOT DISTINCT FROM ? AND fecha IS NOT DISTINCT FROM ?
          AND numero_serie IS NOT DISTINCT FROM ? AND cantidad_vendida IS NOT DISTINCT FROM ?
          AND importe IS NOT DISTINCT FROM ?
      `).get(registro.id, articulo, fecha, numeroSerie, cantidadVendida, importe);

      if (Number(existente.c) > 0) { omitidas++; continue; }

      await db.prepare(`
        INSERT INTO detalle_de_compra (id, articulo, tipo, fecha, numero_serie, cantidad_vendida, importe)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(registro.id, articulo, tipo, fecha, numeroSerie, cantidadVendida, importe);

      insertadas++;
    } catch (e) {
      errores.push({ fila: numeroFila, id: registro.id || '(sin id)', error: e.message });
    }
  }

  return { insertadas, omitidas, errores };
}

app.post('/api/detalle-compra/importar-excel-netsuite', requirePermiso('detalle_compra', 'editar'), ar(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) {
    return res.status(400).json({ error: 'Envia el archivo .xlsx de NetSuite como binario (Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet)' });
  }

  let registros;
  try {
    registros = await netsuiteDetalleXlsxARegistros(req.body);
  } catch (e) {
    return res.status(400).json({ error: `No se pudo leer el archivo Excel: ${e.message}` });
  }

  const resultado = await transaction((db) => procesarRegistrosDetalleCompra(db, registros));
  res.json({ total: registros.length, ...resultado });
}));

// ---------- Facturacion ----------
// "id" (numero de documento, ej. INV8237, CM180) enlaza conceptualmente con una factura o nota de
// credito de NetSuite; NO es unico aqui: una factura puede tener varios articulos.

// pedido_id vive en su propia tabla (facturacion_pedido_id, keyed por el "id" de factura/nota de
// credito): la carga de NetSuite reemplaza el contenido de "facturacion" por completo cada vez
// (es un reporte que cambia), asi que cualquier dato que deba sobrevivir a esa carga no puede
// vivir en esa tabla. Un LEFT JOIN lo trae de vuelta al leer.
const SELECT_FACTURACION = `
  SELECT f.*, fp.pedido_id, fp.estatus_factura, d.destino hotel_nombre,
    (
      -- NO sumar: Detalle de compra acumula una fila por cada sincronizacion de NetSuite en la
      -- que aparece esa orden+articulo (no reemplaza), asi que sumar todas infla el total segun
      -- cuantas veces se haya corrido el sync. La fila del import mas reciente es la vigente.
      SELECT dc.cantidad_vendida FROM detalle_de_compra dc
      WHERE dc.id = fp.pedido_id AND dc.articulo = f.articulo
      ORDER BY dc.creado_en DESC
      LIMIT 1
    ) AS cantidad_pedida
  FROM facturacion f
  LEFT JOIN facturacion_pedido_id fp ON fp.id = f.id
  LEFT JOIN ordenes o ON o.id = fp.pedido_id
  LEFT JOIN destinos d ON d.id_destino = o.destino_id
`;

// Estatus de cobranza capturado a mano por factura (no lo trae NetSuite); vive junto a pedido_id
// en facturacion_pedido_id por la misma razon: sobrevivir al reemplazo total de "facturacion".
const ESTATUS_FACTURA_OPCIONES = ['Pendiente de pago', 'Pagada', 'Vencida'];

function validarFacturacion(body, { parcial = false } = {}) {
  const errores = [];
  const { id, cantidad_vendida, precio_venta, ingresos, estatus_factura } = body;

  if (!parcial && (typeof id !== 'string' || id.trim() === '')) {
    errores.push('id es requerido y debe ser texto no vacio');
  }
  if (cantidad_vendida !== undefined && numeroOpcional(cantidad_vendida) === undefined) {
    errores.push('cantidad_vendida debe ser numerico');
  }
  if (precio_venta !== undefined && numeroOpcional(precio_venta) === undefined) {
    errores.push('precio_venta debe ser numerico');
  }
  if (ingresos !== undefined && numeroOpcional(ingresos) === undefined) {
    errores.push('ingresos debe ser numerico');
  }
  if (estatus_factura && !ESTATUS_FACTURA_OPCIONES.includes(estatus_factura)) {
    errores.push(`estatus_factura debe ser una de: ${ESTATUS_FACTURA_OPCIONES.join(', ')}`);
  }

  return errores;
}

app.get('/api/facturacion', requirePermiso('facturacion', 'ver'), ar(async (req, res) => {
  const { id, q, pedido } = req.query;
  let rows;
  if (id) {
    rows = await db.prepare(`${SELECT_FACTURACION} WHERE f.id = ? ORDER BY f.id_facturacion`).all(id);
  } else if (pedido) {
    rows = await db.prepare(`${SELECT_FACTURACION} WHERE fp.pedido_id = ? ORDER BY f.fecha DESC`).all(pedido);
  } else if (q) {
    rows = await db.prepare(`${SELECT_FACTURACION} WHERE f.id ILIKE ? OR f.articulo ILIKE ? OR f.numero_serie ILIKE ? ORDER BY f.fecha DESC`)
      .all(`%${q}%`, `%${q}%`, `%${q}%`);
  } else {
    rows = await db.prepare(`${SELECT_FACTURACION} ORDER BY f.fecha DESC`).all();
  }
  res.json(rows);
}));

app.get('/api/facturacion/:idFacturacion', requirePermiso('facturacion', 'ver'), ar(async (req, res) => {
  const row = await db.prepare(`${SELECT_FACTURACION} WHERE f.id_facturacion = ?`).get(req.params.idFacturacion);
  if (!row) return res.status(404).json({ error: 'Registro de facturacion no encontrado' });
  res.json(row);
}));

// Guarda o borra la asociacion de pedido_id/estatus_factura para un "id" de factura/nota de
// credito. Vive en su propia tabla (ver comentario de SELECT_FACTURACION) para sobrevivir al
// reemplazo total de "facturacion" en cada carga de NetSuite. Si ambos quedan vacios, borra la
// fila (ya no hay nada que conservar).
async function asociarPedidoId(db, id, pedidoId, estatusFactura) {
  if (!id) return;
  if (!pedidoId && !estatusFactura) {
    await db.prepare('DELETE FROM facturacion_pedido_id WHERE id = ?').run(id);
    return;
  }
  await db.prepare(`
    INSERT INTO facturacion_pedido_id (id, pedido_id, estatus_factura)
    VALUES (?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET pedido_id = excluded.pedido_id, estatus_factura = excluded.estatus_factura, actualizado_en = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
  `).run(id, pedidoId, estatusFactura);
}

// Asocia (o borra, si pedido_id viene vacio) el Pedido de UN "id" de factura/nota de credito
// puntual, sin tocar el resto de sus campos. Pensado para el flujo de "Creado desde" (agente
// NetSuite): tanto el boton manual como la tarea programada guardan por aqui.
app.post('/api/facturacion/:id/pedido', requirePermiso('facturacion', 'editar'), ar(async (req, res) => {
  const id = quitarAcentos(req.params.id);
  const existe = await db.prepare('SELECT 1 FROM facturacion WHERE id = ? LIMIT 1').get(id);
  if (!existe) return res.status(404).json({ error: 'No existe ninguna factura con ese ID de documento' });

  const existente = await db.prepare('SELECT estatus_factura FROM facturacion_pedido_id WHERE id = ?').get(id);
  const pedidoId = quitarAcentos((req.body.pedido_id || '').trim()) || null;
  await asociarPedidoId(db, id, pedidoId, existente ? existente.estatus_factura : null);

  res.json({ ok: true, id, pedido_id: pedidoId });
}));

// Completa pedido_id (SO) en las facturas que no lo tienen, cruzando numeros de serie contra
// Detalle de compra: el mismo numero de serie en ambos lados es la misma pieza fisica, asi que
// la orden que la vendio es la orden correspondiente a esa factura. Solo aplica cuando el cruce
// da UNA sola orden candidata; con mas de una se deja para revision manual (no se adivina) y sin
// ninguna coincidencia tambien se deja intacta. Preserva el estatus_factura ya capturado.
app.post('/api/facturacion/completar-pedidos-por-serie', requirePermiso('facturacion', 'editar'), ar(async (req, res) => {
  const [facturas, detalle] = await Promise.all([
    db.prepare(`${SELECT_FACTURACION} WHERE fp.pedido_id IS NULL AND f.numero_serie IS NOT NULL AND f.numero_serie != ''`).all(),
    db.prepare("SELECT id, numero_serie FROM detalle_de_compra WHERE numero_serie IS NOT NULL AND numero_serie != ''").all(),
  ]);

  const ordenesPorSerie = new Map();
  for (const d of detalle) {
    for (const serie of d.numero_serie.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (!ordenesPorSerie.has(serie)) ordenesPorSerie.set(serie, new Set());
      ordenesPorSerie.get(serie).add(d.id);
    }
  }

  let completadas = 0;
  let ambiguas = 0;
  let sinCoincidencia = 0;
  const detalleAmbiguas = [];

  for (const f of facturas) {
    const series = f.numero_serie.split(',').map((s) => s.trim()).filter(Boolean);
    const ordenesCandidatas = new Set();
    for (const serie of series) {
      (ordenesPorSerie.get(serie) || []).forEach((o) => ordenesCandidatas.add(o));
    }
    if (ordenesCandidatas.size === 1) {
      const [ordenId] = [...ordenesCandidatas];
      await asociarPedidoId(db, f.id, ordenId, f.estatus_factura || null);
      completadas++;
    } else if (ordenesCandidatas.size > 1) {
      ambiguas++;
      detalleAmbiguas.push({ factura: f.id, ordenes: [...ordenesCandidatas] });
    } else {
      sinCoincidencia++;
    }
  }

  res.json({ total: facturas.length, completadas, ambiguas, sinCoincidencia, detalleAmbiguas: detalleAmbiguas.slice(0, 30) });
}));

app.post('/api/facturacion', requirePermiso('facturacion', 'editar'), ar(async (req, res) => {
  const errores = validarFacturacion(req.body);
  if (errores.length) return res.status(400).json({ errores });

  const b = req.body;
  const id = quitarAcentos(b.id.trim());
  const info = await db.prepare(`
    INSERT INTO facturacion (id, articulo, tipo, fecha, descripcion, numero_serie, cantidad_vendida, precio_venta, ingresos)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    quitarAcentos(b.articulo) || null,
    quitarAcentos(b.tipo) || null,
    normalizarFecha(b.fecha) || null,
    quitarAcentos(b.descripcion) || null,
    quitarAcentos(b.numero_serie) || null,
    numeroOpcional(b.cantidad_vendida),
    numeroOpcional(b.precio_venta),
    numeroOpcional(b.ingresos)
  );
  await asociarPedidoId(db, id, quitarAcentos(b.pedido_id) || null, b.estatus_factura || null);

  res.status(201).json(await db.prepare(`${SELECT_FACTURACION} WHERE f.id_facturacion = ?`).get(info.lastInsertRowid));
}));

app.put('/api/facturacion/:idFacturacion', requirePermiso('facturacion', 'editar'), ar(async (req, res) => {
  const existente = await db.prepare('SELECT * FROM facturacion WHERE id_facturacion = ?').get(req.params.idFacturacion);
  if (!existente) return res.status(404).json({ error: 'Registro de facturacion no encontrado' });

  const errores = validarFacturacion(req.body, { parcial: true });
  if (errores.length) return res.status(400).json({ errores });

  const b = req.body;
  const campo = (nombre, transform = quitarAcentos) => (b[nombre] !== undefined ? transform(b[nombre]) : existente[nombre]);
  const id = campo('id');

  await db.prepare(`
    UPDATE facturacion SET
      id = ?, articulo = ?, tipo = ?, fecha = ?, descripcion = ?, numero_serie = ?, cantidad_vendida = ?, precio_venta = ?, ingresos = ?
    WHERE id_facturacion = ?
  `).run(
    id, campo('articulo'), campo('tipo'), campo('fecha', normalizarFecha), campo('descripcion'), campo('numero_serie'),
    campo('cantidad_vendida', numeroOpcional), campo('precio_venta', numeroOpcional), campo('ingresos', numeroOpcional),
    req.params.idFacturacion
  );
  if (b.pedido_id !== undefined || b.estatus_factura !== undefined) {
    await asociarPedidoId(db, id, quitarAcentos(b.pedido_id) || null, b.estatus_factura || null);
  }

  res.json(await db.prepare(`${SELECT_FACTURACION} WHERE f.id_facturacion = ?`).get(req.params.idFacturacion));
}));

app.delete('/api/facturacion/:idFacturacion', requirePermiso('facturacion', 'borrar'), ar(async (req, res) => {
  const info = await db.prepare('DELETE FROM facturacion WHERE id_facturacion = ?').run(req.params.idFacturacion);
  if (info.changes === 0) return res.status(404).json({ error: 'Registro de facturacion no encontrado' });
  res.status(204).end();
}));

// Carga masiva por CSV. Columnas esperadas: id, articulo, tipo, fecha, descripcion, numero_serie,
// cantidad_vendida, precio_venta, ingresos, pedido_id. "id" no es unico: cada fila se inserta.
app.post('/api/facturacion/importar-csv', requirePermiso('facturacion', 'editar'), ar(async (req, res) => {
  if (typeof req.body !== 'string' || !req.body.trim()) {
    return res.status(400).json({ error: 'Envia el contenido del CSV como texto (Content-Type: text/csv)' });
  }

  const registros = filasCsvAObjetos(parsearCSV(req.body));

  const resultado = await transaction(async (db) => {
    const errores = [];
    let insertadas = 0;

    for (let indice = 0; indice < registros.length; indice++) {
      const registro = registros[indice];
      const numeroFila = indice + 2;
      try {
        if (!registro.id) throw new Error('id es requerido');

        const cantidadVendida = registro.cantidad_vendida ? numeroOpcional(registro.cantidad_vendida) : null;
        if (cantidadVendida === undefined) throw new Error('cantidad_vendida debe ser numerico');
        const precioVenta = registro.precio_venta ? numeroOpcional(registro.precio_venta) : null;
        if (precioVenta === undefined) throw new Error('precio_venta debe ser numerico');
        const ingresos = registro.ingresos ? numeroOpcional(registro.ingresos) : null;
        if (ingresos === undefined) throw new Error('ingresos debe ser numerico');

        await db.prepare(`
          INSERT INTO facturacion (id, articulo, tipo, fecha, descripcion, numero_serie, cantidad_vendida, precio_venta, ingresos)
          VALUES (@id, @articulo, @tipo, @fecha, @descripcion, @numero_serie, @cantidad_vendida, @precio_venta, @ingresos)
        `).run({
          id: registro.id,
          articulo: registro.articulo || null,
          tipo: registro.tipo || null,
          fecha: registro.fecha ? normalizarFecha(registro.fecha) : null,
          descripcion: registro.descripcion || null,
          numero_serie: registro.numero_serie || null,
          cantidad_vendida: cantidadVendida,
          precio_venta: precioVenta,
          ingresos,
        });
        if (registro.pedido_id) await asociarPedidoId(db, registro.id, registro.pedido_id);

        insertadas++;
      } catch (e) {
        errores.push({ fila: numeroFila, id: registro.id || '(sin id)', error: e.message });
      }
    }

    return { insertadas, errores };
  });

  res.json({ total: registros.length, ...resultado });
}));

// El reporte "Detalle de ventas por articulo" de NetSuite viene agrupado igual que el de Detalle
// de compra (el codigo de articulo aparece una sola vez y las lineas van debajo sin repetirlo, con
// filas de subtotal intercaladas), solo que con columnas distintas: Articulo, Tipo, Fecha, Numero
// de documento, Descripcion, Numeros de serie, Cantidad vendida, Precio de venta, Ingresos.
async function netsuiteFacturacionXlsxARegistros(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const hoja = workbook.worksheets[0];
  if (!hoja) return [];

  let filaEncabezado = null;
  for (let numeroFila = 1; numeroFila <= Math.min(hoja.rowCount, 20); numeroFila++) {
    const fila = hoja.getRow(numeroFila);
    if (normalizarEncabezadoXlsx(fila.getCell(1).value) === 'articulo'
      && normalizarEncabezadoXlsx(fila.getCell(2).value) === 'tipo') {
      filaEncabezado = numeroFila;
      break;
    }
  }
  if (!filaEncabezado) return [];

  const registros = [];
  let articuloActual = null;

  for (let numeroFila = filaEncabezado + 1; numeroFila <= hoja.rowCount; numeroFila++) {
    const fila = hoja.getRow(numeroFila);
    const articulo = celdaXlsxATexto(fila.getCell(1).value, false);
    const idDocumento = celdaXlsxATexto(fila.getCell(4).value, false);

    if (idDocumento) {
      registros.push({
        id: idDocumento,
        articulo: articuloActual,
        tipo: celdaXlsxATexto(fila.getCell(2).value, false) || null,
        fecha: celdaXlsxATexto(fila.getCell(3).value, true) || null,
        descripcion: celdaXlsxATexto(fila.getCell(5).value, false) || null,
        numero_serie: celdaXlsxATexto(fila.getCell(6).value, false) || null,
        cantidad_vendida: celdaXlsxATexto(fila.getCell(7).value, false),
        precio_venta: celdaXlsxATexto(fila.getCell(8).value, false),
        ingresos: celdaXlsxATexto(fila.getCell(9).value, false),
      });
    } else if (articulo && !articulo.startsWith('Total')) {
      articuloActual = articulo;
    }
  }
  return registros;
}

// A diferencia del resto de las cargas de NetSuite (que solo agregan lo nuevo), este reporte es
// la fuente de verdad completa de Facturacion: cada carga reemplaza el contenido entero de la
// tabla por lo que trae el archivo (TRUNCATE + insert) en vez de acumular historial, para que
// correcciones o cancelaciones hechas en NetSuite tambien se reflejen aqui. El pedido_id
// asociado a mano vive aparte, en facturacion_pedido_id (ver SELECT_FACTURACION), asi que
// sobrevive intacto al reemplazo. Precaucion: si el archivo no trae ninguna fila valida no se
// trunca nada (evita vaciar la tabla por un archivo equivocado o vacio).
async function procesarRegistrosFacturacion(db, registros) {
  const errores = [];
  const validos = [];

  for (let indice = 0; indice < registros.length; indice++) {
    const registro = registros[indice];
    const numeroFila = indice + 2;
    try {
      if (!registro.id) throw new Error('id es requerido');

      const cantidadVendida = registro.cantidad_vendida ? numeroOpcional(registro.cantidad_vendida) : null;
      if (cantidadVendida === undefined) throw new Error('cantidad_vendida debe ser numerico');
      const precioVenta = registro.precio_venta ? numeroOpcional(registro.precio_venta) : null;
      if (precioVenta === undefined) throw new Error('precio_venta debe ser numerico');
      const ingresos = registro.ingresos ? numeroOpcional(registro.ingresos) : null;
      if (ingresos === undefined) throw new Error('ingresos debe ser numerico');

      validos.push({
        id: registro.id,
        articulo: registro.articulo || null,
        tipo: registro.tipo || null,
        fecha: registro.fecha ? normalizarFecha(registro.fecha) : null,
        descripcion: registro.descripcion || null,
        numero_serie: registro.numero_serie || null,
        cantidad_vendida: cantidadVendida,
        precio_venta: precioVenta,
        ingresos,
      });
    } catch (e) {
      errores.push({ fila: numeroFila, id: registro.id || '(sin id)', error: e.message });
    }
  }

  if (!validos.length) return { insertadas: 0, errores, reemplazo: false };

  await db.prepare('TRUNCATE TABLE facturacion RESTART IDENTITY').run();
  for (const r of validos) {
    await db.prepare(`
      INSERT INTO facturacion (id, articulo, tipo, fecha, descripcion, numero_serie, cantidad_vendida, precio_venta, ingresos)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(r.id, r.articulo, r.tipo, r.fecha, r.descripcion, r.numero_serie, r.cantidad_vendida, r.precio_venta, r.ingresos);
  }

  return { insertadas: validos.length, errores, reemplazo: true };
}

app.post('/api/facturacion/importar-excel-netsuite', requirePermiso('facturacion', 'editar'), ar(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) {
    return res.status(400).json({ error: 'Envia el archivo .xlsx de NetSuite como binario (Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet)' });
  }

  let registros;
  try {
    registros = await netsuiteFacturacionXlsxARegistros(req.body);
  } catch (e) {
    return res.status(400).json({ error: `No se pudo leer el archivo Excel: ${e.message}` });
  }

  const resultado = await transaction((db) => procesarRegistrosFacturacion(db, registros));
  res.json({ total: registros.length, ...resultado });
}));

// Reporte "Informe de ordenes de venta por articulo, PO y Cantidades" (paso 4 del agente de
// NetSuite): trae varias filas por orden (una por articulo), con el numero de orden de NetSuite
// en la columna 8 ("Numero de documento", ej. SO6390), el PO del proveedor en la columna 9
// ("Nº de orden (proveedor)", ej. PO5624) y el vendedor en la columna 14 ("Representante de
// ventas principal: Nombre (agrupado)"). Columnas fijas por posicion, igual que el resto de
// los parsers de NetSuite en este archivo.
async function netsuitePoXlsxARegistros(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const hoja = workbook.worksheets[0];
  if (!hoja) return [];

  let filaEncabezado = null;
  for (let numeroFila = 1; numeroFila <= Math.min(hoja.rowCount, 20); numeroFila++) {
    const fila = hoja.getRow(numeroFila);
    if (normalizarEncabezadoXlsx(fila.getCell(8).value) === 'numero de documento') {
      filaEncabezado = numeroFila;
      break;
    }
  }
  if (!filaEncabezado) return [];

  const registros = [];
  for (let numeroFila = filaEncabezado + 1; numeroFila <= hoja.rowCount; numeroFila++) {
    const fila = hoja.getRow(numeroFila);
    const numeroDocumento = celdaXlsxATexto(fila.getCell(8).value, false);
    if (!numeroDocumento) continue;
    registros.push({
      numero_documento: numeroDocumento,
      po: celdaXlsxATexto(fila.getCell(9).value, false) || null,
      representante_ventas: celdaXlsxATexto(fila.getCell(14).value, false) || null,
    });
  }
  return registros;
}

// Complementa numero_oc (PO) y representante_ventas en Ordenes a partir de ese reporte: una orden
// puede traer mas de un PO distinto entre sus articulos, asi que se concatenan con " / " (no se
// puede elegir uno solo sin perder informacion); numero_oc nunca sobreescribe un valor que ya
// tenia algo capturado (a mano o de otra carga), pero representante_ventas si se actualiza siempre
// con lo que diga NetSuite - no tiene campo propio en el formulario, asi que no hay nada "a mano"
// que proteger, y si cambia el vendedor asignado en NetSuite se quiere reflejar aqui.
async function procesarRegistrosPoOrdenes(db, registros) {
  const posPorOrden = new Map();
  const representantePorOrden = new Map();
  for (const r of registros) {
    if (!posPorOrden.has(r.numero_documento)) posPorOrden.set(r.numero_documento, new Set());
    if (r.po) posPorOrden.get(r.numero_documento).add(r.po);
    if (r.representante_ventas && !representantePorOrden.has(r.numero_documento)) {
      representantePorOrden.set(r.numero_documento, r.representante_ventas);
    }
  }

  const errores = [];
  let actualizadas = 0;
  let omitidas = 0;
  let sinOrden = 0;
  let representantesActualizados = 0;

  const idsOrdenes = new Set([...posPorOrden.keys(), ...representantePorOrden.keys()]);
  for (const ordenId of idsOrdenes) {
    const posSet = posPorOrden.get(ordenId);
    const po = posSet && posSet.size ? [...posSet].sort().join(' / ') : null;
    const representante = representantePorOrden.get(ordenId) || null;
    try {
      if (po) {
        const info = await db.prepare(
          "UPDATE ordenes SET numero_oc = ? WHERE id = ? AND (numero_oc IS NULL OR numero_oc = '')"
        ).run(po, ordenId);
        if (info.changes) {
          actualizadas++;
        } else if (await db.prepare('SELECT 1 FROM ordenes WHERE id = ?').get(ordenId)) {
          omitidas++;
        } else {
          sinOrden++;
        }
      }
      if (representante) {
        const info = await db.prepare(
          'UPDATE ordenes SET representante_ventas = ? WHERE id = ? AND representante_ventas IS DISTINCT FROM ?'
        ).run(representante, ordenId, representante);
        if (info.changes) representantesActualizados++;
      }
    } catch (e) {
      errores.push({ orden: ordenId, error: e.message });
    }
  }

  return { ordenesConPo: posPorOrden.size, actualizadas, omitidas, sinOrden, representantesActualizados, errores };
}

app.post('/api/ordenes/importar-po-netsuite', requirePermiso('ordenes', 'editar'), ar(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) {
    return res.status(400).json({ error: 'Envia el archivo .xlsx de NetSuite como binario (Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet)' });
  }

  let registros;
  try {
    registros = await netsuitePoXlsxARegistros(req.body);
  } catch (e) {
    return res.status(400).json({ error: `No se pudo leer el archivo Excel: ${e.message}` });
  }

  const resultado = await transaction((db) => procesarRegistrosPoOrdenes(db, registros));
  res.json({ total: registros.length, ...resultado });
}));

// ---------- Sincronizacion automatica NetSuite (Agente Playwright) ----------
app.post('/api/netsuite/sincronizar', requirePermiso('ordenes', 'editar'), ar(async (req, res) => {
  const fs = require('fs');
  const { execFile } = require('child_process');
  const scriptPath = path.join(__dirname, 'scripts', 'descargar_reportes_netsuite.py');
  const carpetaDescargas = '/Users/ramonvillanueva/Downloads/descargas netsuite';

  if (process.env.VERCEL || !fs.existsSync(scriptPath)) {
    return res.json({ modoManual: true });
  }

  const nuevoPassword = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
  const args = [scriptPath, '--todos', '--headless'];
  if (nuevoPassword) {
    args.push('--password', nuevoPassword);
  }

  try {
    await new Promise((resolve, reject) => {
      execFile('python3', args, { cwd: __dirname, timeout: 240000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          const combinado = `${stdout || ''}\n${stderr || ''}`;
          err.combinado = combinado;
          return reject(err);
        }
        resolve(stdout);
      });
    });
  } catch (e) {
    const salida = e.combinado || e.message || '';
    if (salida.toLowerCase().includes('contraseña no válida') || salida.toLowerCase().includes('invalid login')) {
      return res.status(401).json({
        errorPassword: true,
        error: 'NetSuite rechazó la contraseña actual. Ingresa la nueva contraseña.',
      });
    }
    return res.status(500).json({
      error: `Error al descargar reportes de NetSuite: ${salida.split('\n').slice(-6).join(' | ')}`,
    });
  }

  function normalizarNombre(t) {
    return t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function buscarMasReciente(patron) {
    if (!fs.existsSync(carpetaDescargas)) return null;
    const archivos = fs.readdirSync(carpetaDescargas)
      .filter((n) => !n.startsWith('~$') && /\.xlsx$/i.test(n) && normalizarNombre(n).includes(patron))
      .map((n) => {
        const ruta = path.join(carpetaDescargas, n);
        return { nombre: n, ruta, mtime: fs.statSync(ruta).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    return archivos[0] || null;
  }

  const resumen = [];

  // 1. Ordenes
  const archOrdenes = buscarMasReciente('vistapredeterminadatransaccion');
  if (archOrdenes) {
    const reg = await netsuiteXlsxARegistros(fs.readFileSync(archOrdenes.ruta));
    const data = await transaction((dbConn) => procesarRegistrosOrdenes(dbConn, reg, req.session.usuarioId));
    resumen.push(`${archOrdenes.nombre} -> Ordenes: procesadas ${reg.length}, nuevas ${data.insertadas}, actualizadas ${data.actualizadas}, errores ${data.errores.length}`);
  }

  // 2. Detalle de compra
  const archDetalle = buscarMasReciente('detalledeordenesdeventaporarticulo');
  if (archDetalle) {
    const reg = await netsuiteDetalleXlsxARegistros(fs.readFileSync(archDetalle.ruta));
    const data = await transaction((dbConn) => procesarRegistrosDetalleCompra(dbConn, reg));
    resumen.push(`${archDetalle.nombre} -> Detalle de compra: procesadas ${reg.length}, nuevas ${data.insertadas}, ya existian ${data.omitidas}, errores ${data.errores.length}`);
  }

  // 3. Facturacion
  const archFact = buscarMasReciente('detalledeventasporarticulo');
  if (archFact) {
    const reg = await netsuiteFacturacionXlsxARegistros(fs.readFileSync(archFact.ruta));
    const data = await transaction((dbConn) => procesarRegistrosFacturacion(dbConn, reg));
    const det = data.reemplazo ? `tabla reemplazada, ${data.insertadas} registros` : 'no se reemplazo nada (0 filas validas)';
    resumen.push(`${archFact.nombre} -> Facturación: procesadas ${reg.length}, ${det}, errores ${data.errores.length}`);
  }

  // Tambien sincronizar con el servidor remoto si APP_BASE_URL esta configurado en .env
  const scriptSubir = path.join(__dirname, 'scripts', 'subir_ordenes_netsuite.js');
  if (fs.existsSync(scriptSubir) && fs.existsSync(path.join(__dirname, '.env'))) {
    await new Promise((resolve) => {
      execFile('node', ['--env-file=.env', scriptSubir], { cwd: __dirname, timeout: 120000 }, () => resolve());
    });
  }

  res.json({ ok: true, resumen });
}));

// ---------- Presupuesto de ventas ----------
// Un monto por mes (formato 'YYYY-MM') que se captura a mano; se compara contra las ventas
// reales de Facturacion de ese mismo mes (misma fuente que la tarjeta "Ventas del mes" del
// panel) para saber que tanto se va cumpliendo la meta.
app.get('/api/presupuesto-ventas', requirePermiso('facturacion', 'ver'), ar(async (req, res) => {
  const filas = await db.prepare(`
    SELECT COALESCE(p.anio_mes, v.anio_mes) anio_mes,
           p.monto presupuesto,
           COALESCE(v.ventas, 0) ventas
    FROM presupuesto_ventas p
    FULL OUTER JOIN (
      SELECT SUBSTRING(fecha, 1, 7) anio_mes, SUM(ingresos) ventas
      FROM facturacion
      WHERE fecha IS NOT NULL
      GROUP BY SUBSTRING(fecha, 1, 7)
    ) v ON v.anio_mes = p.anio_mes
    ORDER BY anio_mes DESC
  `).all();
  res.json(filas);
}));

app.post('/api/presupuesto-ventas', requirePermiso('facturacion', 'editar'), ar(async (req, res) => {
  const anioMes = String(req.body.anio_mes || '').trim();
  if (!/^\d{4}-\d{2}$/.test(anioMes)) return res.status(400).json({ error: 'anio_mes debe tener formato AAAA-MM' });
  const monto = numeroOpcional(req.body.monto);
  if (monto === undefined || monto === null || monto < 0) return res.status(400).json({ error: 'monto debe ser un numero mayor o igual a 0' });

  await db.prepare(`
    INSERT INTO presupuesto_ventas (anio_mes, monto)
    VALUES (?, ?)
    ON CONFLICT (anio_mes) DO UPDATE SET monto = excluded.monto, actualizado_en = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
  `).run(anioMes, monto);

  res.status(201).json({ anio_mes: anioMes, monto });
}));

app.delete('/api/presupuesto-ventas/:anioMes', requirePermiso('facturacion', 'borrar'), ar(async (req, res) => {
  const info = await db.prepare('DELETE FROM presupuesto_ventas WHERE anio_mes = ?').run(req.params.anioMes);
  if (info.changes === 0) return res.status(404).json({ error: 'Presupuesto no encontrado' });
  res.status(204).end();
}));

// ---------- Buscador global ----------
// Busca por nombre de Contacto, Destino o ID/nombre de Orden, y regresa junto con cada
// coincidencia todos sus registros asociados (ordenes, cotizaciones, negocios).
app.get('/api/buscar-global', ar(async (req, res) => {
  if (!req.session.usuarioId) return res.status(401).json({ error: 'No autenticado' });
  if (!req.session.esAdmin) {
    const permisos = await permisosDe(req.session.usuarioId, false);
    if (!permisos.ordenes.ver && !permisos.catalogos.ver) {
      return res.status(403).json({ error: 'No tienes permiso para esta accion' });
    }
  }

  const q = (req.query.q || '').trim();
  if (q.length < 2) return res.json({ contactos: [], destinos: [], ordenes: [], productos: [], plazas: [], grupos: [], cadenas: [] });
  const like = `%${q}%`;
  const soloPropios = !req.session.esAdmin;

  const contactos = soloPropios
    ? await db.prepare(`
        SELECT * FROM contactos
        WHERE usuario_id = ? AND (nombre ILIKE ? OR apellido ILIKE ? OR correo_electronico ILIKE ? OR id_publico ILIKE ?)
        ORDER BY nombre, apellido
      `).all(req.session.usuarioId, like, like, like, like)
    : await db.prepare(`
        SELECT * FROM contactos
        WHERE nombre ILIKE ? OR apellido ILIKE ? OR correo_electronico ILIKE ? OR id_publico ILIKE ?
        ORDER BY nombre, apellido
      `).all(like, like, like, like);

  const destinos = soloPropios
    ? await db.prepare('SELECT * FROM destinos WHERE usuario_id = ? AND destino ILIKE ? ORDER BY destino').all(req.session.usuarioId, like)
    : await db.prepare('SELECT * FROM destinos WHERE destino ILIKE ? ORDER BY destino').all(like);

  // Plaza/Grupo/Cadena son catalogos compartidos (sin usuario_id), igual que Productos: no se
  // filtran por dueno.
  const plazas = await db.prepare(`
    SELECT e.id_empresa, e.empresa, COUNT(de.id) AS destinos_asociados
    FROM empresas e LEFT JOIN destino_empresas de ON de.empresa_id = e.id_empresa
    WHERE e.empresa ILIKE ?
    GROUP BY e.id_empresa
    ORDER BY e.empresa
  `).all(like);
  const grupos = await db.prepare(`
    SELECT g.id_grupo, g.grupo, COUNT(dg.id) AS destinos_asociados
    FROM grupos g LEFT JOIN destino_grupos dg ON dg.grupo_id = g.id_grupo
    WHERE g.grupo ILIKE ?
    GROUP BY g.id_grupo
    ORDER BY g.grupo
  `).all(like);
  const cadenas = await db.prepare(`
    SELECT c.id_cadena, c.cadena, COUNT(dc.id) AS destinos_asociados
    FROM cadenas c LEFT JOIN destino_cadenas dc ON dc.cadena_id = c.id_cadena
    WHERE c.cadena ILIKE ?
    GROUP BY c.id_cadena
    ORDER BY c.cadena
  `).all(like);

  const ordenes = await db.prepare(`${SELECT_ORDENES} WHERE o.id ILIKE ? OR o.nombre ILIKE ? ORDER BY o.creado_en DESC`).all(like, like);

  const productos = await db.prepare(`${SELECT_PRODUCTOS} WHERE p.item ILIKE ? OR p.descripcion ILIKE ? ORDER BY p.item`).all(like, like);

  const contactosConRegistros = await Promise.all(contactos.map(async (c) => ({
    ...c,
    nombre_completo: [c.nombre, c.apellido].filter(Boolean).join(' '),
    ordenes: await db.prepare(`${SELECT_ORDENES} WHERE o.contacto_id = ? ORDER BY o.creado_en DESC`).all(c.id_contacto),
    cotizaciones: (await db.prepare(`${SELECT_COTIZACIONES} WHERE q.contacto_id = ? ORDER BY q.creado_en DESC`).all(c.id_contacto)).map(conEstatus),
    negocios: await negociosConImportesBatch(await db.prepare(`${SELECT_NEGOCIOS} WHERE n.contacto_id = ? ORDER BY n.creado_en DESC`).all(c.id_contacto)),
  })));

  const destinosConRegistros = await Promise.all(destinos.map(async (d) => ({
    ...d,
    ordenes: await db.prepare(`${SELECT_ORDENES} WHERE o.destino_id = ? ORDER BY o.creado_en DESC`).all(d.id_destino),
    cotizaciones: (await db.prepare(`${SELECT_COTIZACIONES} WHERE q.id_cotizacion IN (SELECT cotizacion_id FROM cotizacion_destinos WHERE destino_id = ?) ORDER BY q.creado_en DESC`).all(d.id_destino)).map(conEstatus),
    contactos: (await db.prepare(`
      SELECT c.* FROM contacto_destinos cd JOIN contactos c ON c.id_contacto = cd.contacto_id WHERE cd.destino_id = ?
      ORDER BY c.nombre, c.apellido
    `).all(d.id_destino)).map((c) => ({ ...c, nombre_completo: [c.nombre, c.apellido].filter(Boolean).join(' ') })),
  })));

  // Historial de un producto: en que cotizaciones se ha incluido (por producto_item, exacto) y
  // en que ordenes aparece en Detalle de compra (por texto de Articulo, coincidencia aproximada
  // ya que ese campo es libre y no esta ligado al catalogo de Productos).
  const productosConHistorial = await Promise.all(productos.map(async (p) => ({
    ...p,
    // El historial de cotizaciones de un producto solo muestra las propias (o todas si admin):
    // aunque el producto es compartido, el detalle de cada cotizacion es privado de su dueno.
    cotizaciones: soloPropios
      ? await db.prepare(`
          SELECT ci.cantidad, ci.precio_unitario, q.id_cotizacion, q.nombre, q.fecha_creacion, q.moneda, q.etapa,
            n.negocio AS negocio_nombre
          FROM cotizacion_items ci
          JOIN cotizaciones q ON q.id_cotizacion = ci.cotizacion_id
          LEFT JOIN negocios n ON n.id_negocio = q.negocio_id
          WHERE ci.producto_item = ? AND q.usuario_id = ?
          ORDER BY q.creado_en DESC
        `).all(p.item, req.session.usuarioId)
      : await db.prepare(`
          SELECT ci.cantidad, ci.precio_unitario, q.id_cotizacion, q.nombre, q.fecha_creacion, q.moneda, q.etapa,
            n.negocio AS negocio_nombre
          FROM cotizacion_items ci
          JOIN cotizaciones q ON q.id_cotizacion = ci.cotizacion_id
          LEFT JOIN negocios n ON n.id_negocio = q.negocio_id
          WHERE ci.producto_item = ?
          ORDER BY q.creado_en DESC
        `).all(p.item),
    ventas: await db.prepare(`
      SELECT dc.*, o.nombre AS orden_nombre
      FROM detalle_de_compra dc
      LEFT JOIN ordenes o ON o.id = dc.id
      WHERE dc.articulo ILIKE ?
      ORDER BY dc.fecha DESC
    `).all(`%${p.item}%`),
  })));

  res.json({ contactos: contactosConRegistros, destinos: destinosConRegistros, ordenes, productos: productosConHistorial, plazas, grupos, cadenas });
}));

// ---------- Panel General (pantalla de inicio) ----------
// Cada bloque solo se calcula/incluye si el usuario tiene permiso de ver el modulo del que
// viene (catalogos para Negocios/Cotizaciones, ordenes para Ordenes/Ventas, detalle_compra para
// Top articulos), igual que el resto de la app oculta secciones sin permiso en vez de fallar.
app.get('/api/panel/resumen', ar(async (req, res) => {
  if (!req.session.usuarioId) return res.status(401).json({ error: 'No autenticado' });
  const permisos = await permisosDe(req.session.usuarioId, req.session.esAdmin);
  const soloPropios = !req.session.esAdmin;
  const usuarioId = req.session.usuarioId;
  // CURRENT_DATE de Postgres (zona horaria America/Mexico_City) en vez de new Date() de Node
  // (que siempre es UTC): evita que "hoy" se adelante un dia por la tarde/noche en Mexico.
  const { hoy } = await db.prepare('SELECT (CURRENT_DATE)::text AS hoy').get();
  const inicioMes = `${hoy.slice(0, 7)}-01`;
  let desde = (req.query.desde || inicioMes).slice(0, 10);
  let hasta = (req.query.hasta || hoy).slice(0, 10);
  if (desde > hasta) [desde, hasta] = [hasta, desde];
  // El periodo anterior por default es "los N dias justo antes de desde" (N = duracion del
  // periodo actual). Para comparaciones alineadas a dia-de-la-semana (ej. "Semana": Lun-Mie vs.
  // el Lun-Mie de la semana pasada, no los 3 dias de calendario justo antes) el cliente puede
  // mandar su propio desdePrevio/hastaPrevio y se respeta tal cual.
  const largoPeriodo = diasEntre(desde, hasta) + 1;
  const hastaPrevioDefault = restarDiasIso(desde, 1);
  const desdePrevioDefault = restarDiasIso(hastaPrevioDefault, largoPeriodo - 1);
  const hastaPrevio = (req.query.hastaPrevio || hastaPrevioDefault).slice(0, 10);
  const desdePrevio = (req.query.desdePrevio || desdePrevioDefault).slice(0, 10);
  const resultado = {};

  if (permisos.catalogos.ver) {
    const negocios = soloPropios
      ? await db.prepare(`${SELECT_NEGOCIOS} WHERE n.usuario_id = ?`).all(usuarioId)
      : await db.prepare(SELECT_NEGOCIOS).all();
    const etapasCatalogo = await db.prepare('SELECT id_etapa, etapa FROM etapas_negocio ORDER BY orden NULLS LAST, id_etapa').all();
    const conteoPorEtapa = new Map();
    for (const n of negocios) {
      const nombre = n.etapa_nombre || 'Sin etapa';
      conteoPorEtapa.set(nombre, (conteoPorEtapa.get(nombre) || 0) + 1);
    }
    const etapasCierre = ['Cierre Ganado', 'Cierre Perdido'];
    resultado.negociosActivos = negocios.filter((n) => !etapasCierre.includes(n.etapa_nombre)).length;
    resultado.pipeline = etapasCatalogo.map((e) => ({ etapa: e.etapa, cantidad: conteoPorEtapa.get(e.etapa) || 0 }));

    const cotizaciones = (soloPropios
      ? await db.prepare(`${SELECT_COTIZACIONES} WHERE q.usuario_id = ?`).all(usuarioId)
      : await db.prepare(SELECT_COTIZACIONES).all()
    ).map(conEstatus);

    // Fecha real de cierre de un negocio = la fecha de cierre mas reciente entre sus
    // cotizaciones (el negocio avanza a Cierre Ganado/Perdido automaticamente cuando la ultima
    // cotizacion se cierra), no su fecha de creacion: un negocio creado hace meses y cerrado hoy
    // debe contar como cerrado "este mes".
    const cierreMaxPorNegocio = new Map();
    for (const c of cotizaciones) {
      if (!c.negocio_id || !c.fecha_cierre) continue;
      const actual = cierreMaxPorNegocio.get(c.negocio_id);
      if (!actual || c.fecha_cierre > actual) cierreMaxPorNegocio.set(c.negocio_id, c.fecha_cierre);
    }
    resultado.negociosCerradosMes = negocios.filter((n) => {
      if (!etapasCierre.includes(n.etapa_nombre)) return false;
      const fechaCierre = cierreMaxPorNegocio.get(n.id_negocio) || n.creado_en;
      return (fechaCierre || '') >= inicioMes;
    }).length;

    resultado.cotizacionesVigentes = cotizaciones.filter((c) => c.estatus === 'Vigente').length;
    // "Por vencer" = vigente y su vencimiento cae dentro de los proximos 14 dias (no solo las
    // 6 mas cercanas sin importar que tan lejos esten).
    const limiteProximos14Dias = restarDiasIso(hoy, -14);
    resultado.cotizacionesPorVencer = cotizaciones
      .filter((c) => c.estatus === 'Vigente' && c.fecha_vencimiento && c.fecha_vencimiento <= limiteProximos14Dias)
      .sort((a, b) => a.fecha_vencimiento.localeCompare(b.fecha_vencimiento))
      .map((c) => ({
        id_cotizacion: c.id_cotizacion, nombre: c.nombre, destino_nombre: c.destino_nombre,
        contacto_nombre: c.contacto_nombre, gran_total: c.gran_total, moneda: c.moneda,
        fecha_vencimiento: c.fecha_vencimiento,
      }));

    // Cotizaciones vencidas que siguen en Negociacion (no se cerraron Ganada/Perdida antes de
    // caducar): son las que necesitan mantenimiento, ya sea renovar la fecha o cerrarlas.
    resultado.cotizacionesVencidas = cotizaciones
      .filter((c) => c.estatus === 'Vencido' && ['Negociacion', 'Pendiente'].includes(c.etapa))
      .sort((a, b) => a.fecha_vencimiento.localeCompare(b.fecha_vencimiento))
      .slice(0, 6)
      .map((c) => ({
        id_cotizacion: c.id_cotizacion, nombre: c.nombre, destino_nombre: c.destino_nombre,
        contacto_nombre: c.contacto_nombre, gran_total: c.gran_total, moneda: c.moneda,
        fecha_vencimiento: c.fecha_vencimiento,
      }));

    resultado.tareasHoy = await db.prepare(`
      SELECT id_pendiente, nombre, fecha_compromiso FROM pendientes
      WHERE fecha_compromiso = ? ORDER BY nombre
    `).all(hoy);

    // Resumen del periodo, default el mes en curso: cuantas cotizaciones se crearon (por Fecha
    // de creacion) y cuantas se ganaron/perdieron (por Fecha de cierre, NO de creacion: una
    // cotizacion creada hace un mes y ganada hoy debe contar como ganada "esta semana", no
    // quedar invisible por haberse creado fuera del rango). Su importe por moneda (USD y MXN se
    // suman aparte, no se mezclan), y la comparacion contra el periodo inmediato anterior de la
    // misma duracion (igual que "vs. el mes pasado").
    const sumaPorMoneda = (lista, moneda) => lista
      .filter((c) => c.moneda === moneda)
      .reduce((acc, c) => acc + Number(c.gran_total || 0), 0);

    const enRango = (fecha, ini, fin) => fecha >= ini && fecha <= fin;
    // Cotizaciones cerradas antes de que existiera fecha_cierre no tienen valor ahi (se
    // respaldaron con fecha_creacion en la migracion, pero una cotizacion Ganada/Perdida nueva
    // sin fecha_cierre por algun motivo no deberia caer siempre en rango por accidente).
    const fechaCierreDe = (c) => c.fecha_cierre || c.fecha_creacion;

    const cotizacionesPeriodo = cotizaciones.filter((c) => enRango(c.fecha_creacion, desde, hasta));
    const cotizacionesPeriodoPrevio = cotizaciones.filter((c) => enRango(c.fecha_creacion, desdePrevio, hastaPrevio));
    const cotizacionesGanadasPeriodo = cotizaciones.filter((c) => c.etapa === 'Ganada' && enRango(fechaCierreDe(c), desde, hasta));
    const cotizacionesGanadasPeriodoPrevio = cotizaciones.filter((c) => c.etapa === 'Ganada' && enRango(fechaCierreDe(c), desdePrevio, hastaPrevio));
    const cotizacionesPerdidasPeriodo = cotizaciones.filter((c) => c.etapa === 'Perdida' && enRango(fechaCierreDe(c), desde, hasta));
    const cotizacionesPerdidasPeriodoPrevio = cotizaciones.filter((c) => c.etapa === 'Perdida' && enRango(fechaCierreDe(c), desdePrevio, hastaPrevio));

    resultado.resumenPeriodo = {
      desde, hasta, desdePrevio, hastaPrevio,
      creadas: cotizacionesPeriodo.length,
      creadasPrevio: cotizacionesPeriodoPrevio.length,
      ganadas: cotizacionesGanadasPeriodo.length,
      ganadasPrevio: cotizacionesGanadasPeriodoPrevio.length,
      ganadasImporteUsd: sumaPorMoneda(cotizacionesGanadasPeriodo, 'USD'),
      ganadasImporteMxn: sumaPorMoneda(cotizacionesGanadasPeriodo, 'MXN'),
      perdidas: cotizacionesPerdidasPeriodo.length,
      perdidasPrevio: cotizacionesPerdidasPeriodoPrevio.length,
    };
  }

  if (permisos.ordenes.ver) {
    const enUso = await db.prepare(`
      SELECT COUNT(*) c, COALESCE(SUM(o.importe), 0) ventas
      FROM ordenes o JOIN estatus_catalogo e ON e.id_estatus = o.estatus_id
      WHERE e.estatus = 'Pendiente'
    `).get();
    resultado.ordenesPendientes = Number(enUso.c);
    // "Cargadas en el mes" = por creado_en (cuando se registro la orden en el CRM), no por su
    // propia fecha: refleja la actividad de captura del mes, distinto de cuando se facturo.
    const ventasOrdenesCargadasMes = await db.prepare('SELECT COALESCE(SUM(importe), 0) ventas FROM ordenes WHERE creado_en >= ?').get(inicioMes);
    resultado.ventasOrdenesCargadasMes = Number(ventasOrdenesCargadasMes.ventas);
  }

  if (permisos.facturacion.ver) {
    const ventasMes = await db.prepare('SELECT COALESCE(SUM(ingresos), 0) ventas FROM facturacion WHERE fecha >= ?').get(inicioMes);
    resultado.ventasMes = Number(ventasMes.ventas);
  }

  res.json(resultado);
}));

// Pestaña "Resultados": venta real de Facturacion contra el Presupuesto de ventas, en dos
// vistas. "Acumulado del anio" siempre es el anio en curso, de enero al ultimo mes ya cerrado
// (ej. si hoy es 1 de septiembre, considera hasta agosto; septiembre sigue en curso y no cuenta
// todavia) - no se ve afectado por los filtros, es un pulso fijo de "como vamos este anio". "Mes
// seleccionado" si usa los filtros Año/Mes (con anio/mes del ultimo mes cerrado como default si
// no se especifican), para revisar el detalle de un mes puntual.
app.get('/api/resultados/resumen', ar(async (req, res) => {
  if (!req.session.usuarioId) return res.status(401).json({ error: 'No autenticado' });
  const permisos = await permisosDe(req.session.usuarioId, req.session.esAdmin);
  const resultado = {};

  // CURRENT_DATE de Postgres (America/Mexico_City) en vez de new Date() de Node (UTC), mismo
  // motivo que en /api/panel/resumen: evita que "hoy" se adelante por la tarde/noche en Mexico.
  // Se calcula una sola vez, fuera de los bloques de permisos, porque tanto Facturacion (venta)
  // como Ordenes (ranking de hoteles) lo necesitan.
  const fechasBase = await db.prepare(`
    SELECT to_char(date_trunc('month', CURRENT_DATE) - interval '1 day', 'YYYY-MM') ultimo_mes_cerrado
  `).get();
  const ultimoMesCerrado = fechasBase.ultimo_mes_cerrado;
  // Ambos filtros son independientes en la URL, pero por default resuelven al mismo periodo: el
  // anio en curso y su ultimo mes ya cerrado (ej. hoy 1-sep -> anio 2026, mes agosto). "Acumulado"
  // y "Mes seleccionado" comparten este mismo anio/mes resuelto - no son dos periodos distintos,
  // "Acumulado" es simplemente enero hasta ese mes (inclusive) del mismo anio.
  const anio = (req.query.anio || '').trim() || ultimoMesCerrado.slice(0, 4);
  const mes = (req.query.mes || '').trim() || ultimoMesCerrado.slice(5, 7);
  const anioMes = `${anio}-${mes}`;
  // Rango [inicio, fin) de "enero a `mes` inclusive" de un anio dado. Se usa tanto para el anio
  // seleccionado como, desplazado un anio atras, para la comparativa año contra año.
  function rangoAcumulado(anioBase, mesBase) {
    const inicio = `${anioBase}-01-01`;
    const mesSig = Number(mesBase) === 12 ? 1 : Number(mesBase) + 1;
    const anioSig = Number(mesBase) === 12 ? Number(anioBase) + 1 : Number(anioBase);
    return { inicio, fin: `${anioSig}-${String(mesSig).padStart(2, '0')}-01` };
  }
  const anioAnterior = String(Number(anio) - 1);
  const { inicio: inicioAnioSeleccionado, fin: finAcumuladoExclusivo } = rangoAcumulado(anio, mes);
  const { inicio: inicioAnioAnterior, fin: finAcumuladoAnteriorExclusivo } = rangoAcumulado(anioAnterior, mes);
  const anioMesAnterior = `${anioAnterior}-${mes}`;

  // % de crecimiento/caida (positivo = crecio, negativo = cayo) de "actual" contra "anterior".
  // null si no hay venta del anio anterior con que comparar (division entre cero sin sentido).
  function cambioAnual(actual, anterior) {
    return anterior ? ((actual - anterior) / anterior) * 100 : null;
  }

  if (permisos.facturacion.ver) {
    const ventaYtd = await db.prepare('SELECT COALESCE(SUM(ingresos), 0) v FROM facturacion WHERE fecha >= ? AND fecha < ?')
      .get(inicioAnioSeleccionado, finAcumuladoExclusivo);
    const presupuestoYtd = await db.prepare('SELECT COALESCE(SUM(monto), 0) p FROM presupuesto_ventas WHERE anio_mes >= ? AND anio_mes <= ?')
      .get(`${anio}-01`, anioMes);
    const ventaYtdAnioAnterior = await db.prepare('SELECT COALESCE(SUM(ingresos), 0) v FROM facturacion WHERE fecha >= ? AND fecha < ?')
      .get(inicioAnioAnterior, finAcumuladoAnteriorExclusivo);

    const ventaYtdNum = Number(ventaYtd.v);
    const presupuestoYtdNum = Number(presupuestoYtd.p);
    const ventaYtdAnioAnteriorNum = Number(ventaYtdAnioAnterior.v);
    resultado.ytd = {
      anio,
      desde: '01',
      hasta: mes,
      venta: ventaYtdNum,
      presupuesto: presupuestoYtdNum || null,
      alcance: presupuestoYtdNum ? (ventaYtdNum / presupuestoYtdNum) * 100 : null,
      diferencia: presupuestoYtdNum ? ventaYtdNum - presupuestoYtdNum : null,
      ventaAnioAnterior: ventaYtdAnioAnteriorNum || null,
      cambioAnual: cambioAnual(ventaYtdNum, ventaYtdAnioAnteriorNum),
    };

    // Avance contra el presupuesto de los 12 meses del año (no solo Enero-"hasta" como en
    // resultado.ytd.presupuesto/alcance): cuanto se lleva acumulado, cuanto falta para cubrir
    // TODO el presupuesto anual y cuanto habria que vender en promedio cada uno de los meses que
    // quedan para alcanzarlo. Si ya se acumulo mas que el presupuesto completo, "restante" sale
    // negativo y ventaMensualNecesaria se deja en 0 (ya no falta nada, no un numero negativo).
    const presupuestoAnioCompleto = await db.prepare('SELECT COALESCE(SUM(monto), 0) p FROM presupuesto_ventas WHERE anio_mes LIKE ?').get(`${anio}-%`);
    const presupuestoAnioCompletoNum = Number(presupuestoAnioCompleto.p);
    const mesesRestantes = 12 - Number(mes);
    const restanteAnual = presupuestoAnioCompletoNum - ventaYtdNum;
    resultado.presupuestoAnual = {
      anio,
      hasta: mes,
      presupuestoTotal: presupuestoAnioCompletoNum || null,
      acumulado: ventaYtdNum,
      restante: presupuestoAnioCompletoNum ? restanteAnual : null,
      porcentaje: presupuestoAnioCompletoNum ? (ventaYtdNum / presupuestoAnioCompletoNum) * 100 : null,
      mesesRestantes,
      ventaMensualNecesaria: presupuestoAnioCompletoNum
        ? (mesesRestantes > 0 ? Math.max(restanteAnual, 0) / mesesRestantes : null)
        : null,
      cumplido: presupuestoAnioCompletoNum ? restanteAnual <= 0 : null,
    };

    const ventaMes = await db.prepare('SELECT COALESCE(SUM(ingresos), 0) v FROM facturacion WHERE fecha LIKE ?').get(`${anioMes}-%`);
    const presupuestoMes = await db.prepare('SELECT monto FROM presupuesto_ventas WHERE anio_mes = ?').get(anioMes);
    const ventaMesAnioAnterior = await db.prepare('SELECT COALESCE(SUM(ingresos), 0) v FROM facturacion WHERE fecha LIKE ?').get(`${anioMesAnterior}-%`);

    const ventaMesNum = Number(ventaMes.v);
    const presupuestoMesNum = presupuestoMes ? Number(presupuestoMes.monto) : null;
    const ventaMesAnioAnteriorNum = Number(ventaMesAnioAnterior.v);
    resultado.mesSeleccionado = {
      anioMes,
      venta: ventaMesNum,
      presupuesto: presupuestoMesNum,
      alcance: presupuestoMesNum ? (ventaMesNum / presupuestoMesNum) * 100 : null,
      diferencia: presupuestoMesNum !== null ? ventaMesNum - presupuestoMesNum : null,
      ventaAnioAnterior: ventaMesAnioAnteriorNum || null,
      cambioAnual: cambioAnual(ventaMesNum, ventaMesAnioAnteriorNum),
    };

    // Serie de los 12 meses (enero a diciembre) del anio seleccionado, para graficar venta vs
    // presupuesto mes a mes (a diferencia de "Acumulado", que solo llega hasta el mes elegido,
    // aqui se muestran los 12 aunque los que sigan al mes elegido salgan en 0/sin presupuesto).
    const filasVenta = await db.prepare("SELECT SUBSTRING(fecha, 6, 2) mes, SUM(ingresos) v FROM facturacion WHERE fecha LIKE ? GROUP BY 1")
      .all(`${anio}-%`);
    const filasPresupuesto = await db.prepare('SELECT SUBSTRING(anio_mes, 6, 2) mes, monto FROM presupuesto_ventas WHERE anio_mes LIKE ?')
      .all(`${anio}-%`);
    const ventaPorMes = new Map(filasVenta.map((f) => [f.mes, Number(f.v)]));
    const presupuestoPorMes = new Map(filasPresupuesto.map((f) => [f.mes, Number(f.monto)]));

    resultado.serieAnual = {
      anio,
      meses: Array.from({ length: 12 }, (_, indice) => {
        const mesIndice = String(indice + 1).padStart(2, '0');
        return { mes: mesIndice, venta: ventaPorMes.get(mesIndice) || 0, presupuesto: presupuestoPorMes.has(mesIndice) ? presupuestoPorMes.get(mesIndice) : null };
      }),
    };

    // Top 10 productos por venta (Facturacion trae codigo/cantidad de articulo, a diferencia de
    // Ordenes que no desglosa por producto). "Acumulado" = mismo rango que resultado.ytd.
    resultado.topProductosYtd = await db.prepare(`
      SELECT articulo codigo, SUM(cantidad_vendida) cantidad, SUM(ingresos) venta
      FROM facturacion WHERE fecha >= ? AND fecha < ? AND articulo IS NOT NULL
      GROUP BY articulo ORDER BY venta DESC LIMIT 10
    `).all(inicioAnioSeleccionado, finAcumuladoExclusivo).then((filas) => filas.map((f) => ({ ...f, cantidad: Number(f.cantidad), venta: Number(f.venta) })));

    resultado.topProductosMes = await db.prepare(`
      SELECT articulo codigo, SUM(cantidad_vendida) cantidad, SUM(ingresos) venta
      FROM facturacion WHERE fecha LIKE ? AND articulo IS NOT NULL
      GROUP BY articulo ORDER BY venta DESC LIMIT 10
    `).all(`${anioMes}-%`).then((filas) => filas.map((f) => ({ ...f, cantidad: Number(f.cantidad), venta: Number(f.venta) })));

    // Top 10 hoteles por venta FACTURADA (no por ordenes cargadas: toda la pagina reporta venta
    // real de Facturacion, asi que el ranking de hoteles tiene que ser consistente con eso).
    // Facturacion no trae el hotel directamente, solo llega via el pedido_id ya asociado a mano
    // (facturacion_pedido_id -> ordenes -> destino). Todo LEFT JOIN + CASE en una sola consulta
    // (no INNER JOIN) para no perder filas en silencio por ninguno de los dos motivos posibles de
    // "sin hotel": la factura no tiene pedido_id asociado, o si lo tiene, ese pedido no tiene
    // destino_id capturado. La lista siempre debe sumar el 100% de la venta del periodo.
    const topHoteles = async (condicionFecha, parametro) => {
      const todos = await db.prepare(`
        SELECT
          CASE WHEN fp.id IS NULL THEN 'Sin pedido asociado'
               WHEN d.id_destino IS NULL THEN 'Pedido sin hotel asignado'
               ELSE d.destino END nombre,
          SUM(f.ingresos) venta
        FROM facturacion f
        LEFT JOIN facturacion_pedido_id fp ON fp.id = f.id
        LEFT JOIN ordenes o ON o.id = fp.pedido_id
        LEFT JOIN destinos d ON d.id_destino = o.destino_id
        WHERE ${condicionFecha}
        GROUP BY 1 ORDER BY venta DESC
      `).all(...parametro);

      const especiales = ['Sin pedido asociado', 'Pedido sin hotel asignado'];
      const nombrados = todos.filter((f) => !especiales.includes(f.nombre));
      const filas = nombrados.slice(0, 10).map((f) => ({ nombre: f.nombre, venta: Number(f.venta) }));
      const ventaOtrosNombrados = nombrados.slice(10).reduce((acc, f) => acc + Number(f.venta), 0);
      if (ventaOtrosNombrados > 0) filas.push({ nombre: 'Otros hoteles', venta: ventaOtrosNombrados, sinAsociar: true });
      for (const etiqueta of especiales) {
        const fila = todos.find((f) => f.nombre === etiqueta);
        if (fila) filas.push({ nombre: etiqueta, venta: Number(fila.venta), sinAsociar: true });
      }
      return filas;
    };

    resultado.topHotelesYtd = await topHoteles('f.fecha >= ? AND f.fecha < ?', [inicioAnioSeleccionado, finAcumuladoExclusivo]);
    resultado.topHotelesMes = await topHoteles('f.fecha LIKE ?', [`${anioMes}-%`]);
  }

  // "Ordenes cargadas en el mes" del mes SELECCIONADO (por creado_en, cuando se registro en el
  // CRM), a diferencia de la misma tarjeta en el Panel General que siempre es el mes calendario
  // real en curso. Aqui debe moverse con el filtro Mes de Resultados, no quedarse fijo.
  if (permisos.ordenes.ver) {
    const ventasOrdenesCargadasMes = await db.prepare('SELECT COALESCE(SUM(importe), 0) v FROM ordenes WHERE creado_en LIKE ?').get(`${anioMes}-%`);
    resultado.ventasOrdenesCargadasMes = Number(ventasOrdenesCargadasMes.v);
  }

  res.json(resultado);
}));

// ---------- Agente de seguimiento proactivo (Vercel Cron, 1x al dia) ----------
// Revisa negocios activos sin actividad reciente y cotizaciones vigentes por vencer, y crea
// una Tarea (actividad "Seguimiento") para que el vendedor la trabaje. No hace nada hacia
// afuera (no llama, no manda correos ni mensajes): las llamadas se siguen haciendo desde el
// telefono y se transcriben a mano, esto solo evita que un negocio se quede sin ver.
const DIAS_SIN_ACTIVIDAD_NEGOCIO = 5;
const DIAS_ANTES_DE_VENCER_COTIZACION = 3;

app.get('/api/cron/seguimiento', ar(async (req, res) => {
  if (!process.env.CRON_SECRET || req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'No autorizado' });
  }

  const seguimiento = await db.prepare(`SELECT id_actividad FROM actividades WHERE actividad = 'Seguimiento'`).get();
  if (!seguimiento) {
    return res.json({ creadas: [], aviso: 'No existe la actividad "Seguimiento" en Catálogos → Actividades.' });
  }

  const { hoy } = await db.prepare('SELECT (CURRENT_DATE)::text AS hoy').get();
  const fechaDia = (valor) => (valor || '').slice(0, 10);
  const diasDesde = (fecha) => Math.floor((new Date(hoy) - new Date(fecha)) / 86400000);
  const ETAPAS_CIERRE = ['Cierre Ganado', 'Cierre Perdido'];

  const [negocios, cotizaciones, pendientesConNegocio] = await Promise.all([
    db.prepare(SELECT_NEGOCIOS).all(),
    db.prepare(SELECT_COTIZACIONES).all(),
    db.prepare('SELECT negocio_id, creado_en FROM pendientes WHERE negocio_id IS NOT NULL').all(),
  ]);

  const negociosConSeguimientoAbierto = new Set(
    (await db.prepare(`
      SELECT DISTINCT p.negocio_id FROM pendientes p
      JOIN pendiente_actividades pa ON pa.pendiente_id = p.id_pendiente
      WHERE pa.actividad_id = ? AND p.negocio_id IS NOT NULL
    `).all(seguimiento.id_actividad)).map((f) => f.negocio_id)
  );

  const ultimaCotizacionPorNegocio = new Map();
  for (const c of cotizaciones) {
    const fecha = fechaDia(c.fecha_creacion || c.creado_en);
    if (!ultimaCotizacionPorNegocio.has(c.negocio_id) || fecha > ultimaCotizacionPorNegocio.get(c.negocio_id)) {
      ultimaCotizacionPorNegocio.set(c.negocio_id, fecha);
    }
  }
  const ultimaTareaPorNegocio = new Map();
  for (const p of pendientesConNegocio) {
    const fecha = fechaDia(p.creado_en);
    if (!ultimaTareaPorNegocio.has(p.negocio_id) || fecha > ultimaTareaPorNegocio.get(p.negocio_id)) {
      ultimaTareaPorNegocio.set(p.negocio_id, fecha);
    }
  }

  // Negocios activos (no cerrados) sin ninguna actividad conocida en los ultimos N dias, y que
  // todavia no tengan una tarea de Seguimiento abierta esperando.
  const negociosInactivos = negocios.filter((n) => {
    if (ETAPAS_CIERRE.includes(n.etapa_nombre)) return false;
    if (negociosConSeguimientoAbierto.has(n.id_negocio)) return false;
    const fechas = [fechaDia(n.creado_en), ultimaCotizacionPorNegocio.get(n.id_negocio), ultimaTareaPorNegocio.get(n.id_negocio)].filter(Boolean);
    return diasDesde(fechas.sort().pop()) >= DIAS_SIN_ACTIVIDAD_NEGOCIO;
  });
  const idsNegociosInactivos = new Set(negociosInactivos.map((n) => n.id_negocio));

  // Cotizaciones vigentes (etapa Negociacion) que vencen pronto, cuyo negocio no vaya a recibir
  // ya una tarea por inactividad y que tampoco tenga una de Seguimiento abierta.
  const cotizacionesPorVencer = cotizaciones.filter((c) => {
    if (!c.negocio_id || !c.fecha_vencimiento || !['Negociacion', 'Pendiente'].includes(c.etapa)) return false;
    if (idsNegociosInactivos.has(c.negocio_id) || negociosConSeguimientoAbierto.has(c.negocio_id)) return false;
    const dias = diasDesde(c.fecha_vencimiento) * -1;
    return dias >= 0 && dias <= DIAS_ANTES_DE_VENCER_COTIZACION;
  });

  const creadas = [];
  async function crearSeguimiento(nombreNegocio, negocioId, contactoId, motivo) {
    const id = await generarIdPendiente();
    await db.prepare(`
      INSERT INTO pendientes (id_pendiente, nombre, fecha_compromiso, negocio_id, contacto_id) VALUES (?, ?, ?, ?, ?)
    `).run(id, `Seguimiento: ${nombreNegocio}`, hoy, negocioId, contactoId || null);
    await reemplazarActividadesPendiente(id, [seguimiento.id_actividad]);
    creadas.push({ id_pendiente: id, negocio: nombreNegocio, motivo });
  }

  for (const n of negociosInactivos) {
    await crearSeguimiento(n.negocio, n.id_negocio, n.contacto_id, `sin actividad hace ${DIAS_SIN_ACTIVIDAD_NEGOCIO}+ días`);
  }
  for (const c of cotizacionesPorVencer) {
    await crearSeguimiento(c.negocio_nombre || c.nombre, c.negocio_id, c.contacto_id, 'cotización por vencer');
  }

  res.json({ creadas, revisados: { negocios: negocios.length, cotizaciones: cotizaciones.length } });
}));

// ---------- Vigilante del agente NetSuite (disparado por GitHub Actions) ----------
// El agente corre en la Mac de Ramon y registra su URL vigente cada 5 min (ver
// tunel_agente_netsuite.js). Varias veces (2026-11-25, 26, 27 y 30) la Mac se quedo sin energia
// (sueno repetido o apagado total por bateria agotada) y nadie se enteraba hasta toparse con "El
// servicio del agente NetSuite no esta respondiendo" al usar el boton "Actualizar". Este endpoint
// corre en Vercel (no depende de que la Mac este prendida) y, si el ultimo registro es demasiado
// viejo, crea una Tarea (Pendiente, sincronizada a Google Tasks si esta conectado) para enterarse
// sin tener que abrir el CRM. No crea una segunda mientras la primera siga sin resolver.
// Se dispara desde .github/workflows/vigilar-agente-netsuite.yml (cada 20 min) y no desde Vercel
// Cron porque el plan Hobby de Vercel solo permite crons 1x/dia.
// Vercel Hobby solo permite crons 1x/dia (ver vercel.json), insuficiente para esto - lo dispara
// un workflow de GitHub Actions cada 20 min en su lugar (.github/workflows/vigilar-agente-
// netsuite.yml). Usa AGENTE_NETSUITE_SECRET (no CRON_SECRET) porque ya existe y ya se conoce su
// valor en ambos lados (Vercel y este repo) sin tener que rotar el secreto de los crons reales.
const MINUTOS_AGENTE_CAIDO = 20;

app.get('/api/cron/vigilar-agente-netsuite', ar(async (req, res) => {
  if (!process.env.AGENTE_NETSUITE_SECRET || req.headers.authorization !== `Bearer ${process.env.AGENTE_NETSUITE_SECRET}`) {
    return res.status(401).json({ error: 'No autorizado' });
  }

  const conexion = await db.prepare(`
    SELECT actualizado_en, EXTRACT(EPOCH FROM (now() - actualizado_en)) / 60 AS minutos
    FROM agente_netsuite_conexion WHERE id = 1
  `).get();
  if (!conexion || !conexion.actualizado_en) {
    return res.json({ caido: false, aviso: 'El agente nunca se ha registrado.' });
  }

  const minutosDesdeUltimoRegistro = Math.round(Number(conexion.minutos));
  if (minutosDesdeUltimoRegistro < MINUTOS_AGENTE_CAIDO) {
    return res.json({ caido: false, minutosDesdeUltimoRegistro });
  }

  const nombreTarea = 'Agente NetSuite caído - revisar la Mac';
  const yaExiste = await db.prepare('SELECT id_pendiente FROM pendientes WHERE nombre = ?').get(nombreTarea);
  if (yaExiste) {
    return res.json({ caido: true, minutosDesdeUltimoRegistro, aviso: 'Ya hay una tarea sin resolver.' });
  }

  const id = await generarIdPendiente();
  const { hoy } = await db.prepare("SELECT (CURRENT_DATE)::text AS hoy").get();
  await db.prepare('INSERT INTO pendientes (id_pendiente, nombre, fecha_compromiso) VALUES (?, ?, ?)').run(id, nombreTarea, hoy);
  await sincronizarCreacionPendienteGoogle({ id_pendiente: id, nombre: nombreTarea, fecha_compromiso: hoy });

  res.json({ caido: true, minutosDesdeUltimoRegistro, tareaCreada: id });
}));

// Middleware final de manejo de errores (rutas envueltas con ar()).
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Error interno del servidor' });
});

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`CRM-ON escuchando en http://localhost:${PORT}`);
  });
}

module.exports = app;
