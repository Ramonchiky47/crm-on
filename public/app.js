const form = document.getElementById('form-orden');
const inputIdOriginal = document.getElementById('orden-id-original');
const campos = {
  id: document.getElementById('id'),
  fecha: document.getElementById('fecha'),
  nombre: document.getElementById('nombre'),
  numero_oc: document.getElementById('numero_oc'),
  fecha_autorizacion: document.getElementById('fecha_autorizacion'),
  moneda: document.getElementById('moneda'),
  importe_moneda_extranjera: document.getElementById('importe_moneda_extranjera'),
  importe: document.getElementById('importe'),
  estado_entrega_id: document.getElementById('estado_entrega_id'),
  destino_id: document.getElementById('destino_id'),
  contacto_id: document.getElementById('contacto_id'),
  nota: document.getElementById('nota'),
  observaciones: document.getElementById('observaciones'),
};
const btnGuardar = document.getElementById('btn-guardar');
const btnCancelar = document.getElementById('btn-cancelar');
const btnMostrarForm = document.getElementById('btn-mostrar-form');
const btnActualizarOrdenesNetsuite = document.getElementById('btn-actualizar-ordenes-netsuite');
const inputActualizarOrdenesNetsuite = document.getElementById('input-actualizar-ordenes-netsuite');
const modalOrdenOverlay = document.getElementById('modal-orden-overlay');
const modalOrdenCerrar = document.getElementById('modal-orden-cerrar');
const tituloFormOrden = document.getElementById('titulo-form-orden');
const tabla = document.getElementById('tabla-ordenes');
const estadoVacio = document.getElementById('estado-vacio');
const buscar = document.getElementById('buscar');
const filtroEstatusBtn = document.getElementById('filtro-estatus-btn');
const filtroEstatusPanel = document.getElementById('filtro-estatus-panel');
const chipsEstatus = document.getElementById('chips-estatus-ordenes');
let estatusSeleccionados = new Set();
let todosLosEstatusIds = new Set();
let catalogoEstatusChips = [];
// true despues del primer armado del catalogo (con al menos un valor real): a partir de ahi ya
// no se reinicia la seleccion a "todos" en cada recarga, para no perder lo que el usuario ya
// eligio con cada guardado/edicion (que tambien recargan la lista via cargarOrdenes()).
let estatusFiltroInicializado = false;
// Mientras esto este activo, la tabla muestra SOLO lo oculto por defecto (ver
// ordenEsOcultaPorDefecto) y el filtro normal de estatus/chips queda en pausa.
let mostrarOcultas = false;
// Sentinela para agrupar ordenes sin Estatus del sistema (estatus_sistema vacio: ordenes
// capturadas a mano que todavia no se han sincronizado con NetSuite) como una opcion mas del
// filtro/chips, en vez de que desaparezcan silenciosamente de la lista.
const ID_ESTATUS_VACIO = '__vacio__';
function idEstatusDe(o) {
  return o.estatus_sistema || ID_ESTATUS_VACIO;
}
// Cerrada/Cancelada en NetSuite y sin ninguna factura asociada: son ordenes muertas (nunca se
// van a facturar) que solo ensucian el reporte del dia a dia. Se ocultan del reporte por
// default; el chip "Cerradas/Canceladas sin factura" las trae de vuelta bajo demanda.
function ordenEsOcultaPorDefecto(o) {
  return (o.estatus_sistema === 'Cerrada' || o.estatus_sistema === 'Cancelada') && !o.tiene_facturas;
}
const filtroAnio = document.getElementById('filtro-anio');
const filtroMesOrdenes = document.getElementById('filtro-mes-ordenes');
const filtroSinFactura = document.getElementById('filtro-sin-factura');
const chipPendientesFacturar = document.getElementById('chip-pendientes-facturar');
const chipOcultas = document.getElementById('chip-cerradas-canceladas-sin-factura');
const checkTodosOrdenes = document.getElementById('check-todos-ordenes');
const btnEnviarTareasOrdenes = document.getElementById('btn-enviar-tareas-ordenes');
const ordenesSeleccionadas = new Set();

function actualizarBotonEnviarTareasOrdenes() {
  btnEnviarTareasOrdenes.textContent = `Enviar a tareas (${ordenesSeleccionadas.size})`;
  btnEnviarTareasOrdenes.disabled = ordenesSeleccionadas.size === 0;
}

function escaparHtml(texto) {
  const div = document.createElement('div');
  div.textContent = texto;
  return div.innerHTML;
}

function formatoImporte(valor) {
  if (valor === null || valor === undefined) return '';
  return Number(valor).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ---------- Modal de detalle (misma ficha que en Buscar) ----------

const modalOverlay = document.getElementById('modal-overlay');
const modalCaja = document.getElementById('modal-caja');
const modalContenido = document.getElementById('modal-contenido');
const modalCerrar = document.getElementById('modal-cerrar');

// Filas clicables dentro del detalle (ej. "Facturas asociadas"): un solo listener delegado en
// vez de uno por fila, ya que el contenido se reescribe por completo en cada abrirDetalle().
modalContenido.addEventListener('click', (e) => {
  const fila = e.target.closest('[data-href]');
  if (fila) window.location.href = fila.dataset.href;
});

function campoFicha(etiqueta, valor) {
  return `<div><span>${escaparHtml(etiqueta)}</span><p>${valor !== null && valor !== undefined && valor !== '' ? escaparHtml(String(valor)) : '-'}</p></div>`;
}

// Campo dentro de una tarjeta del detalle de orden (mismo patron que cotizaciones.js: campoCot).
function campoOrden(etiqueta, valor, { vacioTexto = 'Sin capturar' } = {}) {
  const tieneValor = valor !== null && valor !== undefined && valor !== '';
  return `<div class="campo-cot">
    <span class="etiqueta-cot">${escaparHtml(etiqueta)}</span>
    <p class="valor-cot${tieneValor ? '' : ' valor-vacio-cot'}">${tieneValor ? escaparHtml(String(valor)) : vacioTexto}</p>
  </div>`;
}

// Chip de Estatus del sistema: verde para Facturada, rojo para Cancelada (mismo criterio que ya
// usan las filas de la tabla), gris neutro para cualquier otro valor que traiga NetSuite.
function pillEstatusOrden(nombre) {
  if (!nombre) return '';
  let clase = 'pill-neutro';
  if (nombre === 'Facturada') clase = 'estatus-vigente';
  else if (nombre === 'Cancelada') clase = 'estatus-vencido';
  return `<span class="pill-estatus ${clase}">${escaparHtml(nombre)}</span>`;
}

// Estatus de cobranza capturado a mano por factura: verde Pagada, rojo Vencida, gris neutro
// Pendiente de pago (o sin capturar todavía).
function pillEstatusFactura(estatus) {
  if (!estatus) return '';
  let clase = 'pill-neutro';
  if (estatus === 'Pagada') clase = 'estatus-vigente';
  else if (estatus === 'Vencida') clase = 'estatus-vencido';
  return `<span class="pill-estatus ${clase}">${escaparHtml(estatus)}</span>`;
}

// "Comprometido" se consulta bajo demanda (no viene en ningún reporte masivo de NetSuite, ver
// btn-consultar-comprometido), así que puede no haberse consultado nunca para esta orden. El
// check compara la suma de Comprometido contra la cantidad total de Artículos; falta sumarle la
// cantidad cubierta por PO (sin fuente confirmada todavía) para que sea la comparación completa.
function htmlComprometido(comprometido, articulos) {
  if (!comprometido.length) {
    return '<p class="pista">Sin consultar todavía.</p>';
  }
  const totalComprometido = comprometido.reduce((s, c) => s + (Number(c.comprometido) || 0), 0);
  const totalArticulos = articulos.reduce((s, a) => s + (Number(a.cantidad_vendida) || 0), 0);
  const coincide = totalComprometido >= totalArticulos;
  return `
    <ul class="lista-comprometido">
      ${comprometido.map((c) => `<li>${escaparHtml(c.articulo)}: <strong>${c.comprometido}</strong></li>`).join('')}
    </ul>
    <p class="chequeo-comprometido ${coincide ? 'chequeo-ok' : 'chequeo-alerta'}">
      ${coincide ? '✓' : '⚠️'} Comprometido (${totalComprometido}) ${coincide ? 'cubre' : 'no cubre'} la cantidad total de la orden (${totalArticulos})
      <br><span class="pista">Pendiente sumar la cantidad cubierta por PO a proveedor — no hay fuente confirmada todavía.</span>
    </p>
  `;
}

async function abrirDetalle(id) {
  const [orden, articulos, facturas, comprometido] = await Promise.all([
    fetch(`/api/ordenes/${encodeURIComponent(id)}`).then((r) => r.json()),
    fetch(`/api/ordenes/${encodeURIComponent(id)}/articulos-vigentes`).then((r) => r.json()),
    fetch(`/api/ordenes/${encodeURIComponent(id)}/facturas`).then((r) => r.json()),
    fetch(`/api/ordenes/${encodeURIComponent(id)}/comprometido`).then((r) => r.json()),
  ]);

  modalContenido.innerHTML = `
    <div class="detalle-orden">
    <p class="eyebrow-cot">Orden de venta</p>
    <h2>${escaparHtml(orden.id)}</h2>
    ${pillEstatusOrden(orden.estatus_sistema)}

    <div class="barra-acciones-cot">
      <div class="grupo-acciones-cot">
        ${permisosOrdenes.editar ? `<button type="button" class="btn-marca btn-editar-orden-modal" data-id="${escaparHtml(orden.id)}">Editar</button>` : ''}
      </div>
    </div>

    <div class="detalle-cotizacion-grid">
      <div class="detalle-cotizacion-info">
        <div class="tarjeta">
          <h3>Resumen</h3>
          ${campoOrden('Fecha', orden.fecha)}
          ${campoOrden('Número de OC / cheque', orden.numero_oc)}
          ${campoOrden('Fecha de autorización', orden.fecha_autorizacion)}
          ${campoOrden('Número de seguimiento', orden.numero_seguimiento)}
          ${campoOrden('Estatus del sistema', orden.estatus_sistema)}
          ${campoOrden('Representante de ventas', orden.representante_ventas)}
          ${campoOrden('Imprimir', orden.imprimir)}
        </div>
        <div class="tarjeta">
          <h3>Cliente y destino</h3>
          ${campoOrden('Nombre', orden.nombre)}
          ${campoOrden('Hotel / Local', orden.destino_nombre, { vacioTexto: 'Sin asignar' })}
          ${campoOrden('Contacto', orden.contacto_nombre, { vacioTexto: 'Sin asignar' })}
          ${campoOrden('Estado de la República', orden.estado_entrega_nombre, { vacioTexto: 'Sin asignar' })}
        </div>
        <div class="tarjeta">
          <h3>Importes</h3>
          ${campoOrden('Moneda', orden.moneda)}
          ${campoOrden('Importe (moneda extranjera)', orden.importe_moneda_extranjera !== null ? formatoImporte(orden.importe_moneda_extranjera) : null)}
          ${campoOrden('Importe', orden.importe !== null ? formatoImporte(orden.importe) : null)}
        </div>
        ${orden.cotizacion_id ? `
        <div class="tarjeta">
          <h3>Cotización</h3>
          <div class="campo-cot">
            <span class="etiqueta-cot">Generada a partir de</span>
            <p class="valor-cot"><a href="cotizaciones.html?cotizacion=${encodeURIComponent(orden.cotizacion_id)}">${escaparHtml(orden.cotizacion_id)}</a>${orden.cotizacion_nombre ? ` — ${escaparHtml(orden.cotizacion_nombre)}` : ''}</p>
          </div>
        </div>
        ` : (permisosOrdenes.editar && orden.destino_id ? `
        <div class="tarjeta">
          <h3>Cotización</h3>
          <p class="pista">Esta orden no está asociada a ninguna cotización.</p>
          <button type="button" id="btn-mostrar-asociar-cotizacion" class="btn-mini">Asociar a cotización</button>
          <div id="panel-asociar-cotizacion-orden" class="panel-form" hidden>
            <p class="pista">Cotizaciones vigentes de ${escaparHtml(orden.destino_nombre || 'este Hotel/Local')}. Selecciona una para asociarla y marcarla como ganada:</p>
            <div id="lista-cotizaciones-candidatas"></div>
            <div class="acciones-form">
              <button type="button" id="btn-confirmar-asociar-cotizacion" class="btn-mini">Asociar y marcar como ganada</button>
              <button type="button" id="btn-cancelar-asociar-cotizacion" class="btn-mini">Cancelar</button>
            </div>
          </div>
        </div>
        ` : '')}
        ${orden.nota ? `
        <div class="tarjeta">
          <h3>Nota</h3>
          <p class="observaciones-cotizacion">${escaparHtml(orden.nota)}</p>
        </div>
        ` : ''}
        ${orden.observaciones ? `
        <div class="tarjeta">
          <h3>Observaciones</h3>
          <p class="observaciones-cotizacion">${escaparHtml(orden.observaciones)}</p>
        </div>
        ` : ''}
      </div>
      <div class="detalle-cotizacion-productos">
        <div class="tarjeta-productos-cot">
          <div class="tarjeta-articulos-encabezado">
            <h3>Artículos</h3>
            <span>${articulos.length} artículo${articulos.length === 1 ? '' : 's'}</span>
          </div>
          ${articulos.length ? `
            <div class="tabla-scroll">
              <table>
                <thead><tr>
                  <th>Artículo</th><th>Tipo</th><th>Fecha</th><th>Serie</th>
                  <th class="num">Cantidad</th><th class="num">Importe</th>
                </tr></thead>
                <tbody>
                  ${articulos.map((a) => `
                    <tr>
                      <td>${escaparHtml(a.articulo || '')}</td>
                      <td>${escaparHtml(a.tipo || '')}</td>
                      <td>${escaparHtml(a.fecha || '')}</td>
                      <td>${escaparHtml(a.numero_serie || '')}</td>
                      <td class="num">${a.cantidad_vendida ?? ''}</td>
                      <td class="num">${formatoImporte(a.importe)}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          ` : '<p class="vacio-articulos-orden">Esta orden no tiene artículos capturados en Detalle de compra.</p>'}
          <div class="bloque-comprometido">
            <div class="tarjeta-articulos-encabezado">
              <h4>Comprometido</h4>
              ${permisosOrdenes.editar ? `<button type="button" id="btn-consultar-comprometido" class="btn-mini" title="Consulta NetSuite en vivo vía el agente NetSuite">Consultar comprometido</button>` : ''}
            </div>
            ${htmlComprometido(comprometido, articulos)}
          </div>
        </div>
        <div class="tarjeta-productos-cot" style="margin-top: 1.1rem;">
          <div class="tarjeta-articulos-encabezado">
            <h3>Facturas</h3>
            <span>${facturas.length} factura${facturas.length === 1 ? '' : 's'}</span>
          </div>
          ${facturas.length ? `
            <div class="tabla-scroll">
              <table>
                <thead><tr>
                  <th>ID</th><th>Artículo</th><th>Tipo</th><th>Fecha</th><th>Estatus</th>
                  <th class="num">Cantidad</th><th class="num">Ingresos</th>
                </tr></thead>
                <tbody>
                  ${facturas.map((f) => `
                    <tr class="fila-clicable" data-href="facturacion.html?id=${encodeURIComponent(f.id)}">
                      <td>${escaparHtml(f.id)}</td>
                      <td>${escaparHtml(f.articulo || '')}</td>
                      <td>${escaparHtml(f.tipo || '')}</td>
                      <td>${escaparHtml(f.fecha || '')}</td>
                      <td>${pillEstatusFactura(f.estatus_factura)}</td>
                      <td class="num">${f.cantidad_vendida ?? ''}</td>
                      <td class="num">${formatoImporte(f.ingresos)}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          ` : '<p class="vacio-articulos-orden">Esta orden no tiene facturas asociadas todavía.</p>'}
        </div>
      </div>
    </div>
    </div>
  `;

  modalCaja.classList.add('modal-caja-ancha');
  modalOverlay.hidden = false;

  const btnConsultarComprometido = document.getElementById('btn-consultar-comprometido');
  if (btnConsultarComprometido) {
    btnConsultarComprometido.addEventListener('click', async () => {
      btnConsultarComprometido.disabled = true;
      btnConsultarComprometido.textContent = 'Consultando…';
      try {
        const res = await fetchAgenteNetsuite(`/comprometido?orden=${encodeURIComponent(orden.id)}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
        await fetch(`/api/ordenes/${encodeURIComponent(orden.id)}/comprometido`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ items: data.items }),
        });
        abrirDetalle(orden.id);
      } catch (e) {
        alert('No se pudo consultar Comprometido: ' + e.message
          + '\n\n¿Está corriendo el servicio del agente NetSuite en la Mac?');
        btnConsultarComprometido.disabled = false;
        btnConsultarComprometido.textContent = 'Consultar comprometido';
      }
    });
  }

  const btnMostrarAsociarCotizacion = document.getElementById('btn-mostrar-asociar-cotizacion');
  if (btnMostrarAsociarCotizacion) {
    btnMostrarAsociarCotizacion.addEventListener('click', async () => {
      document.getElementById('panel-asociar-cotizacion-orden').hidden = false;
      await cargarListaCotizacionesCandidatas(orden.id);
    });
    document.getElementById('btn-cancelar-asociar-cotizacion').addEventListener('click', () => {
      document.getElementById('panel-asociar-cotizacion-orden').hidden = true;
    });
    document.getElementById('btn-confirmar-asociar-cotizacion').addEventListener('click', async () => {
      const seleccionada = document.querySelector('#lista-cotizaciones-candidatas input[type="radio"]:checked');
      if (!seleccionada) return;
      const ok = await guardarAsociarCotizacion(orden.id, seleccionada.value);
      if (ok) abrirDetalle(orden.id);
    });
  }
}

// Cotizaciones vigentes del mismo Hotel/Local que la orden, candidatas para asociar en el sentido
// inverso a "Marcar como ganada" en Cotizaciones (aqui se parte de una orden real y se cierra la
// cotizacion correspondiente).
async function cargarListaCotizacionesCandidatas(ordenId) {
  const lista = document.getElementById('lista-cotizaciones-candidatas');
  lista.innerHTML = '<p class="pista">Cargando…</p>';
  const res = await fetch(`/api/ordenes/${encodeURIComponent(ordenId)}/cotizaciones-candidatas`);
  const cotizaciones = res.ok ? await res.json() : [];
  lista.innerHTML = cotizaciones.length
    ? cotizaciones.map((c) => `
        <label class="opcion-orden-candidata">
          <input type="radio" name="cotizacion-candidata" value="${escaparHtml(c.id_cotizacion)}" />
          ${escaparHtml(c.fecha_creacion)} · ${escaparHtml(c.id_cotizacion)} — ${escaparHtml(c.nombre)} (${escaparHtml(c.moneda || '')} ${formatoImporte(c.gran_total)})
        </label>
      `).join('')
    : '<p class="pista">No hay cotizaciones vigentes de este Hotel/Local.</p>';
}

async function guardarAsociarCotizacion(ordenId, cotizacionId) {
  const res = await fetch(`/api/ordenes/${encodeURIComponent(ordenId)}/asociar-cotizacion`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cotizacion_id: cotizacionId }),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({}));
    alert('Error: ' + (error.errores ? error.errores.join(', ') : (error.error || `Error ${res.status}`)));
    return false;
  }
  return true;
}

function cerrarModal() {
  modalOverlay.hidden = true;
  modalContenido.innerHTML = '';
  modalCaja.classList.remove('modal-caja-ancha');
}

modalCerrar.addEventListener('click', cerrarModal);
modalOverlay.addEventListener('click', (e) => {
  if (e.target === modalOverlay) cerrarModal();
});

modalContenido.addEventListener('click', async (e) => {
  if (!e.target.classList.contains('btn-editar-orden-modal')) return;
  const id = e.target.dataset.id;
  const res = await fetch(`/api/ordenes/${encodeURIComponent(id)}`);
  const o = await res.json();
  cerrarModal();
  cargarOrdenEnFormulario(o);
});

// ---------- Alta rapida de Destino/Contacto (cuando no existen en el desplegable) ----------

const modalRapidoOverlay = document.getElementById('modal-rapido-overlay');
const modalRapidoCerrar = document.getElementById('modal-rapido-cerrar');
const modalRapidoTitulo = document.getElementById('modal-rapido-titulo');
const modalRapidoEtiqueta = document.getElementById('modal-rapido-etiqueta');
const modalRapidoNombre = document.getElementById('modal-rapido-nombre');
const formRapido = document.getElementById('form-rapido');
const btnNuevoDestino = document.getElementById('btn-nuevo-destino');
const btnNuevoContacto = document.getElementById('btn-nuevo-contacto');

let tipoModalRapido = null;

function abrirModalRapido(tipo) {
  tipoModalRapido = tipo;
  modalRapidoTitulo.textContent = tipo === 'destino' ? 'Nuevo hotel/local' : 'Nuevo contacto';
  modalRapidoEtiqueta.textContent = tipo === 'destino' ? 'Nombre del hotel/local' : 'Nombre del contacto';
  modalRapidoNombre.value = '';
  modalRapidoOverlay.hidden = false;
  modalRapidoNombre.focus();
}

function cerrarModalRapido() {
  modalRapidoOverlay.hidden = true;
  tipoModalRapido = null;
}

btnNuevoDestino.addEventListener('click', () => abrirModalRapido('destino'));
btnNuevoContacto.addEventListener('click', () => abrirModalRapido('contacto'));
modalRapidoCerrar.addEventListener('click', cerrarModalRapido);
modalRapidoOverlay.addEventListener('click', (e) => {
  if (e.target === modalRapidoOverlay) cerrarModalRapido();
});

formRapido.addEventListener('submit', async (e) => {
  e.preventDefault();
  const nombre = modalRapidoNombre.value.trim();
  if (!nombre) return;

  const endpoint = tipoModalRapido === 'destino' ? '/api/destinos' : '/api/contactos';
  const payload = tipoModalRapido === 'destino' ? { destino: nombre } : { nombre };

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const error = await res.json().catch(() => ({}));
    alert('Error: ' + (error.errores ? error.errores.join(', ') : (error.error || `Error ${res.status}`)));
    return;
  }

  const creado = await res.json();
  const select = tipoModalRapido === 'destino' ? campos.destino_id : campos.contacto_id;
  const opt = document.createElement('option');
  opt.value = tipoModalRapido === 'destino' ? creado.id_destino : creado.id_contacto;
  opt.textContent = tipoModalRapido === 'destino' ? creado.destino : creado.nombre;
  select.appendChild(opt);
  select.value = opt.value;

  cerrarModalRapido();
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!modalOverlay.hidden) cerrarModal();
  if (!modalRapidoOverlay.hidden) cerrarModalRapido();
});

let ultimaListaOrdenes = [];
const orden = { campo: 'fecha', direccion: 'desc' };

function comparar(va, vb) {
  if (va === null || va === undefined) va = '';
  if (vb === null || vb === undefined) vb = '';
  if (typeof va === 'number' && typeof vb === 'number') return va - vb;
  return String(va).localeCompare(String(vb), 'es', { numeric: true });
}

function ordenarYRenderizar() {
  const baseMes = filtroMesOrdenes.value
    ? ultimaListaOrdenes.filter((o) => (o.fecha || '').slice(5, 7) === filtroMesOrdenes.value)
    : ultimaListaOrdenes;

  const ocultas = baseMes.filter(ordenEsOcultaPorDefecto);
  const visibles = baseMes.filter((o) => !ordenEsOcultaPorDefecto(o));
  actualizarChipOcultas(ocultas.length);

  // "Mostrar ocultas" es una vista aparte, no otro valor mas del filtro de estatus: mientras esta
  // activa se ve nada mas lo oculto (Cerrada/Cancelada sin factura) y el panel/chips de estatus se
  // pausan, para no mezclar ni pisar la seleccion que el usuario tenga en la vista normal.
  if (mostrarOcultas) {
    chipsEstatus.innerHTML = '';
    const lista = [...ocultas].sort((a, b) => {
      const cmp = comparar(a[orden.campo], b[orden.campo]);
      return orden.direccion === 'asc' ? cmp : -cmp;
    });
    renderizar(lista);
    actualizarIndicadoresOrden();
    actualizarChipPendientesFacturar();
    actualizarTotalesOrdenes(lista);
    return;
  }

  let filtrada = visibles;
  if (filtroSinFactura.checked) filtrada = filtrada.filter((o) => !o.tiene_facturas);

  // El catalogo de estatus (chips + multi-select) se reconstruye siempre sobre lo VISIBLE (nunca
  // sobre lo oculto): asi el chip "Cerradas/Canceladas sin factura" no se mezcla con el resto.
  reconstruirOpcionesEstatus(visibles);

  // Los chips se calculan sobre lo que ya paso Mes/Sin factura pero ANTES del propio filtro de
  // estatus, para que muestren el conteo real de cada estatus (incluyendo los que dan 0) sin
  // importar cuales esten activos en ese momento.
  renderizarChipsEstatus(filtrada);

  const filtradaPorEstatus = (estatusSeleccionados.size && estatusSeleccionados.size !== todosLosEstatusIds.size)
    ? filtrada.filter((o) => estatusSeleccionados.has(idEstatusDe(o)))
    : filtrada;

  const lista = [...filtradaPorEstatus].sort((a, b) => {
    const cmp = comparar(a[orden.campo], b[orden.campo]);
    return orden.direccion === 'asc' ? cmp : -cmp;
  });
  renderizar(lista);
  actualizarIndicadoresOrden();
  actualizarChipPendientesFacturar();
  actualizarTotalesOrdenes(lista);
}

// Suma el Importe de lo que quedo visible en la tabla (mismos filtros: buscar/año ya aplicados en
// el servidor sobre ultimaListaOrdenes, mes/sin-factura/estatus aplicados arriba), agrupado por
// moneda porque MXN y USD no se pueden sumar juntos. Se pinta en el pie de la tabla, alineado con
// la columna Importe, en vez de como una linea suelta arriba.
const totalOrdenesConteo = document.getElementById('total-ordenes-conteo');
const totalOrdenesImporte = document.getElementById('total-ordenes-importe');
function actualizarTotalesOrdenes(lista) {
  const totalesPorMoneda = {};
  lista.forEach((o) => {
    const moneda = o.moneda || '—';
    totalesPorMoneda[moneda] = (totalesPorMoneda[moneda] || 0) + (Number(o.importe) || 0);
  });
  const monedas = Object.keys(totalesPorMoneda).sort();
  if (!monedas.length) {
    totalOrdenesConteo.textContent = '';
    totalOrdenesImporte.innerHTML = '';
    return;
  }
  totalOrdenesConteo.textContent = `${lista.length} orden(es)`;
  totalOrdenesImporte.innerHTML = monedas
    .map((m) => `${formatoImporte(totalesPorMoneda[m])} ${escaparHtml(m)}`)
    .join('<br>');
}

// "Pendientes de facturar" = sin factura asociada, viendo todos los estatus (ya no hace falta
// excluir Cancelada a mano: Cancelada/Cerrada sin factura ya estan ocultas por defecto, ver
// ordenEsOcultaPorDefecto); es un atajo de un clic sobre los controles que ya existen.
function pendientesFacturarActivo() {
  return !mostrarOcultas && filtroSinFactura.checked && estatusSeleccionados.size === todosLosEstatusIds.size;
}

function actualizarChipPendientesFacturar() {
  chipPendientesFacturar.classList.toggle('chip-estatus-activo', pendientesFacturarActivo());
}

chipPendientesFacturar.addEventListener('click', () => {
  if (pendientesFacturarActivo()) {
    filtroSinFactura.checked = false;
  } else {
    mostrarOcultas = false;
    chipOcultas.classList.remove('chip-estatus-activo');
    filtroSinFactura.checked = true;
    estatusSeleccionados = new Set(todosLosEstatusIds);
    filtroEstatusPanel.querySelectorAll('input[type="checkbox"][value]').forEach((cb) => {
      cb.checked = estatusSeleccionados.has(cb.value);
    });
    const todosCheckbox = document.getElementById('filtro-estatus-todos');
    if (todosCheckbox) todosCheckbox.checked = true;
    actualizarBotonFiltroEstatus();
  }
  ordenarYRenderizar();
});

function actualizarChipOcultas(n) {
  const el = document.getElementById('chip-cerradas-canceladas-conteo');
  if (el) el.textContent = `(${n})`;
}

chipOcultas.addEventListener('click', () => {
  mostrarOcultas = !mostrarOcultas;
  chipOcultas.classList.toggle('chip-estatus-activo', mostrarOcultas);
  ordenarYRenderizar();
});

// Franja de chips por Estatus del sistema arriba de la tabla: uno por cada valor real que traiga
// NetSuite entre lo visible (ver ordenEsOcultaPorDefecto/reconstruirOpcionesEstatus), con su
// conteo -incluyendo "(0)" si no tiene ordenes en el filtro actual- y resaltado si esta activo.
// Comparte estado (estatusSeleccionados) con el multi-select de estatus; clic en un chip
// prende/apaga ese estatus igual que su checkbox correspondiente.
function renderizarChipsEstatus(baseLista) {
  chipsEstatus.innerHTML = catalogoEstatusChips.map((e) => {
    const id = String(e.id_estatus);
    const conteo = baseLista.filter((o) => idEstatusDe(o) === id).length;
    const activo = !estatusSeleccionados.size || estatusSeleccionados.has(id);
    return `
      <button type="button" class="chip-estatus${activo ? ' chip-estatus-activo' : ''}" data-id="${escaparHtml(id)}">
        ${escaparHtml(e.estatus)} <span class="chip-estatus-conteo">(${conteo})</span>
      </button>
    `;
  }).join('');
}

chipsEstatus.addEventListener('click', (e) => {
  const chip = e.target.closest('.chip-estatus');
  if (!chip) return;
  const id = chip.dataset.id;

  // "Ningun estatus seleccionado" equivale a "todos" (ver actualizarBotonFiltroEstatus); al
  // apagar el primer chip desde ese estado hay que arrancar de "todos" en vez de sumar sobre un
  // Set vacio, o se veria como si solo ese estatus quedara activo.
  if (!estatusSeleccionados.size) todosLosEstatusIds.forEach((v) => estatusSeleccionados.add(v));

  if (estatusSeleccionados.has(id)) estatusSeleccionados.delete(id);
  else estatusSeleccionados.add(id);

  const checkbox = filtroEstatusPanel.querySelector(`input[value="${id}"]`);
  if (checkbox) checkbox.checked = estatusSeleccionados.has(id);
  const todosCheckbox = document.getElementById('filtro-estatus-todos');
  if (todosCheckbox) todosCheckbox.checked = estatusSeleccionados.size === todosLosEstatusIds.size;

  actualizarBotonFiltroEstatus();
  ordenarYRenderizar();
});

function actualizarIndicadoresOrden() {
  document.querySelectorAll('th[data-campo]').forEach((th) => {
    if (!th.dataset.etiqueta) th.dataset.etiqueta = th.textContent.trim();
    const base = th.dataset.etiqueta;
    th.textContent = th.dataset.campo === orden.campo
      ? `${base} ${orden.direccion === 'asc' ? '▲' : '▼'}`
      : base;
  });
}

document.querySelectorAll('th[data-campo]').forEach((th) => {
  th.classList.add('th-ordenable');
  th.addEventListener('click', () => {
    if (orden.campo === th.dataset.campo) {
      orden.direccion = orden.direccion === 'asc' ? 'desc' : 'asc';
    } else {
      orden.campo = th.dataset.campo;
      orden.direccion = 'asc';
    }
    ordenarYRenderizar();
  });
});

function poblarSelect(select, lista, campoValor, campoTexto) {
  for (const item of lista) {
    const opt = document.createElement('option');
    opt.value = item[campoValor];
    opt.textContent = item[campoTexto];
    select.appendChild(opt);
  }
}

// ---------- Filtro cruzado Contacto <-> Hotel/Local ----------
// Al elegir un Contacto, el select de Hotel/Local se reduce a los que tiene asociados (tabla
// contacto_destinos, la misma que alimenta "Contactos asociados" en Catalogos), y viceversa. Si
// el contacto/destino elegido no tiene NINGUNA asociacion capturada todavia, el otro select
// queda vacio a proposito (no se cae al catalogo completo): eso fuerza a asociarlo antes de
// seguir, en vez de dejar capturar cualquier combinacion sin relacion. Para resolverlo sin salir
// de la pantalla, aparece una pista con un boton que abre un mini-modal para asociar uno
// existente (ver abrirModalAsociar). El valor ya seleccionado en el otro campo se limpia si deja
// de ser valido tras filtrar, para que el bloqueo/filtro siempre sea visible.
let listaDestinos = [];
let listaContactos = [];
let destinosPorContacto = new Map();
let contactosPorDestino = new Map();

// La lista de Contactos ya trae, por cada uno, sus Hoteles/Locales asociados (campo
// `destinos`, mismo dato que alimenta "Contactos asociados" en Catalogos) — de ahi se derivan
// los dos mapas, sin pedir nada extra al servidor.
function indexarContactoDestinos(contactos) {
  destinosPorContacto = new Map();
  contactosPorDestino = new Map();
  for (const c of contactos) {
    const cid = String(c.id_contacto);
    const destinos = c.destinos || [];
    destinosPorContacto.set(cid, new Set(destinos.map((d) => String(d.id_destino))));
    for (const d of destinos) {
      const did = String(d.id_destino);
      if (!contactosPorDestino.has(did)) contactosPorDestino.set(did, new Set());
      contactosPorDestino.get(did).add(cid);
    }
  }
}

// `idsPermitidos === null` significa "el otro campo no tiene nada elegido": no se filtra, se ve
// el catalogo completo. Cualquier otro caso (incluido un Set vacio) SI filtra, aunque el
// resultado sea una lista vacia: es la senal de que hace falta asociar.
function filtrarSelectAsociado(select, opcionesCompletas, campoValor, campoTexto, idsPermitidos) {
  const valorActual = select.value;
  const opciones = idsPermitidos === null
    ? opcionesCompletas
    : opcionesCompletas.filter((o) => idsPermitidos.has(String(o[campoValor])));

  select.innerHTML = '<option value="">-- Selecciona --</option>';
  poblarSelect(select, opciones, campoValor, campoTexto);
  select.value = opciones.some((o) => String(o[campoValor]) === valorActual) ? valorActual : '';
}

function filtrarDestinosPorContacto() {
  const cid = campos.contacto_id.value;
  filtrarSelectAsociado(campos.destino_id, listaDestinos, 'id_destino', 'destino',
    cid ? (destinosPorContacto.get(cid) || new Set()) : null);
  actualizarPistaAsociar();
}

function filtrarContactosPorDestino() {
  const did = campos.destino_id.value;
  filtrarSelectAsociado(campos.contacto_id, listaContactos, 'id_contacto', 'nombre_completo_correo',
    did ? (contactosPorDestino.get(did) || new Set()) : null);
  actualizarPistaAsociar();
}

// Muestra, cuando corresponde, la pista con el boton para asociar un Hotel/Local o Contacto
// existente al que ya se eligio del otro lado (el select quedo vacio por el filtro cruzado).
const pistaAsociar = document.getElementById('pista-asociar-contacto-destino');

function actualizarPistaAsociar() {
  const contactoId = campos.contacto_id.value;
  const destinoId = campos.destino_id.value;
  const destinoBloqueado = contactoId && campos.destino_id.options.length <= 1;
  const contactoBloqueado = destinoId && campos.contacto_id.options.length <= 1;

  if (destinoBloqueado) {
    const nombre = campos.contacto_id.options[campos.contacto_id.selectedIndex]?.textContent || 'Este contacto';
    pistaAsociar.innerHTML = `${escaparHtml(nombre)} no tiene Hotel/Local asociado. <button type="button" id="btn-asociar-existente" class="btn-mini">Asociar uno existente</button>`;
    pistaAsociar.dataset.modo = 'destino';
    pistaAsociar.hidden = false;
  } else if (contactoBloqueado) {
    const nombre = campos.destino_id.options[campos.destino_id.selectedIndex]?.textContent || 'Este Hotel/Local';
    pistaAsociar.innerHTML = `${escaparHtml(nombre)} no tiene Contacto asociado. <button type="button" id="btn-asociar-existente" class="btn-mini">Asociar uno existente</button>`;
    pistaAsociar.dataset.modo = 'contacto';
    pistaAsociar.hidden = false;
  } else {
    pistaAsociar.hidden = true;
    pistaAsociar.innerHTML = '';
  }
}

pistaAsociar.addEventListener('click', (e) => {
  if (e.target.id !== 'btn-asociar-existente') return;
  abrirModalAsociar(pistaAsociar.dataset.modo);
});

// ---------- Mini-modal "Asociar existente" (resuelve el bloqueo de la pista de arriba) ----------

const modalAsociarOverlay = document.getElementById('modal-asociar-overlay');
const modalAsociarCerrar = document.getElementById('modal-asociar-cerrar');
const modalAsociarTitulo = document.getElementById('modal-asociar-titulo');
const modalAsociarEtiqueta = document.getElementById('modal-asociar-etiqueta');
const modalAsociarSelect = document.getElementById('modal-asociar-select');
const formAsociar = document.getElementById('form-asociar');
let modoAsociar = null; // 'destino': falta Hotel/Local para el contacto ya elegido; 'contacto': falta Contacto para el hotel ya elegido

function abrirModalAsociar(modo) {
  modoAsociar = modo;
  modalAsociarSelect.innerHTML = '<option value="">-- Selecciona --</option>';
  if (modo === 'destino') {
    modalAsociarTitulo.textContent = 'Asociar Hotel/Local existente';
    modalAsociarEtiqueta.textContent = 'Hotel / Local';
    poblarSelect(modalAsociarSelect, listaDestinos, 'id_destino', 'destino');
  } else {
    modalAsociarTitulo.textContent = 'Asociar Contacto existente';
    modalAsociarEtiqueta.textContent = 'Contacto';
    poblarSelect(modalAsociarSelect, listaContactos, 'id_contacto', 'nombre_completo_correo');
  }
  modalAsociarOverlay.hidden = false;
  modalAsociarSelect.focus();
}

function cerrarModalAsociar() {
  modalAsociarOverlay.hidden = true;
  modoAsociar = null;
}

modalAsociarCerrar.addEventListener('click', cerrarModalAsociar);
modalAsociarOverlay.addEventListener('click', (e) => {
  if (e.target === modalAsociarOverlay) cerrarModalAsociar();
});

// Vuelve a pedir los Contactos (traen sus Hoteles/Locales asociados) para reconstruir los dos
// mapas con la asociacion recien creada, sin recargar toda la pagina.
async function refrescarAsociaciones() {
  const contactos = await fetch('/api/contactos').then((r) => r.json());
  listaContactos = contactos;
  indexarContactoDestinos(contactos);
}

formAsociar.addEventListener('submit', async (e) => {
  e.preventDefault();
  const elegidoId = modalAsociarSelect.value;
  if (!elegidoId) return;

  const destinoId = modoAsociar === 'destino' ? elegidoId : campos.destino_id.value;
  const contactoId = modoAsociar === 'contacto' ? elegidoId : campos.contacto_id.value;

  const res = await fetch(`/api/destinos/${encodeURIComponent(destinoId)}/contactos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contacto_id: contactoId }),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({}));
    alert('Error: ' + (error.errores ? error.errores.join(', ') : (error.error || `Error ${res.status}`)));
    return;
  }

  await refrescarAsociaciones();
  if (modoAsociar === 'destino') {
    filtrarDestinosPorContacto();
    campos.destino_id.value = elegidoId;
  } else {
    filtrarContactosPorDestino();
    campos.contacto_id.value = elegidoId;
  }
  actualizarPistaAsociar();
  cerrarModalAsociar();
});

campos.contacto_id.addEventListener('change', filtrarDestinosPorContacto);
campos.destino_id.addEventListener('change', filtrarContactosPorDestino);

async function cargarCatalogos() {
  const [destinos, contactos, estadosEntrega] = await Promise.all([
    fetch('/api/destinos').then((r) => r.json()),
    fetch('/api/contactos').then((r) => r.json()),
    fetch('/api/estados-entrega').then((r) => r.json()),
  ]);

  listaDestinos = destinos;
  listaContactos = contactos;
  indexarContactoDestinos(contactos);

  poblarSelect(campos.destino_id, destinos, 'id_destino', 'destino');
  poblarSelect(campos.contacto_id, contactos, 'id_contacto', 'nombre_completo_correo');
  poblarSelect(campos.estado_entrega_id, estadosEntrega, 'id_estado_entrega', 'estado_entrega');
}

// Catalogo del filtro de estatus: a diferencia del viejo (tabla estatus_catalogo, capturada a
// mano), Estatus del sistema no tiene catalogo propio - es texto que llega de NetSuite en cada
// sincronizacion - asi que el catalogo se arma con los valores que de verdad aparecen en "pool"
// (lo visible, ya sin Cerrada/Cancelada sin factura; ver ordenarYRenderizar). Se reconstruye en
// cada render para no perderse un valor nuevo que aparezca, pero la SELECCION del usuario
// (estatusSeleccionados) solo se reinicia a "todos" la primera vez: despues se respeta, aunque la
// lista se recargue por un guardado/edicion.
function reconstruirOpcionesEstatus(pool) {
  const valoresPresentes = new Set(pool.map(idEstatusDe));
  const reales = [...valoresPresentes].filter((v) => v !== ID_ESTATUS_VACIO).sort((a, b) => a.localeCompare(b, 'es'));
  if (valoresPresentes.has(ID_ESTATUS_VACIO)) reales.push(ID_ESTATUS_VACIO);

  catalogoEstatusChips = reales.map((v) => ({ id_estatus: v, estatus: v === ID_ESTATUS_VACIO ? 'Vacías' : v }));
  todosLosEstatusIds = new Set(reales);

  if (!estatusFiltroInicializado && reales.length) {
    estatusSeleccionados = new Set(reales);
    estatusFiltroInicializado = true;
  }

  if (!reales.length) {
    filtroEstatusPanel.innerHTML = '<p class="pista">No hay órdenes para mostrar.</p>';
    return;
  }

  filtroEstatusPanel.innerHTML = `
    <label class="multi-select-opcion multi-select-todos">
      <input type="checkbox" id="filtro-estatus-todos" /><span class="multi-select-texto">Seleccionar todos</span>
    </label>
  ` + catalogoEstatusChips.map((e) => `
    <label class="multi-select-opcion">
      <input type="checkbox" value="${escaparHtml(e.id_estatus)}" ${estatusSeleccionados.has(e.id_estatus) ? 'checked' : ''} /><span class="multi-select-texto">${escaparHtml(e.estatus)}</span>
    </label>
  `).join('');

  document.getElementById('filtro-estatus-todos').checked = estatusSeleccionados.size === todosLosEstatusIds.size;
  actualizarBotonFiltroEstatus();
}

// Filtro de Año: por default solo se ve el año en curso (la mayoria de las consultas del dia a
// dia son sobre ordenes recientes); los años anteriores con datos quedan disponibles en el
// desplegable para quien los necesite.
async function cargarFiltroAnio() {
  const res = await fetch('/api/ordenes/anios');
  const anios = await res.json();
  const anioActual = String(new Date().getFullYear());
  if (!anios.includes(anioActual)) anios.unshift(anioActual);

  filtroAnio.innerHTML = anios.map((a) => `<option value="${a}">${a}</option>`).join('');
  filtroAnio.value = anioActual;
}

filtroAnio.addEventListener('change', cargarOrdenes);

// Mes es fijo (Enero..Diciembre) y se filtra en el cliente sobre lo que ya trajo el Año (server-
// side); no hace falta volver a pedir nada al servidor al cambiarlo.
const MESES_ORDENES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
MESES_ORDENES.forEach((nombre, indice) => {
  const option = document.createElement('option');
  option.value = String(indice + 1).padStart(2, '0');
  option.textContent = nombre;
  filtroMesOrdenes.appendChild(option);
});
filtroMesOrdenes.addEventListener('change', ordenarYRenderizar);
filtroSinFactura.addEventListener('change', ordenarYRenderizar);

function actualizarBotonFiltroEstatus() {
  if (!estatusSeleccionados.size || estatusSeleccionados.size === todosLosEstatusIds.size) {
    filtroEstatusBtn.textContent = 'Todos los estatus';
  } else {
    filtroEstatusBtn.textContent = `${estatusSeleccionados.size} estatus seleccionado(s)`;
  }
}

filtroEstatusBtn.addEventListener('click', () => {
  filtroEstatusPanel.hidden = !filtroEstatusPanel.hidden;
});

filtroEstatusPanel.addEventListener('change', (e) => {
  if (e.target.type !== 'checkbox') return;

  if (e.target.id === 'filtro-estatus-todos') {
    filtroEstatusPanel.querySelectorAll('input[type="checkbox"]:not(#filtro-estatus-todos)').forEach((cb) => {
      cb.checked = e.target.checked;
      if (e.target.checked) estatusSeleccionados.add(cb.value);
      else estatusSeleccionados.delete(cb.value);
    });
  } else if (e.target.checked) {
    estatusSeleccionados.add(e.target.value);
  } else {
    estatusSeleccionados.delete(e.target.value);
  }

  actualizarBotonFiltroEstatus();
  ordenarYRenderizar();
});

document.addEventListener('click', (e) => {
  if (!document.getElementById('filtro-estatus-wrap').contains(e.target)) {
    filtroEstatusPanel.hidden = true;
  }
});

async function cargarOrdenes() {
  const parametros = new URLSearchParams();
  const q = buscar.value.trim();
  if (q) parametros.set('q', q);
  if (filtroAnio.value) parametros.set('anio', filtroAnio.value);

  const url = parametros.toString() ? `/api/ordenes?${parametros}` : '/api/ordenes';
  const res = await fetch(url);
  ultimaListaOrdenes = await res.json();
  ordenarYRenderizar();
}

let permisosOrdenes = { ver: true, editar: true, borrar: true };

function renderizar(ordenes) {
  tabla.innerHTML = '';
  estadoVacio.hidden = ordenes.length !== 0;

  for (const o of ordenes) {
    const tr = document.createElement('tr');
    tr.dataset.id = o.id;
    if (o.estatus_sistema === 'Facturada') tr.classList.add('fila-facturada');
    else if (o.estatus_sistema === 'Cancelada') tr.classList.add('fila-cancelado');
    if (o.tiene_tarea_activa) tr.classList.add('fila-en-tareas');
    tr.innerHTML = `
      <td><input type="checkbox" class="check-orden" value="${escaparHtml(o.id)}" ${ordenesSeleccionadas.has(o.id) ? 'checked' : ''} /></td>
      <td>${escaparHtml(o.id)}</td>
      <td>${escaparHtml(o.fecha || '')}</td>
      <td>${escaparHtml(o.estatus_sistema || '')}</td>
      <td>${formatoImporte(o.importe)}</td>
      <td>${escaparHtml(o.destino_nombre || '')}</td>
      <td>${escaparHtml(o.contacto_nombre || '')}</td>
      <td>${escaparHtml(o.estado_entrega_nombre || '')}</td>
      <td>${escaparHtml(o.representante_ventas || '')}</td>
      <td>${o.tiene_facturas ? `<span class="pill-estatus estatus-vigente pill-clicable" data-facturas-href="facturacion.html?pedido=${encodeURIComponent(o.id)}">Sí</span>` : ''}</td>
      <td class="acciones">
        ${permisosOrdenes.borrar ? `<button class="btn-borrar btn-icono" data-id="${escaparHtml(o.id)}" title="Borrar" aria-label="Borrar">🗑️</button>` : ''}
      </td>
    `;
    tabla.appendChild(tr);
  }
  checkTodosOrdenes.checked = ordenes.length > 0 && ordenes.every((o) => ordenesSeleccionadas.has(o.id));
}

function limpiarFormulario() {
  inputIdOriginal.value = '';
  form.reset();
  // reset() solo regresa los VALORES a su default; si Contacto o Destino habian quedado
  // filtrados por un cruce anterior (filtrarDestinosPorContacto/filtrarContactosPorDestino), sus
  // <option> siguen siendo el subconjunto angosto. Se regresan aqui al catalogo completo para
  // que una orden nueva siempre arranque sin ese filtro heredado.
  filtrarSelectAsociado(campos.destino_id, listaDestinos, 'id_destino', 'destino', null);
  filtrarSelectAsociado(campos.contacto_id, listaContactos, 'id_contacto', 'nombre_completo_correo', null);
  actualizarPistaAsociar();
  campos.id.disabled = false;
  btnGuardar.textContent = 'Agregar orden';
  tituloFormOrden.textContent = 'Nueva orden';
}

function abrirFormulario() {
  modalOrdenOverlay.hidden = false;
  campos.id.focus();
}

function cerrarFormulario() {
  limpiarFormulario();
  modalOrdenOverlay.hidden = true;
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();

  const payload = {
    id: campos.id.value.trim(),
    fecha: campos.fecha.value,
    nombre: campos.nombre.value.trim(),
    numero_oc: campos.numero_oc.value.trim(),
    fecha_autorizacion: campos.fecha_autorizacion.value,
    moneda: campos.moneda.value,
    importe_moneda_extranjera: campos.importe_moneda_extranjera.value,
    importe: campos.importe.value,
    estado_entrega_id: campos.estado_entrega_id.value,
    destino_id: campos.destino_id.value,
    contacto_id: campos.contacto_id.value,
    nota: campos.nota.value.trim(),
    observaciones: campos.observaciones.value.trim(),
  };

  const idOriginal = inputIdOriginal.value;
  const esEdicion = Boolean(idOriginal);

  const res = await fetch(esEdicion ? `/api/ordenes/${idOriginal}` : '/api/ordenes', {
    method: esEdicion ? 'PUT' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const error = await res.json().catch(() => ({}));
    alert('Error al guardar: ' + (error.errores ? error.errores.join(', ') : (error.error || `Error ${res.status}`)));
    return;
  }

  // Contacto/Hotel capturados aqui se replican a otras ordenes con el mismo "Nombre" que aun no
  // los tuvieran (ver propagarContactoDestinoPorNombre en el servidor); avisa cuantas se llenaron.
  const data = await res.json();
  if (data.ordenesActualizadasPorNombre) {
    alert(`También se completó Contacto/Hotel en ${data.ordenesActualizadasPorNombre} otra(s) orden(es) con el mismo nombre "${payload.nombre}".`);
  }

  cerrarFormulario();
  cargarOrdenes();
});

btnCancelar.addEventListener('click', cerrarFormulario);
btnMostrarForm.addEventListener('click', abrirFormulario);

// Arma el texto del medidor de avance a partir de progreso = {paso, totalPasos, nombrePaso,
// detalle} que manda GET /<trabajo>/estado (ver actualizarProgreso en servicio_agente_netsuite.js).
// Ej.: "Paso 3/4: Completando Hotel/Contacto/Entrega — 12/337 (2:15)"
function textoMedidorNetsuite(progreso, tiempo) {
  if (!progreso || !progreso.nombrePaso) return `Descargando de NetSuite... (${tiempo})`;
  const pasoTexto = progreso.totalPasos > 1 ? `Paso ${progreso.paso}/${progreso.totalPasos}: ` : '';
  const detalleTexto = progreso.detalle ? ` — ${progreso.detalle}` : '';
  return `${pasoTexto}${progreso.nombrePaso}${detalleTexto} (${tiempo})`;
}

// Lanza un trabajo largo en el agente local (sincronizar / completar-pedidos)
// y consulta su avance cada 3 s. La descarga de NetSuite tarda ~3-4 min y
// Safari corta un fetch que pasa de ~60 s: antes eso se veía como "el servicio
// no está respondiendo" aunque el agente sí estaba trabajando.
// Regresa { status, data } con la respuesta final del trabajo.
async function trabajoAgenteNetsuite(nombre, body, alAvanzar) {
  const res = await fetchAgenteNetsuite(`/${nombre}?async=1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  if (res.status !== 202) {
    // Servicio sin modo asíncrono (versión anterior): respuesta directa.
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }
  const inicio = Date.now();
  let fallosSeguidos = 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    let estado;
    try {
      estado = await (await fetchAgenteNetsuite(`/${nombre}/estado`)).json();
      fallosSeguidos = 0;
    } catch (_) {
      fallosSeguidos += 1;
      if (fallosSeguidos >= 10) throw new Error('Se perdió la conexión con el servicio del agente NetSuite mientras trabajaba.');
      continue;
    }
    if (alAvanzar) alAvanzar(Math.round((Date.now() - inicio) / 1000), estado.progreso || null);
    if ((estado.estado === 'ok' || estado.estado === 'error') && estado.resultado) {
      return { status: estado.resultado.status, data: estado.resultado.body || {} };
    }
    if (Date.now() - inicio > 40 * 60 * 1000) throw new Error('El trabajo en NetSuite lleva más de 40 minutos sin terminar.');
  }
}

async function sincronizarNetsuiteConAgente(passwordOpcional = '') {
  btnActualizarOrdenesNetsuite.disabled = true;
  btnActualizarOrdenesNetsuite.textContent = 'Descargando de NetSuite...';

  try {
    let res;
    let data;
    try {
      const r = await trabajoAgenteNetsuite('sincronizar', passwordOpcional ? { password: passwordOpcional } : {}, (seg, progreso) => {
        const tiempo = `${Math.floor(seg / 60)}:${String(seg % 60).padStart(2, '0')}`;
        btnActualizarOrdenesNetsuite.textContent = textoMedidorNetsuite(progreso, tiempo);
      });
      res = { status: r.status, ok: r.status >= 200 && r.status < 300 };
      data = r.data;
    } catch (errLocal) {
      // Se cayó la conexión ya con el trabajo en marcha: avisar tal cual.
      if (errLocal && errLocal.message && errLocal.message.includes('mientras trabajaba')) {
        alert(errLocal.message);
        return;
      }
      // El servicio local no contestó ni al arrancar: plan B en el servidor.
      res = await fetch('/api/netsuite/sincronizar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(passwordOpcional ? { password: passwordOpcional } : {}),
      });
      data = await res.json().catch(() => ({}));
    }

    if (res.status === 401 && data && data.errorPassword) {
      const nueva = prompt('La contraseña de NetSuite cambió o venció.\nIngresa la nueva contraseña de NetSuite:');
      if (nueva && nueva.trim()) {
        return await sincronizarNetsuiteConAgente(nueva.trim());
      }
      return;
    }

    if (!res.ok || data.modoManual) {
      alert(data.error || 'El servicio del agente NetSuite no está respondiendo.');
      return;
    }

    if (Array.isArray(data.resumen) && data.resumen.length) {
      alert(data.resumen.join('\n'));
    } else {
      alert('Sincronización con NetSuite completada.');
    }
    await cargarOrdenes();
  } finally {
    btnActualizarOrdenesNetsuite.disabled = false;
    btnActualizarOrdenesNetsuite.textContent = 'Actualizar';
  }
}

btnActualizarOrdenesNetsuite.addEventListener('click', (e) => {
  e.preventDefault();
  if (e.altKey) {
    inputActualizarOrdenesNetsuite.click();
    return;
  }
  sincronizarNetsuiteConAgente();
});

function normalizarNombreArchivo(nombre) {
  return nombre.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Detecta el tipo de reporte de NetSuite por el nombre del archivo (NetSuite siempre nombra sus
// exportaciones empezando con el nombre del reporte + un ID numerico): "Vista predeterminada
// Transaccion..." actualiza Ordenes, "Detalle de ordenes de venta por articulo..." actualiza
// Detalle de compra, "Detalle de ventas por articulo..." actualiza Facturacion.
const REPORTES_NETSUITE = [
  { patron: 'vistapredeterminadatransaccion', endpoint: '/api/ordenes/importar-excel-netsuite', destino: 'Ordenes' },
  { patron: 'detalledeordenesdeventaporarticulo', endpoint: '/api/detalle-compra/importar-excel-netsuite', destino: 'Detalle de compra' },
  { patron: 'detalledeventasporarticulo', endpoint: '/api/facturacion/importar-excel-netsuite', destino: 'Facturación' },
];

function reporteNetsuitePorArchivo(nombreArchivo) {
  const normalizado = normalizarNombreArchivo(nombreArchivo);
  return REPORTES_NETSUITE.find((r) => normalizado.includes(r.patron)) || null;
}

inputActualizarOrdenesNetsuite.addEventListener('change', async () => {
  const archivos = [...inputActualizarOrdenesNetsuite.files];
  if (!archivos.length) return;

  btnActualizarOrdenesNetsuite.disabled = true;
  btnActualizarOrdenesNetsuite.textContent = 'Actualizando...';

  try {
    const resumen = [];
    for (const archivo of archivos) {
      const reporte = reporteNetsuitePorArchivo(archivo.name);
      if (!reporte) {
        resumen.push(`${archivo.name}: archivo no reconocido, se omitio`);
        continue;
      }
      const res = await fetch(reporte.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
        body: await archivo.arrayBuffer(),
      });
      const data = await res.json();
      if (!res.ok) {
        resumen.push(`${archivo.name}: error - ${data.error || res.statusText}`);
        continue;
      }
      const detalle = 'reemplazo' in data
        ? (data.reemplazo ? `tabla reemplazada, ${data.insertadas} registros, errores ${data.errores.length}` : `no se reemplazo nada (0 filas validas), errores ${data.errores.length}`)
        : ('omitidas' in data
          ? `nuevas ${data.insertadas}, ya existian ${data.omitidas}, errores ${data.errores.length}`
          : `nuevas ${data.insertadas}, actualizadas ${data.actualizadas}, errores ${data.errores.length}`);
      resumen.push(`${archivo.name} -> ${reporte.destino}: procesadas ${data.total}, ${detalle}`);
    }
    alert(resumen.join('\n'));
    await cargarOrdenes();
  } finally {
    btnActualizarOrdenesNetsuite.disabled = false;
    btnActualizarOrdenesNetsuite.textContent = 'Actualizar';
    inputActualizarOrdenesNetsuite.value = '';
  }
});
modalOrdenCerrar.addEventListener('click', cerrarFormulario);
modalOrdenOverlay.addEventListener('click', (e) => {
  if (e.target === modalOrdenOverlay) cerrarFormulario();
});

tabla.addEventListener('click', async (e) => {
  const id = e.target.dataset.id;
  if (!id) return;

  if (e.target.classList.contains('btn-borrar')) {
    if (!confirmarDoble('¿Seguro que quieres borrar esta orden?')) return;
    await fetch(`/api/ordenes/${encodeURIComponent(id)}`, { method: 'DELETE' });
    cargarOrdenes();
  }
});

function cargarOrdenEnFormulario(o) {
  inputIdOriginal.value = o.id;
  campos.id.value = o.id;
  campos.id.disabled = true;
  campos.fecha.value = o.fecha || '';
  campos.nombre.value = o.nombre || '';
  campos.numero_oc.value = o.numero_oc || '';
  campos.fecha_autorizacion.value = o.fecha_autorizacion || '';
  campos.moneda.value = o.moneda ?? '';
  campos.importe_moneda_extranjera.value = o.importe_moneda_extranjera ?? '';
  campos.importe.value = o.importe ?? '';
  campos.estado_entrega_id.value = o.estado_entrega_id ?? '';
  // Contacto/Hotel siempre se restauran al catalogo completo antes de asignar el valor real de
  // esta orden: si mientras se editaba una orden anterior se toco alguno de los dos selects, eso
  // dispara filtrarDestinosPorContacto/filtrarContactosPorDestino y deja al OTRO select angosto
  // (solo con las opciones asociadas). Esa lista angosta sobrevive a cerrar el formulario (reset()
  // solo regresa el VALOR, no el catalogo de <option>), asi que si el destino_id/contacto_id real
  // de esta orden no estaba en ese subconjunto, la asignacion de abajo fallaba en silencio y se
  // quedaba viendo lo que hubiera seleccionado en la edicion anterior.
  filtrarSelectAsociado(campos.destino_id, listaDestinos, 'id_destino', 'destino', null);
  filtrarSelectAsociado(campos.contacto_id, listaContactos, 'id_contacto', 'nombre_completo_correo', null);
  campos.destino_id.value = o.destino_id ?? '';
  campos.contacto_id.value = o.contacto_id ?? '';
  actualizarPistaAsociar();
  campos.nota.value = o.nota || '';
  campos.observaciones.value = o.observaciones || '';

  btnGuardar.textContent = 'Guardar cambios';
  tituloFormOrden.textContent = `Editar orden ${o.id}`;
  abrirFormulario();
  campos.fecha.focus();
}

tabla.addEventListener('click', (e) => {
  const pillFacturas = e.target.closest('[data-facturas-href]');
  if (pillFacturas) {
    window.location.href = pillFacturas.dataset.facturasHref;
    return;
  }

  if (e.target.closest('button') || e.target.classList.contains('check-orden')) return;
  const fila = e.target.closest('tr');
  if (!fila) return;
  abrirDetalle(fila.dataset.id);
});

tabla.addEventListener('change', (e) => {
  if (!e.target.classList.contains('check-orden')) return;
  if (e.target.checked) ordenesSeleccionadas.add(e.target.value);
  else ordenesSeleccionadas.delete(e.target.value);
  checkTodosOrdenes.checked = [...tabla.querySelectorAll('.check-orden')].every((cb) => cb.checked);
  actualizarBotonEnviarTareasOrdenes();
});

checkTodosOrdenes.addEventListener('change', () => {
  tabla.querySelectorAll('.check-orden').forEach((cb) => {
    cb.checked = checkTodosOrdenes.checked;
    if (checkTodosOrdenes.checked) ordenesSeleccionadas.add(cb.value);
    else ordenesSeleccionadas.delete(cb.value);
  });
  actualizarBotonEnviarTareasOrdenes();
});

// Envia a Tareas (como pendientes de Seguimiento) todas las ordenes marcadas con checkbox.
btnEnviarTareasOrdenes.addEventListener('click', async () => {
  if (!ordenesSeleccionadas.size) return;

  const actividades = await fetch('/api/actividades').then((r) => r.json());
  const seguimiento = actividades.find((a) => a.actividad.trim().toLowerCase() === 'seguimiento');
  if (!seguimiento) {
    alert('No existe la actividad "Seguimiento" en Catálogos → Actividades. Créala primero.');
    return;
  }

  const idsSeleccionados = [...ordenesSeleccionadas];
  let enviados = 0;
  const errores = [];

  for (const id of idsSeleccionados) {
    const ordenDatos = ultimaListaOrdenes.find((o) => o.id === id);
    if (!ordenDatos) continue;
    const res = await fetch('/api/pendientes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nombre: `Seguimiento: ${id}${ordenDatos.nombre ? ' - ' + ordenDatos.nombre : ''}`,
        actividades: [seguimiento.id_actividad],
        orden_id: id,
      }),
    });
    if (res.ok) {
      enviados++;
    } else {
      const error = await res.json().catch(() => ({}));
      errores.push(`${id}: ${error.errores ? error.errores.join(', ') : (error.error || `Error ${res.status}`)}`);
    }
  }

  ordenesSeleccionadas.clear();
  actualizarBotonEnviarTareasOrdenes();
  await cargarOrdenes();

  if (errores.length) {
    alert(`Se enviaron ${enviados} de ${idsSeleccionados.length} orden(es) a Tareas.\n\nErrores:\n${errores.join('\n')}`);
  } else {
    alert(`Se enviaron ${enviados} orden(es) a Tareas de seguimiento.`);
  }
});

let temporizadorBusqueda;
buscar.addEventListener('input', () => {
  clearTimeout(temporizadorBusqueda);
  temporizadorBusqueda = setTimeout(cargarOrdenes, 250);
});

promesaAuth.then((sesion) => {
  if (!sesion) return;
  permisosOrdenes = sesion.permisos.ordenes;
  if (!permisosOrdenes.editar) {
    btnMostrarForm.hidden = true;
    btnActualizarOrdenesNetsuite.hidden = true;
  }

  // cargarOrdenes() no debe correr en paralelo con cargarFiltroAnio() porque podria ganarle la
  // carrera y pedir /api/ordenes ANTES de que el select de Año tenga valor, trayendo todos los
  // años en vez de solo el actual. El catalogo de estatus ya no se carga aparte (no tiene su
  // propio endpoint: se arma dentro de cargarOrdenes/ordenarYRenderizar a partir de los valores
  // reales de estatus_sistema que trae la lista).
  Promise.all([cargarCatalogos(), cargarFiltroAnio()]).then(() => cargarOrdenes()).then(() => {
    // Se llego desde el detalle de un Contacto/Hotel-Local: abre directo esa orden.
    const ordenId = new URLSearchParams(window.location.search).get('orden');
    if (ordenId) abrirDetalle(ordenId);
  });

  suscribirTiempoReal(['ordenes'], cargarOrdenes);
  suscribirTiempoReal(['destinos', 'contactos', 'estados_entrega'], cargarCatalogos);
});
