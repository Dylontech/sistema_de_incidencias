/**
 * Servicio de condición de vialidades para la capa del mapa.
 *
 * La red vial real se dibuja como polígonos de calzada. Los ejes importados
 * se convierten en corredores y se dividen en subtramos para el degradado.
 * Las incidencias se asocian a la geometría real; no se inventan líneas
 * uniendo reportes.
 */
import { AppError } from '../utils/AppError.js';
import { nuevoId } from '../utils/ids.js';
import { puedeVerMunicipio } from './alcance.service.js';
import { mapa } from './incidencias.service.js';
import {
  anchoPorTipo,
  bboxDeGeometria,
  bufferizarEje,
  distanciaPuntoAGeometriaMetros,
  esGeometriaLinea,
  esGeometriaPoligono,
  lineasDeGeometria,
  normalizarGeometria,
  posicionEnLinea
} from './geometria.service.js';
import {
  importarDesdeOsm,
  prepararViaImportada,
  viasDesdeContenido
} from './vialidades-import.service.js';

export const ESCALA_VIA = [
  { desde: 75, estado: 'critico', etiqueta: 'Crítico', color: '#111827' },
  { desde: 55, estado: 'malo', etiqueta: 'Malo', color: '#dc2626' },
  { desde: 35, estado: 'regular', etiqueta: 'Regular', color: '#f97316' },
  { desde: 15, estado: 'leve', etiqueta: 'Leve', color: '#eab308' },
  { desde: 0, estado: 'bueno', etiqueta: 'Bueno', color: '#16a34a' }
];

export const COLOR_SIN_DATOS = '#94a3b8';

const PARADAS = [
  [0, [22, 163, 74]],
  [15, [234, 179, 8]],
  [35, [249, 115, 22]],
  [55, [220, 38, 38]],
  [75, [17, 24, 39]],
  [100, [17, 24, 39]]
];

const aHex = (rgb) => `#${rgb.map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}`;

/** Color continuo entre los cinco cortes de la escala. */
export function colorDeIndice(indice) {
  const valor = Math.max(0, Math.min(100, Number(indice) || 0));
  for (let i = 1; i < PARADAS.length; i += 1) {
    const [hasta, colorHasta] = PARADAS[i];
    const [desde, colorDesde] = PARADAS[i - 1];
    if (valor <= hasta) {
      const proporcion = (valor - desde) / (hasta - desde || 1);
      return aHex(
        colorDesde.map((canal, posicion) => canal + (colorHasta[posicion] - canal) * proporcion)
      );
    }
  }
  return aHex(PARADAS.at(-1)[1]);
}

/** Etiqueta y color de corte para un índice. */
export function nivelDeIndice(indice) {
  const valor = Math.max(0, Math.min(100, Number(indice) || 0));
  const nivel = ESCALA_VIA.find((corte) => valor >= corte.desde) || ESCALA_VIA.at(-1);
  return { ...nivel, color: colorDeIndice(valor) };
}

/** Normaliza el nombre de una vía para agrupar «Av. Juárez» y «AV JUAREZ». */
export function claveDeVia(valor) {
  return String(valor || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

function diasDe(punto, ahora = Date.now()) {
  if (Number.isFinite(Number(punto.dias))) return Math.max(0, Number(punto.dias));
  const fecha = new Date(punto.fecha || ahora).getTime();
  if (!Number.isFinite(fecha)) return 0;
  return Math.max(0, Math.floor((ahora - fecha) / 86400000));
}

/** Gravedad individual: peligro + antigüedad + estado. */
function gravedadDePunto(punto, ahora) {
  if (punto.estado === 'resuelta') return 0;
  const dias = diasDe(punto, ahora);
  let valor = 10 + Math.min(42, dias * 1.15);
  if (punto.peligrosa === true) valor += 34;
  if (punto.estado === 'en_proceso') valor += 4;
  return Math.max(0, Math.min(100, valor));
}

/** Índice agregado de un conjunto de incidencias de la misma vía o zona. */
export function indiceDePuntos(puntos = [], ahora = Date.now()) {
  if (!puntos.length) {
    return {
      indice: null,
      estado: 'sin_datos',
      etiqueta: 'Sin datos',
      color: COLOR_SIN_DATOS,
      total: 0,
      activas: 0,
      resueltas: 0,
      peligrosas: 0,
      diasPromedio: 0,
      ultimaFecha: null
    };
  }
  const activas = puntos.filter((punto) => punto.estado !== 'resuelta');
  const resueltas = puntos.length - activas.length;
  const peligrosas = puntos.filter((punto) => punto.peligrosa === true).length;
  const dias = puntos.map((punto) => diasDe(punto, ahora));
  const diasPromedio = Math.round(dias.reduce((suma, valor) => suma + valor, 0) / dias.length);

  if (!activas.length) {
    return {
      indice: 0,
      estado: 'bueno',
      etiqueta: 'Bueno',
      color: colorDeIndice(0),
      total: puntos.length,
      activas: 0,
      resueltas,
      peligrosas,
      diasPromedio,
      ultimaFecha: puntos.map((p) => p.fecha).filter(Boolean).sort().at(-1) || null
    };
  }

  const promedio = activas.reduce((suma, punto) => suma + gravedadDePunto(punto, ahora), 0) / activas.length;
  // Más reportes en el mismo tramo indican un problema persistente, no casos aislados.
  const presion = Math.min(24, Math.log2(activas.length + 1) * 7);
  const indice = Math.round(Math.max(0, Math.min(100, promedio * 0.72 + presion)));
  const nivel = nivelDeIndice(indice);
  return {
    ...nivel,
    indice,
    total: puntos.length,
    activas: activas.length,
    resueltas,
    peligrosas,
    diasPromedio,
    ultimaFecha: puntos.map((p) => p.fecha).filter(Boolean).sort().at(-1) || null
  };
}

function caminoDePoligono(geometria) {
  if (!geometria) return [];
  const anillos =
    geometria.type === 'Polygon'
      ? geometria.coordinates
      : geometria.type === 'MultiPolygon'
        ? geometria.coordinates[0] || []
        : [];
  return (anillos[0] || []).map(([lng, lat]) => [lat, lng]);
}

/** Suma de gravedad por tramo: añadir incidencias nunca mejora su estado. */
export function indiceDeTramo(puntos = [], ahora = Date.now()) {
  const activas = puntos.filter((punto) => punto.estado !== 'resuelta');
  const peligrosasActivas = activas.filter((punto) => punto.peligrosa === true).length;
  const indice = puntos.length ? Math.min(100, activas.reduce((suma, punto) => {
    const dias = diasDe(punto, ahora);
    return suma + (dias >= 30 ? 35 : dias >= 15 ? 25 : 15) + (punto.peligrosa === true ? 45 : 0);
  }, 0)) : null;
  const nivel = indice === null
    ? { estado: 'sin_reportes', etiqueta: 'Sin reportes', color: COLOR_SIN_DATOS }
    : ESCALA_VIA.find((corte) => indice >= corte.desde);
  return {
    ...nivel, indice, total: puntos.length, activas: activas.length,
    resueltas: puntos.length - activas.length,
    peligrosas: puntos.filter((punto) => punto.peligrosa === true).length,
    peligrosasActivas,
    sinReportes: puntos.length === 0,
    incidenciaIds: puntos.map((punto) => punto.id).filter(Boolean),
    diasPromedio: puntos.length
      ? Math.round(puntos.reduce((total, punto) => total + diasDe(punto, ahora), 0) / puntos.length) : 0,
    ultimaFecha: puntos.map((punto) => punto.fecha).filter(Boolean).sort().at(-1) || null
  };
}

function segmentosDeVia(via, puntos, ahora) {
  const total = indiceDeTramo(puntos, ahora);
  const segmentos = via.componentes.flatMap((componente, indice) => {
    const locales = puntos.filter((punto) => punto.componente === indice);
    if (!componente.eje || !locales.length) {
      return [{ geometria: componente.geometria, componente: indice, ...indiceDeTramo(locales, ahora) }];
    }
    const buffer = bufferizarEje(componente.eje, via.anchoM, { paso: 40, maxMuestras: 10000 });
    if (!buffer?.segmentos?.length) {
      return [{ geometria: componente.geometria, componente: indice, ...indiceDeTramo(locales, ahora) }];
    }
    return buffer.segmentos.map((subtramo) => ({
      geometria: subtramo.geometria,
      componente: indice,
      ...indiceDeTramo(locales.filter((punto) => Math.abs(punto.avance - subtramo.avanceCentro) <= 150), ahora)
    }));
  });
  return { ...total, segmentos };
}

/**
 * Prepara la red real y asigna cada incidencia a la vialidad poligonal más
 * cercana. Ya no se generan líneas uniendo reportes.
 */
function tramosReales(vialidades, puntos, ahora) {
  const preparadas = vialidades
    .map((via) => {
      const geometriaCruda = normalizarGeometria(via.geometria);
      if (!geometriaCruda) return null;
      const ejeCrudo = normalizarGeometria(via.eje);
      const eje = ejeCrudo && esGeometriaLinea(ejeCrudo)
        ? ejeCrudo
        : esGeometriaLinea(geometriaCruda)
          ? geometriaCruda
          : null;
      const anchoM = Number(via.anchoM) || anchoPorTipo(via.tipo);
      const geometria = esGeometriaPoligono(geometriaCruda)
        ? geometriaCruda
        : bufferizarEje(eje, anchoM, { segmentos: false, soloVertices: true })?.geometria;
      if (!geometria) return null;
      const componentes = eje
        ? lineasDeGeometria(eje).map((coordinates) => {
            const linea = { type: 'LineString', coordinates };
            return { eje: linea, geometria: bufferizarEje(linea, anchoM, { segmentos: false, soloVertices: true })?.geometria };
          })
        : (geometria.type === 'MultiPolygon' ? geometria.coordinates : [geometria.coordinates])
          .map((coordinates) => ({ eje: null, geometria: { type: 'Polygon', coordinates } }));
      return {
        ...via, geometria, eje, anchoM, componentes,
        bbox: bboxDeGeometria(geometria), puntos: []
      };
    })
    .filter(Boolean);

  for (const punto of puntos) {
    let mejor = null;
    for (const via of preparadas) {
      if (punto.municipioId !== via.municipioId) continue;
      const [oeste, sur, este, norte] = via.bbox;
      const margenLat = 30 / 110540;
      const margenLng = 30 / (111320 * Math.max(0.01, Math.cos(Number(punto.lat) * Math.PI / 180)));
      if (punto.lng < oeste - margenLng || punto.lng > este + margenLng ||
          punto.lat < sur - margenLat || punto.lat > norte + margenLat) continue;
      const distancia = distanciaPuntoAGeometriaMetros(punto, via.geometria);
      if (distancia > 30) continue;
      const coincidencia = punto.viaClave && claveDeVia(punto.viaClave) === claveDeVia(via.clave)
        ? 2 : punto.viaNombre && claveDeVia(punto.viaNombre) === claveDeVia(via.nombre) ? 1 : 0;
      let posicion = { distancia: Infinity, avance: 0, componente: 0 };
      via.componentes.forEach((componente, indice) => {
        const candidata = componente.eje ? posicionEnLinea(punto, componente.eje)
          : { distancia: distanciaPuntoAGeometriaMetros(punto, componente.geometria), avance: 0 };
        if (candidata.distancia < posicion.distancia) posicion = { ...candidata, componente: indice };
      });
      if (!mejor || coincidencia > mejor.coincidencia ||
          (coincidencia === mejor.coincidencia && (posicion.distancia < mejor.posicion.distancia ||
            (posicion.distancia === mejor.posicion.distancia && String(via.id) < String(mejor.via.id))))) {
        mejor = { via, coincidencia, posicion };
      }
    }
    if (mejor) mejor.via.puntos.push({ ...punto, avance: mejor.posicion.avance, componente: mejor.posicion.componente });
  }

  return preparadas
    .map((via) => {
      const condicion = segmentosDeVia(via, via.puntos, ahora);
      const camino = via.eje
        ? lineasDeGeometria(via.eje)[0].map(([lng, lat]) => [lat, lng])
        : caminoDePoligono(via.geometria);
      const { puntos: _puntos, componentes: _componentes, ...resto } = via;
      return {
        ...resto,
        camino,
        ...condicion,
        incidenciaIds: via.puntos.map((punto) => punto.id).filter(Boolean),
        medicion: 'importada',
        fuente: via.fuente || 'geo'
      };
    })
    .sort((a, b) => (b.indice ?? -1) - (a.indice ?? -1));
}

/** Mapa de calor por zona/comunidad. */
function puntoMasCercano(puntos) {
  return puntos.length
    ? puntos.reduce((mejor, actual) => {
        const promedio = (p) => (Number(p.lat) + Number(p.lng)) / 2;
        return Math.abs(promedio(actual) - promedio(puntos[0])) <
          Math.abs(promedio(mejor) - promedio(puntos[0]))
          ? actual
          : mejor;
      }, puntos[0])
    : null;
}

function zonasDeCalor(puntos) {
  const grupos = new Map();
  for (const punto of puntos) {
    const clave = punto.zonaId || claveDeVia(punto.zonaNombre) || 'SIN-ZONA';
    if (!grupos.has(clave)) {
      grupos.set(clave, {
        zonaId: punto.zonaId || null,
        nombre: punto.zonaNombre || 'Zona sin asignar',
        puntos: []
      });
    }
    grupos.get(clave).puntos.push(punto);
  }
  return [...grupos.values()]
    .map((grupo) => {
      const nivel = indiceDePuntos(grupo.puntos);
      const centro = puntoMasCercano(grupo.puntos);
      return {
        zonaId: grupo.zonaId,
        nombre: grupo.nombre,
        centro: centro ? [Number(centro.lat), Number(centro.lng)] : null,
        ...nivel
      };
    })
    .sort((a, b) => (b.indice ?? -1) - (a.indice ?? -1));
}

/**
 * Datos de la capa de condición de vialidades.
 *
 * @param {Object} repositorio
 * @param {Object} usuario
 * @param {Object} filtros mismos filtros del mapa (`municipio`, `bbox`, «desde»…)
 */
export async function condicionVialidades(repositorio, usuario, filtros = {}) {
  const ahora = Date.now();
  const { puntos } = await mapa(repositorio, usuario, {
    ...filtros, bbox: null, cluster: false, sinLimite: true
  });

  const vialidades = filtros.municipioId
    ? await repositorio.listarVialidades({ municipioId: filtros.municipioId, sinLimite: true })
    : [];

  const vias = tramosReales(vialidades, puntos, ahora);
  const zonas = zonasDeCalor(puntos);
  const conReportes = vias.filter((via) => !via.sinReportes).length;
  const resumen = {
    totalIncidencias: puntos.length,
    noAsociadas: puntos.length - vias.reduce((total, via) => total + via.total, 0),
    vias: vias.length,
    conDatos: conReportes,
    conReportes,
    sinReportes: vias.length - conReportes,
    zonas: zonas.length,
    criticas: vias.filter((via) => via.estado === 'critico').length,
    sinDatos: vias.filter((via) => via.estado === 'sin_datos').length,
    redReal: vialidades.length > 0,
    sinRedReal: vialidades.length === 0
  };

  return {
    vias,
    zonas,
    resumen,
    calculadoEn: new Date(ahora).toISOString(),
    escala: ESCALA_VIA,
    colorSinDatos: COLOR_SIN_DATOS,
    redReal: vialidades.length > 0,
    sinRedReal: vialidades.length === 0,
    aviso:
      vialidades.length > 0
        ? null
        : 'No hay trazados de calles disponibles para este municipio.'
  };
}

/* ------------------------- administración de vialidades ------------------------- */

export const TIPOS_VIA = [
  { clave: 'calle', etiqueta: 'Calle' },
  { clave: 'avenida', etiqueta: 'Avenida' },
  { clave: 'camino_rural', etiqueta: 'Camino rural' },
  { clave: 'carretera_estatal', etiqueta: 'Carretera estatal' },
  { clave: 'carretera_federal', etiqueta: 'Carretera federal' },
  { clave: 'autopista', etiqueta: 'Autopista' },
  { clave: 'otra', etiqueta: 'Otra vialidad' }
];

export const FUENTES_VIA = [
  { clave: 'local', etiqueta: 'Dato local' },
  { clave: 'google_maps', etiqueta: 'Google Maps' },
  { clave: 'openstreetmap', etiqueta: 'OpenStreetMap' },
  { clave: 'geojson', etiqueta: 'GeoJSON importado' },
  { clave: 'manual', etiqueta: 'Captura manual' }
];

const CLAVES_TIPO = new Set(TIPOS_VIA.map((tipo) => tipo.clave));
const CLAVES_FUENTE = new Set(FUENTES_VIA.map((fuente) => fuente.clave));
const DIAS_DESACTUALIZADA = 180;

const texto = (valor, campo, { max = 160, requerido = false } = {}) => {
  const limpio = String(valor ?? '').trim();
  if (requerido && !limpio) {
    throw AppError.solicitudInvalida(`El campo ${campo} es obligatorio`);
  }
  if (limpio.length > max) {
    throw AppError.solicitudInvalida(`El campo ${campo} admite ${max} caracteres`);
  }
  return limpio;
};

function municipioDeVia(usuario, municipioId) {
  const id = texto(municipioId, 'municipio', { max: 64, requerido: true });
  if (!puedeVerMunicipio(usuario, id)) {
    throw AppError.prohibido('El municipio está fuera de tu alcance');
  }
  return id;
}

function enlaceGoogle(valor) {
  const enlace = texto(valor, 'enlace de Google Maps', { max: 500 });
  if (!enlace) return '';
  if (!/^https?:\/\//i.test(enlace)) {
    throw AppError.solicitudInvalida('El enlace de Google Maps debe empezar por http:// o https://');
  }
  return enlace;
}

function geometriaValidada(valor, campo = 'geometría') {
  let cruda = valor;
  if (typeof cruda === 'string') {
    try { cruda = JSON.parse(cruda); } catch { cruda = null; }
  }
  if (cruda?.type === 'Feature') cruda = cruda.geometry;
  const coordenadasValidas = (coordenadas) => {
    if (!Array.isArray(coordenadas) || !coordenadas.length) return false;
    if (Array.isArray(coordenadas[0])) return coordenadas.every(coordenadasValidas);
    const [lng, lat] = coordenadas;
    return coordenadas.length >= 2 && Number.isFinite(lng) && Number.isFinite(lat) &&
      Math.abs(lng) <= 180 && Math.abs(lat) <= 90;
  };
  const geometria = normalizarGeometria(cruda);
  if (!geometria || !coordenadasValidas(Array.isArray(cruda) ? cruda : cruda?.coordinates)) {
    throw AppError.solicitudInvalida(`La ${campo} debe contener coordenadas completas y dentro de rango`);
  }
  if (esGeometriaLinea(geometria) && lineasDeGeometria(geometria).some((linea) =>
    !linea.some(([lng, lat]) => lng !== linea[0][0] || lat !== linea[0][1])
  )) {
    throw AppError.solicitudInvalida('El tramo debe tener longitud mayor que cero');
  }
  return geometria;
}

function datosDeVia(usuario, datos = {}, { crear = false, actual = null } = {}) {
  const municipioId = municipioDeVia(usuario, datos.municipioId);
  const nombre = texto(datos.nombre, 'nombre', { max: 160, requerido: true });
  const tipo = CLAVES_TIPO.has(String(datos.tipo || '')) ? String(datos.tipo) : 'calle';
  const fuente = CLAVES_FUENTE.has(String(datos.fuente || '')) ? String(datos.fuente) : 'manual';
  const clave = texto(datos.clave, 'clave', { max: 160 }) || claveDeVia(nombre);
  const geometriaCruda = geometriaValidada(datos.geometria);
  const anchoVacio = datos.anchoM === null || datos.anchoM === undefined ||
    (typeof datos.anchoM === 'string' && !datos.anchoM.trim());
  const anchoM = anchoVacio ? anchoPorTipo(tipo) : Number(datos.anchoM);
  if ((!anchoVacio && !['number', 'string'].includes(typeof datos.anchoM)) ||
      !Number.isFinite(anchoM) || anchoM < 2 || anchoM > 60) {
    throw AppError.solicitudInvalida('El ancho de calzada debe estar entre 2 y 60 metros');
  }
  let eje = datos.eje == null ? null : geometriaValidada(datos.eje, 'geometría del eje');
  if (eje && !esGeometriaLinea(eje)) {
    throw AppError.solicitudInvalida('El eje debe ser una línea');
  }
  let geometria = geometriaCruda;
  let geometriaTipo = 'poligono';
  if (esGeometriaLinea(geometriaCruda)) {
    const buffer = bufferizarEje(geometriaCruda, anchoM, {
      segmentos: false,
      soloVertices: true
    });
    if (!buffer) throw AppError.solicitudInvalida('No se pudo generar el polígono de la vialidad');
    eje = geometriaCruda;
    geometria = buffer.geometria;
    geometriaTipo = 'poligono_generado';
  } else if (esGeometriaPoligono(geometriaCruda)) {
    eje = eje && esGeometriaLinea(eje) ? eje : null;
    geometriaTipo = geometriaCruda.type === 'MultiPolygon' ? 'multipoligono' : 'poligono';
    const conservaGenerada = actual?.geometriaTipo === 'poligono_generado' && eje &&
      JSON.stringify(geometriaCruda) === JSON.stringify(normalizarGeometria(actual.geometria)) &&
      JSON.stringify(eje) === JSON.stringify(normalizarGeometria(actual.eje));
    if (conservaGenerada) {
      geometriaTipo = 'poligono_generado';
      if (anchoM !== Number(actual.anchoM)) {
        const buffer = bufferizarEje(eje, anchoM, { segmentos: false, soloVertices: true });
        if (!buffer) throw AppError.solicitudInvalida('No se pudo generar el polígono de la vialidad');
        geometria = buffer.geometria;
      }
    }
  } else {
    throw AppError.solicitudInvalida('La vialidad debe ser una línea o un polígono');
  }
  const ahora = new Date().toISOString();
  return {
    municipioId,
    nombre,
    clave,
    tipo,
    fuente,
    geometria,
    eje,
    anchoM,
    bbox: bboxDeGeometria(geometria),
    geometriaTipo,
    osmId: texto(datos.osmId, 'osm_id', { max: 64 }) || null,
    googleMapsUrl: enlaceGoogle(datos.googleMapsUrl),
    notas: texto(datos.notas, 'notas', { max: 2000 }),
    ...(crear
      ? { verificadaEn: ahora, verificadaPor: usuario.username || usuario.nombre || null }
      : {}),
    actualizadoEn: ahora
  };
}

function estaDesactualizada(via, ahora = Date.now()) {
  if (!via.verificadaEn) return true;
  const fecha = new Date(via.verificadaEn).getTime();
  return !Number.isFinite(fecha) || ahora - fecha > DIAS_DESACTUALIZADA * 86400000;
}

/** Listado administrativo con la condición vial actual y el estado de revisión. */
export async function listarAdmin(repositorio, usuario, filtros = {}) {
  const municipioId = municipioDeVia(usuario, filtros.municipioId || filtros.municipio);
  const vialidades = await repositorio.listarVialidades({
    municipioId,
    tipo: CLAVES_TIPO.has(String(filtros.tipo || '')) ? filtros.tipo : null,
    fuente: CLAVES_FUENTE.has(String(filtros.fuente || '')) ? filtros.fuente : null,
    texto: filtros.texto || '',
    limite: 5000
  });
  const { vias } = await condicionVialidades(repositorio, usuario, { municipioId, limite: 5000 });
  const porId = new Map((vias || []).map((via) => [String(via.id), via]));
  const porClave = new Map((vias || []).map((via) => [via.clave, via]));
  const ahora = Date.now();
  let lista = vialidades.map((via) => {
    const condicion = porId.get(String(via.id)) || porClave.get(via.clave) || null;
    return {
      ...via,
      condicion: condicion
        ? {
            indice: condicion.indice,
            estado: condicion.estado,
            etiqueta: condicion.etiqueta,
            color: condicion.color,
            total: condicion.total,
            peligrosas: condicion.peligrosas,
            sinReportes: condicion.sinReportes === true
          }
        : null,
      desactualizada: estaDesactualizada(via, ahora),
      sinVerificar: !via.verificadaEn
    };
  });
  if (filtros.soloDesactualizadas === true || filtros.soloDesactualizadas === 'true') {
    lista = lista.filter((via) => via.desactualizada);
  }
  if (filtros.soloSinVerificar === true || filtros.soloSinVerificar === 'true') {
    lista = lista.filter((via) => via.sinVerificar);
  }
  const resumen = {
    total: lista.length,
    criticas: lista.filter((via) => via.condicion?.estado === 'critico').length,
    conDatos: lista.filter((via) => via.condicion).length,
    conReportes: lista.filter((via) => via.condicion && !via.condicion.sinReportes).length,
    sinReportes: lista.filter((via) => via.condicion?.sinReportes).length,
    sinVerificar: lista.filter((via) => via.sinVerificar).length,
    desactualizadas: lista.filter((via) => via.desactualizada).length,
    porTipo: TIPOS_VIA.map((tipo) => ({
      ...tipo,
      total: lista.filter((via) => via.tipo === tipo.clave).length
    })).filter((tipo) => tipo.total)
  };
  return {
    vialidades: lista,
    resumen,
    tipos: TIPOS_VIA,
    fuentes: FUENTES_VIA,
    diasDesactualizada: DIAS_DESACTUALIZADA,
    municipioId
  };
}

export async function crearAdmin(repositorio, usuario, datos = {}) {
  const via = datosDeVia(usuario, datos, { crear: true });
  return repositorio.crearVialidad({
    id: `via-${nuevoId()}`,
    ...via,
    activo: true
  });
}

export async function actualizarAdmin(repositorio, usuario, id, datos = {}) {
  const actual = await repositorio.vialidadPorId(id);
  if (!actual) throw AppError.noEncontrado('Vialidad no encontrada');
  municipioDeVia(usuario, actual.municipioId);
  const via = datosDeVia(usuario, { ...actual, ...datos }, { actual });
  return repositorio.actualizarVialidad(id, {
    ...via,
    verificadaEn: new Date().toISOString(),
    verificadaPor: usuario.username || usuario.nombre || null
  });
}

export async function verificarAdmin(repositorio, usuario, id) {
  const actual = await repositorio.vialidadPorId(id);
  if (!actual) throw AppError.noEncontrado('Vialidad no encontrada');
  municipioDeVia(usuario, actual.municipioId);
  return repositorio.actualizarVialidad(id, {
    verificadaEn: new Date().toISOString(),
    verificadaPor: usuario.username || usuario.nombre || null
  });
}

export async function eliminarAdmin(repositorio, usuario, id) {
  const actual = await repositorio.vialidadPorId(id);
  if (!actual) throw AppError.noEncontrado('Vialidad no encontrada');
  municipioDeVia(usuario, actual.municipioId);
  await repositorio.eliminarVialidad(id);
  return { id, activo: false };
}

/** Importa KML/GeoJSON y fusiona por osm_id/clave sin borrar datos manuales. */
export async function importarAdmin(repositorio, usuario, datos = {}) {
  const municipioId = municipioDeVia(usuario, datos.municipioId || datos.municipio);
  const contenido = datos.contenido || datos.geojson || datos.kml;
  const vias = viasDesdeContenido(contenido, { municipioId, limite: 5000 });
  if (!vias.length) {
    throw AppError.solicitudInvalida('No se encontraron trazados o polígonos en el archivo');
  }
  const fuente = CLAVES_FUENTE.has(String(datos.fuente || '')) ? datos.fuente : null;
  if (fuente) vias.forEach((via) => { via.fuente = fuente; });
  const resultado = await repositorio.sincronizarVialidades(municipioId, vias, {
    reemplazar: datos.reemplazar === true || datos.reemplazar === 'true'
  });
  return {
    municipioId,
    total: resultado.total,
    creadas: resultado.creadas,
    actualizadas: resultado.actualizadas,
    reemplazar: datos.reemplazar === true || datos.reemplazar === 'true',
    fuente: fuente || vias[0]?.fuente || 'geojson',
    vialidades: vias.length
  };
}

/** Importa la red vehicular real del municipio desde OpenStreetMap. */
export async function importarOsmAdmin(repositorio, usuario, datos = {}) {
  const municipioId = municipioDeVia(usuario, datos.municipioId || datos.municipio);
  const municipio = await repositorio.municipioPorId(municipioId);
  if (!municipio) throw AppError.noEncontrado('Municipio no encontrado');
  const vias = await importarDesdeOsm(municipio, {
    radio: datos.radio || 6000,
    limite: datos.limite || 5000
  });
  if (!vias.length) {
    throw AppError.solicitudInvalida('OpenStreetMap no devolvió vialidades para ese municipio');
  }
  const resultado = await repositorio.sincronizarVialidades(municipioId, vias, {
    reemplazar: datos.reemplazar === true || datos.reemplazar === 'true'
  });
  return {
    municipioId,
    total: resultado.total,
    creadas: resultado.creadas,
    actualizadas: resultado.actualizadas,
    fuente: 'openstreetmap',
    vialidades: vias.length,
    reemplazar: datos.reemplazar === true || datos.reemplazar === 'true'
  };
}
