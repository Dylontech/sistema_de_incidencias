import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { store } from '../../frontend/js/core/store.js';
import { incidenciasService } from '../../frontend/js/services/incidencias.service.js';
import * as capa from '../../frontend/js/map/vialidades.js';
import { actualizarEstadoCalles } from '../../frontend/js/core/estado-calles.js';

let leyenda;
const capas = new Set();
const grupo = { clearLayers() {}, addTo(mapa) { capas.add(this); }, addLayer() {} };
globalThis.L = { layerGroup: () => grupo };
capa.inicializar({ hasLayer: (c) => capas.has(c), removeLayer: (c) => capas.delete(c) });
beforeEach(() => {
  leyenda = { innerHTML: '', querySelectorAll: () => [] };
  globalThis.document = { getElementById: (id) => id === 'legendVialidades' ? leyenda : null };
  store.estado.municipioActivo = { id: '16050' };
  store.estado.filtros = { tipo: 'todos', estado: 'todos', texto: '' };
  capa.limpiar();
});
const datos = (total) => ({ vias: [], resumen: { vias: total }, calculadoEn: new Date().toISOString() });
function diferida() {
  let resolver, rechazar;
  const promesa = new Promise((res, rej) => { resolver = res; rechazar = rej; });
  return { promesa, resolver, rechazar };
}

test('consulta los mismos filtros y no solicita datos cuando la vista está apagada', async (t) => {
  const consulta = t.mock.method(incidenciasService, 'vialidades', async () => datos(1));
  await actualizarEstadoCalles();
  assert.equal(consulta.mock.callCount(), 0);
  capa.alternar();
  store.estado.filtros = { estado: 'reportada', tipo: 'bache', texto: 'cruce', color: 'rojo', zona: 'zona1' };
  await actualizarEstadoCalles();
  assert.deepEqual(consulta.mock.calls[0].arguments[0], { ...store.estado.filtros, municipio: '16050' });
  assert.match(leyenda.innerHTML, /Calculado:/);
});

test('una respuesta antigua no sobrescribe el último filtro', async (t) => {
  capa.alternar();
  const antigua = diferida();
  const reciente = diferida();
  let n = 0;
  t.mock.method(incidenciasService, 'vialidades', () => ++n === 1 ? antigua.promesa : reciente.promesa);
  const primera = actualizarEstadoCalles();
  store.estado.filtros.texto = 'nuevo';
  const segunda = actualizarEstadoCalles();
  reciente.resolver(datos(3));
  await segunda;
  antigua.resolver(datos(1));
  assert.equal(await primera, null);
  assert.match(leyenda.innerHTML, /3 vialidad/);
  assert.doesNotMatch(leyenda.innerHTML, /1 vialidad/);
});

test('apagar y volver a encender o cambiar de municipio descarta respuestas pendientes', async (t) => {
  capa.alternar();
  const pendiente = diferida();
  t.mock.method(incidenciasService, 'vialidades', () => pendiente.promesa);
  const consulta = actualizarEstadoCalles();
  capa.alternar();
  capa.alternar();
  pendiente.resolver(datos(99));
  assert.equal(await consulta, null);
  assert.doesNotMatch(leyenda.innerHTML, /99 vialidad/);
  const otra = diferida();
  t.mock.method(incidenciasService, 'vialidades', () => otra.promesa);
  const cambio = actualizarEstadoCalles();
  store.estado.municipioActivo = { id: 'otro' };
  capa.limpiar();
  otra.resolver(datos(88));
  assert.equal(await cambio, null);
  assert.equal(leyenda.hidden, true);
});

test('un fallo retira los colores anteriores y ofrece reintento con información no vigente', async (t) => {
  capa.alternar();
  let intentos = 0;
  t.mock.method(incidenciasService, 'vialidades', async () => {
    if (++intentos === 1) throw new Error('Sin conexión');
    return datos(2);
  });
  await assert.rejects(actualizarEstadoCalles(), /Sin conexión/);
  assert.match(leyenda.innerHTML, /no está vigente/);
  assert.match(leyenda.innerHTML, /mapa:callesRecargar/);
  await actualizarEstadoCalles();
  assert.match(leyenda.innerHTML, /2 vialidad/);
  assert.doesNotMatch(leyenda.innerHTML, /no está vigente/);
});
