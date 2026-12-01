import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { prepararEntorno, prepararBaseDeDatos } from './helpers/entorno.js';
import { Api, MUNICIPIO_MARAVATIO, PUNTO_MARAVATIO, incidenciaValida } from './helpers/api.js';

const entorno = prepararEntorno();
await prepararBaseDeDatos(entorno);
const { crearApp } = await import('../src/app.js');
const { obtenerRepositorio } = await import('../src/repositories/index.js');
const { indiceDeTramo } = await import('../src/services/vialidades.service.js');
const app = crearApp();
let admin, repo, modelo;
const { lat, lng } = PUNTO_MARAVATIO;
const eje = { type: 'LineString', coordinates: [[lng - 0.004, lat], [lng + 0.004, lat]] };
before(async () => {
  admin = await Api.admin(app);
  repo = await obtenerRepositorio();
  const creada = await admin.post('/api/incidencias', incidenciaValida());
  assert.equal(creada.status, 201, JSON.stringify(creada.body));
  modelo = await repo.incidenciaPorId(creada.body.incidencia.id);
});
beforeEach(async () => {
  await repo.borrarIncidencias();
  await repo.reemplazarVialidades(MUNICIPIO_MARAVATIO, []);
});
after(() => entorno.limpiar());

const reporte = (id, cambios = {}) => ({ ...modelo, id, folio: `CALLE-${id}`, lat, lng,
  viaNombre: '', viaClave: '', estado: 'reportada', peligrosa: false,
  fecha: new Date().toISOString(), ...cambios });
async function calle(nombre = 'Principal', geometria = eje) {
  const r = await admin.post('/api/admin/vialidades', { municipioId: MUNICIPIO_MARAVATIO,
    nombre, geometria, anchoM: 8 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.vialidad;
}
async function consultar(query = '') {
  const r = await admin.get(`/api/incidencias/vialidades?municipio=${MUNICIPIO_MARAVATIO}${query}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

test('cantidad, antigüedad y peligro producen colores fijos y monotónicos', () => {
  const reciente = { id: '1', estado: 'reportada', dias: 0 };
  assert.equal(indiceDeTramo([reciente]).color, '#eab308');
  assert.equal(indiceDeTramo(Array(4).fill(reciente)).estado, 'malo');
  assert.equal(indiceDeTramo(Array(5).fill(reciente)).estado, 'critico');
  assert.equal(indiceDeTramo([{ ...reciente, dias: 15 }]).indice, 25);
  assert.equal(indiceDeTramo([{ ...reciente, dias: 30 }]).indice, 35);
  assert.equal(indiceDeTramo([{ ...reciente, peligrosa: true }]).indice, 60);
  assert.equal(indiceDeTramo([{ ...reciente, peligrosa: true, dias: 30 }]).estado, 'critico');
  const puntos = [{ ...reciente, peligrosa: true }];
  for (let n = 0; n < 10; n++) {
    const antes = indiceDeTramo(puntos).indice;
    puntos.push(reciente);
    assert.ok(indiceDeTramo(puntos).indice >= antes);
  }
  assert.equal(indiceDeTramo([]).color, '#94a3b8');
  const resuelta = indiceDeTramo([{ ...reciente, peligrosa: true, estado: 'resuelta' }]);
  assert.equal(resuelta.color, '#16a34a');
  assert.equal(resuelta.peligrosasActivas, 0);
});

test('los filtros cambian los tramos; el bbox y el zoom no afectan el cálculo', async () => {
  await calle();
  await repo.insertarIncidencias([
    reporte('peligro', { titulo: 'Socavón', peligrosa: true }),
    reporte('resuelta', { titulo: 'Reparado', estado: 'resuelta' })
  ]);
  const normal = await consultar();
  const bbox = await consultar('&bbox=0,0,1,1&cluster=1');
  assert.deepEqual(bbox.vias, normal.vias);
  const rojo = normal.vias[0].segmentos.find((s) => s.activas);
  assert.equal(rojo.color, '#dc2626');
  assert.equal(rojo.peligrosasActivas, 1);
  assert.deepEqual(rojo.incidenciaIds.sort(), ['peligro', 'resuelta']);
  const resueltas = await consultar('&estado=resuelta');
  assert.equal(resueltas.vias[0].segmentos.find((s) => s.total).color, '#16a34a');
  const sinCoincidencias = await consultar('&texto=inexistente');
  assert.ok(sinCoincidencias.vias[0].segmentos.every((s) => s.color === '#94a3b8'));
  assert.ok(normal.calculadoEn);
  await repo.actualizarIncidencia('peligro', { ...reporte('peligro'), estado: 'resuelta', peligrosa: true });
  const cambio = await consultar();
  assert.equal(cambio.vias[0].segmentos.find((s) => s.total).color, '#16a34a');
});

test('calles paralelas y cruces se asignan por nombre o eje, sin duplicar reportes', async () => {
  const principal = await calle();
  const paralela = await calle('Paralela', { type: 'LineString', coordinates: [[lng - 0.004, lat + 0.00018], [lng + 0.004, lat + 0.00018]] });
  const cruce = await calle('Transversal', { type: 'LineString', coordinates: [[lng, lat - 0.004], [lng, lat + 0.004]] });
  await repo.insertarIncidencias([
    reporte('cercana', { lng: lng + 0.002 }),
    reporte('nombrada', { lng: lng + 0.002, viaNombre: 'PARALELA' }),
    reporte('cruce', { viaClave: cruce.clave }),
    reporte('lejos', { lng: lng + 0.02, viaNombre: 'Principal' })
  ]);
  const datos = await consultar();
  assert.deepEqual(datos.vias.find((v) => v.id === principal.id).incidenciaIds, ['cercana']);
  assert.deepEqual(datos.vias.find((v) => v.id === paralela.id).incidenciaIds, ['nombrada']);
  assert.deepEqual(datos.vias.find((v) => v.id === cruce.id).incidenciaIds, ['cruce']);
  assert.equal(datos.resumen.noAsociadas, 1);
  assert.equal(datos.vias.reduce((n, v) => n + v.total, 0), 3);
});

test('un reporte no colorea otra parte desconectada de una geometría múltiple', async () => {
  await calle('Discontinua', { type: 'MultiLineString', coordinates: [
    [[lng - 0.001, lat], [lng, lat]], [[lng + 0.002, lat], [lng + 0.003, lat]]
  ] });
  await repo.insertarIncidencias([reporte('extremo', { peligrosa: true })]);
  const datos = await consultar();
  const segmentos = datos.vias[0].segmentos;
  assert.ok(segmentos.some((s) => s.componente === 0 && s.color === '#dc2626'));
  assert.ok(segmentos.filter((s) => s.componente === 1).every((s) => s.color === '#94a3b8'));
});

test('calcula más de 5000 incidencias sin ampliar el límite público de marcadores', async () => {
  await calle();
  const puntos = Array.from({ length: 5001 }, (_, i) => reporte(`masiva-${i}`, {
    titulo: i === 5000 ? 'Última peligrosa' : 'Incidencia',
    estado: i === 5000 ? 'reportada' : 'resuelta',
    peligrosa: i === 5000,
    fecha: i === 5000 ? new Date(Date.now() - 86400000).toISOString() : new Date().toISOString()
  }));
  await repo.insertarIncidencias(puntos);
  const completa = await consultar();
  assert.equal(completa.resumen.totalIncidencias, 5001);
  assert.equal(completa.vias[0].total, 5001);
  assert.equal(completa.vias[0].peligrosasActivas, 1);
  assert.equal(completa.vias[0].estado, 'malo');
  const filtrada = await consultar('&texto=Última');
  assert.equal(filtrada.resumen.totalIncidencias, 1);
  const marcadores = await admin.get(`/api/incidencias/mapa?municipio=${MUNICIPIO_MARAVATIO}&limite=9000&sinLimite=true`);
  assert.equal(marcadores.body.puntos.length, 5000);
  const publica = await new Api(app).get(`/api/incidencias/vialidades?municipio=${MUNICIPIO_MARAVATIO}`);
  assert.equal(publica.status, 200, JSON.stringify(publica.body));
  assert.equal(publica.body.resumen.totalIncidencias, 5001);
});

test('visitantes sin cuenta consultan la red compartida sin revelar reportes ocultos', async () => {
  await calle();
  await repo.insertarIncidencias([
    reporte('publica'),
    reporte('oculta', { oculta: true, peligrosa: true })
  ]);
  const visitante = new Api(app);
  const anonimo = await Api.anonimo(app);
  const ciudadano = await Api.ciudadano(app);
  for (const cliente of [visitante, anonimo, ciudadano]) {
    const respuesta = await cliente.get(`/api/incidencias/vialidades?municipio=${MUNICIPIO_MARAVATIO}`);
    assert.equal(respuesta.status, 200, JSON.stringify(respuesta.body));
    assert.equal(respuesta.body.vias.length, 1);
    assert.deepEqual(respuesta.body.vias[0].incidenciaIds, ['publica']);
    assert.equal(respuesta.body.resumen.totalIncidencias, 1);
    assert.ok(respuesta.body.vias[0].segmentos.every(s => !s.incidenciaIds.includes('oculta')));
  }
  assert.equal((await visitante.get('/api/admin/vialidades')).status, 401);
  assert.equal((await anonimo.post('/api/admin/vialidades/importar-osm', {
    municipioId: MUNICIPIO_MARAVATIO
  })).status, 403);
});

test('una descarga de OSM y una importación quedan disponibles para todos desde el servidor', async (t) => {
  const descarga = t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    json: async () => ({ elements: [{
      type: 'way', id: 12345, tags: { name: 'Calle compartida OSM', highway: 'residential' },
      geometry: eje.coordinates.map(([lon, lat]) => ({ lon, lat }))
    }] })
  }));
  const resultado = await admin.post('/api/admin/vialidades/importar-osm', {
    municipioId: MUNICIPIO_MARAVATIO
  });
  assert.equal(resultado.status, 201, JSON.stringify(resultado.body));
  assert.equal(resultado.body.creadas, 1);
  const importada = await admin.post('/api/admin/vialidades/importar', {
    municipioId: MUNICIPIO_MARAVATIO,
    contenido: { type: 'Feature', properties: { name: 'Calle compartida GeoJSON' }, geometry: eje }
  });
  assert.equal(importada.status, 201, JSON.stringify(importada.body));
  const guardadas = await repo.listarVialidades({ municipioId: MUNICIPIO_MARAVATIO });
  assert.equal(guardadas.length, 2);
  const anonimo = await Api.anonimo(app);
  const ciudadano = await Api.ciudadano(app);
  for (const cliente of [new Api(app), anonimo, ciudadano, admin]) {
    const respuesta = await cliente.get(`/api/incidencias/vialidades?municipio=${MUNICIPIO_MARAVATIO}`);
    assert.equal(respuesta.status, 200, JSON.stringify(respuesta.body));
    assert.deepEqual(respuesta.body.vias.map(v => v.id).sort(), guardadas.map(v => v.id).sort());
    assert.ok(respuesta.body.vias.every(v => v.geometria));
  }
  assert.equal(descarga.mock.callCount(), 1, 'Las consultas reutilizan la red guardada');
});
