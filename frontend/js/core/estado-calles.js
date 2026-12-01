/** Consulta única para la vista de calles, con los mismos filtros del mapa. */
import { store } from './store.js';
import { incidenciasService } from '../services/incidencias.service.js';
import * as capa from '../map/vialidades.js';

let consultaActual = 0;
const filtrosActuales = () => ({ ...store.estado.filtros, municipio: store.estado.municipioActivo?.id });

export function cancelarConsultaCalles() {
  consultaActual += 1;
}

export async function actualizarEstadoCalles({ forzar = false } = {}) {
  if (!forzar && !capa.estaVisible()) return null;
  const consulta = ++consultaActual;
  const filtros = filtrosActuales();
  if (!filtros.municipio) return null;
  const revision = capa.revisionActual();
  const firma = JSON.stringify(filtros);
  const vigente = () => consulta === consultaActual && revision === capa.revisionActual() &&
    firma === JSON.stringify(filtrosActuales());
  if (capa.estaVisible()) capa.mostrarEstado('Actualizando estado de calles…');
  try {
    const datos = await incidenciasService.vialidades(filtros);
    if (!vigente()) return null;
    capa.dibujar(datos);
    return datos;
  } catch (error) {
    if (!vigente()) return null;
    if (capa.estaVisible()) capa.mostrarEstado('No se pudo actualizar el estado de calles. La información no está vigente.', { error: true });
    throw error;
  }
}
