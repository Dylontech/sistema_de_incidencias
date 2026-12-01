/**
 * Capa Leaflet de la red vial real.
 *
 * Cada vialidad se dibuja como polígono de calzada (o como línea sólida muy
 * gruesa si un dato antiguo aún no tiene polígono). Los subtramos reciben el
 * color del semáforo. No se dibujan uniones heurísticas entre incidencias.
 */
import { $, esc, aplicarEstilosDinamicos } from '../core/utils.js';
import { sesion } from '../core/session.js';

let mapa = null;
let grupo = null;
let visible = false;
let revision = 0;

function sincronizarBotones() {
  for (const [id, etiqueta] of [
    ['btnVialidades', 'estado de calles'],
    ['btnCallesMenu', 'calles remarcadas'],
    ['btnCallesMapa', 'estado de las vialidades']
  ]) {
    const boton = $(id);
    const accion = `${visible ? 'Ocultar' : 'Ver'} ${etiqueta}`;
    boton?.setAttribute('aria-pressed', String(visible));
    boton?.setAttribute('aria-label', accion);
    boton?.setAttribute('title', accion);
    const texto = $(`${id}Texto`);
    if (texto) texto.textContent = accion;
  }
}

function crearGrupo() {
  if (!mapa) return null;
  if (!grupo) grupo = L.layerGroup();
  return grupo;
}

function etiqueta(via, segmento = null) {
  const indice = (segmento || via).indice;
  const estado = segmento?.etiqueta || via.etiqueta || 'Sin datos';
  const total = segmento?.total ?? via.total ?? 0;
  const fuente = String(via.fuente || '').toLowerCase();
  const atribucion = fuente.includes('openstreetmap')
    ? '<br><span class="u-fs-10px">© OpenStreetMap contributors</span>'
    : '';
  return `<strong>${esc(via.nombre || 'Vialidad')}</strong><br>
    <span class="u-capitalizar">${esc(estado)}</span> · ${esc(
      indice === null || indice === undefined ? 'sin datos' : `${indice}/100`
    )}<br>
    ${esc(String(total))} reporte${Number(total) === 1 ? '' : 's'}${
      via.anchoM ? ` · ${esc(String(via.anchoM))} m` : ''
    }${atribucion}`;
}

function agregarTooltip(capa, via, segmento = null) {
  capa.bindTooltip(etiqueta(via, segmento), { sticky: true });
  capa.bindPopup(() => {
    const estado = segmento || via;
    const ids = estado.incidenciaIds || [];
    return `${etiqueta(via, segmento)}<p>${esc(String(estado.activas ?? 0))} activas ·
      ${esc(String(estado.peligrosasActivas ?? 0))} peligrosas activas ·
      ${esc(String(estado.resueltas ?? 0))} resueltas</p>
      ${ids.length ? `<details><summary>Consultar ${ids.length} incidencia(s)</summary>
        <ul class="estado-calles-reportes">${ids.map((id, indice) => `<li><button class="btn btn-sm btn-outline"
          data-action="detalle:abrir" data-id="${esc(id)}">Ver incidencia ${indice + 1}</button></li>`).join('')}</ul></details>` : ''}`;
  });
  // Deja espacio para el detalle del tramo, especialmente en pantallas estrechas.
  capa.on('popupopen', () => {
    const leyenda = $('legendVialidades');
    if (leyenda) leyenda.hidden = true;
  });
  capa.on('popupclose', () => {
    const leyenda = $('legendVialidades');
    if (leyenda) leyenda.hidden = !visible;
  });
  capa.options.interactive = true;
}

function agregarPoligono(contenedor, geometria, via, segmento = null) {
  const color = segmento?.color || via.color || '#94a3b8';
  const capa = L.geoJSON(geometria, {
    style: () => ({
      color,
      weight: 2,
      opacity: 0.9,
      fillColor: color,
      fillOpacity: 0.9
    })
  });
  capa.eachLayer((item) => agregarTooltip(item, via, segmento));
  contenedor.addLayer(capa);
  return capa;
}

function agregarLinea(contenedor, linea, via, segmento = null) {
  const puntos = linea.map(([lng, lat]) => [lat, lng]);
  if (puntos.length < 2) return null;
  const base = L.polyline(puntos, {
    color: '#0f172a',
    weight: 12,
    opacity: 0.85,
    lineCap: 'round',
    lineJoin: 'round'
  });
  const color = segmento?.color || via.color || '#94a3b8';
  const relleno = L.polyline(puntos, {
    color,
    weight: 8,
    opacity: 0.95,
    lineCap: 'round',
    lineJoin: 'round'
  });
  agregarTooltip(base, via, segmento);
  agregarTooltip(relleno, via, segmento);
  contenedor.addLayer(base);
  contenedor.addLayer(relleno);
  return relleno;
}

function agregarGeometria(contenedor, geometria, via, segmento = null) {
  if (!geometria) return;
  if (['Polygon', 'MultiPolygon'].includes(geometria.type)) {
    agregarPoligono(contenedor, geometria, via, segmento);
    return;
  }
  if (['LineString', 'MultiLineString'].includes(geometria.type)) {
    const lineas =
      geometria.type === 'LineString' ? [geometria.coordinates] : geometria.coordinates;
    lineas.forEach((linea) => agregarLinea(contenedor, linea, via, segmento));
    return;
  }
  if (Array.isArray(geometria)) {
    agregarLinea(contenedor, geometria, via, segmento);
  }
}

function pintarTramos(datos) {
  const capa = crearGrupo();
  if (!capa) return;
  // Las vialidades críticas se pintan al final para quedar encima en cruces.
  [...(datos?.vias || [])]
    .sort((a, b) => (a.indice ?? 0) - (b.indice ?? 0))
    .forEach((via) => {
    if (Array.isArray(via.segmentos) && via.segmentos.length) {
      via.segmentos.forEach((segmento) =>
        agregarGeometria(capa, segmento.geometria, via, segmento)
      );
      return;
    }
    if (via.geometria) {
      agregarGeometria(capa, via.geometria, via);
      return;
    }
    // Compatibilidad con filas antiguas: camino [lat, lng] sin polígono.
    if (Array.isArray(via.camino) && via.camino.length >= 2) {
      agregarLinea(
        capa,
        via.camino.map(([lat, lng]) => [lng, lat]),
        via
      );
    }
  });
}

function rangosDeEscala(escala = []) {
  const niveles = [...escala].sort((a, b) => Number(a.desde) - Number(b.desde));
  return niveles.map((nivel, indice) => ({
    ...nivel,
    hasta: indice === niveles.length - 1 ? 100 : Number(niveles[indice + 1].desde) - 1
  }));
}

function pintarLeyenda(datos) {
  const contenedor = $('legendVialidades');
  if (!contenedor) return;
  if (!datos) {
    contenedor.innerHTML = '<div class="u-fs-11px u-suave">Activa la vista para consultar el estado de calles.</div>';
    return;
  }
  const resumen = datos.resumen || {};
  const escala = datos.escala || [];
  const aviso = datos.sinRedReal
    ? `<div class="campo-nota u-texto-rojo u-mb-6">${esc(
        datos.aviso || 'No hay trazados de calles disponibles para este municipio.'
      )}</div>`
    : '';
  const administrar = datos.sinRedReal && sesion.puede('gestionar_vialidades')
    ? '<button class="btn btn-sm btn-outline" data-action="mapa:callesAdministrar">Administrar trazados</button>' : '';
  contenedor.innerHTML = `${aviso}${administrar}
    <details class="estado-calles-leyenda"><summary>Colores y actualización</summary>
    <p class="campo-nota">Según los filtros actuales. Pulsa una calle para consultar sus incidencias.</p>
    <div class="legend-item"><div class="legend-color" data-fondo="${esc(datos.colorSinDatos || '#94a3b8')}"></div>Gris · sin reportes</div>
    ${rangosDeEscala(escala)
      .map(
        (nivel) => `<div class="legend-item">
          <div class="legend-color" data-fondo="${esc(nivel.color)}"></div>
          ${nivel.estado === 'bueno' ? 'Verde · sin incidencias activas' : `${esc(nivel.etiqueta)} · ${esc(String(nivel.desde))}–${esc(String(nivel.hasta))}`}
        </div>`
      )
      .join('')}
    <div class="u-fs-11px u-suave u-mt-6">
      ${esc(String(resumen.vias || 0))} vialidad(es) reales ·
      ${esc(String(resumen.conReportes || 0))} con reportes ·
      ${esc(String(resumen.sinReportes || 0))} sin reportes ·
      ${esc(String(resumen.criticas || 0))} crítica(s) ·
      ${esc(String(resumen.noAsociadas || 0))} reporte(s) sin calle asociada
    </div>
    <div class="campo-nota">${datos.calculadoEn
      ? `Calculado: ${esc(new Date(datos.calculadoEn).toLocaleString('es-MX'))}`
      : 'Vista de simulación'}</div></details>`;
  aplicarEstilosDinamicos(contenedor);
}

/** Dibuja los datos recibidos del endpoint y actualiza la leyenda. */
export function dibujar(datos) {
  const capa = crearGrupo();
  if (!capa) return;
  capa.clearLayers();
  pintarTramos(datos);
  pintarLeyenda(datos);
  if (visible && !mapa.hasLayer(capa)) capa.addTo(mapa);
}

/** Enciende o apaga la capa; al encender siempre se refrescan los datos. */
export function alternar() {
  if (!mapa) return { visible: false, necesitaDatos: false };
  const capa = crearGrupo();
  revision += 1;
  visible = !visible;
  sincronizarBotones();
  const leyenda = $('legendVialidades');
  if (leyenda) leyenda.hidden = !visible;
  if (visible) {
    capa.clearLayers();
    capa.addTo(mapa);
  } else if (mapa.hasLayer(capa)) {
    mapa.removeLayer(capa);
  }
  return { visible, necesitaDatos: visible };
}

export function estaVisible() {
  return visible;
}

/** Borra la caché para forzar una consulta nueva después de importar. */
export function invalidar() {
  revision += 1;
  grupo?.clearLayers();
  pintarLeyenda(null);
}

/** Borra la capa al cambiar de municipio y deja el control apagado. */
export function limpiar() {
  revision += 1;
  visible = false;
  if (grupo) {
    grupo.clearLayers();
    if (mapa?.hasLayer(grupo)) mapa.removeLayer(grupo);
  }
  sincronizarBotones();
  pintarLeyenda(null);
  const leyenda = $('legendVialidades');
  if (leyenda) leyenda.hidden = true;
}

export function revisionActual() {
  return revision;
}

/** Retira colores anteriores durante una consulta o tras un fallo. */
export function mostrarEstado(mensaje, { error = false } = {}) {
  grupo?.clearLayers();
  const contenedor = $('legendVialidades');
  if (!contenedor) return;
  contenedor.innerHTML = `<p class="campo-nota" role="status">${esc(mensaje)}</p>${error
    ? '<button class="btn btn-sm btn-outline" data-action="mapa:callesRecargar">Reintentar actualización</button>' : ''}`;
}

/** Prepara la capa sobre una instancia de Leaflet ya creada. */
export function inicializar(instancia) {
  mapa = instancia;
  crearGrupo();
}
