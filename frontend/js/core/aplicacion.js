/**
 * Orquestación de la aplicación.
 *
 * Equivale al objeto `App` del monolito: carga los datos del backend, los deja
 * en el store, pinta las vistas y mantiene el refresco periódico de 60 s.
 */
import { store } from './store.js';
import { sesion } from './session.js';
import { cerrarTodosLosModales, modalAbierto } from './ui.js';
import { debounce } from './utils.js';
import { catalogosService } from '../services/catalogos.service.js';
import { tiposService } from '../services/tipos.service.js';
import { incidenciasService } from '../services/incidencias.service.js';
import { notificacionesService } from '../services/notificaciones.service.js';
import { moderacionService } from '../services/moderacion.service.js';
import { reportesConversacionService } from '../services/reportes-conversacion.service.js';
import { statsService } from '../services/stats.service.js';
import * as loginView from '../views/login.view.js';
import * as listaView from '../views/lista.view.js';
import * as formView from '../views/incidenciaForm.view.js';
import * as tiposView from '../views/tipos.view.js';
import * as adminView from '../views/admin.view.js';
import * as notifView from '../views/notificaciones.view.js';
import * as mapa from '../map/mapa.js';
import { actualizarEstadoCalles } from './estado-calles.js';

const INTERVALO_REFRESCO_MS = 60000;
let temporizador = null;
let estadoAntesVistaLimpia = null;

/**
 * Municipio con el que arranca la interfaz cuando la sesión guardada apunta a
 * uno que ya no existe en el catálogo. Espeja `MUNICIPIO_DEFAULT` del backend
 * (Maravatío, clave geoestadística 16050).
 */
const MUNICIPIO_POR_DEFECTO = '16050';

/* ------------------------------ sesión ------------------------------ */

/** Prepara toda la interfaz tras un login correcto. */
export async function arrancar({ usuario, municipioActivo }) {
  store.actualizar({ usuario, municipioActivo, municipio: municipioActivo }, 'sesion');
  loginView.mostrarApp({ usuario, municipioActivo });

  const [catalogos, tipos, municipios] = await Promise.all([
    catalogosService.catalogos(),
    tiposService.listar(),
    catalogosService.municipios()
  ]);

  store.actualizar(
    {
      catalogos: catalogos,
      tipos: tipos.tipos,
      municipios: municipios.municipios,
      estados: municipios.estados || [],
      // V2.11: territorio que esta sesión puede elegir. `estados` sigue
      // siendo el catálogo nacional (dato público); `alcance` es el recorte.
      alcance: municipios.alcance || null
    },
    'catalogos'
  );
  tiposView.renderIconPickers(catalogos.iconos);
  formView.renderSelectTipos(tipos.tipos);
  adminView.renderTipos(tipos.tipos, {
    puedeEliminar: sesion.puede('eliminar_tipos') && sesion.puedeEscribir()
  });
  adminView.renderMunicipios(municipios.municipios, municipioActivo?.id);

  // El listado llega sin polígonos: el del municipio activo se pide aparte para
  // poder dibujar el límite y la máscara del mapa. Si la sesión guardada apunta
  // a un municipio que ya no existe, se usa el que propuso el servidor.
  const activo =
    (await municipioCompleto(municipioActivo)) ||
    (await municipioCompleto(municipios.municipios.find((m) => m.id === MUNICIPIO_POR_DEFECTO))) ||
    null;
  // El del listado (y el que devuelve /auth/me) llega sin polígono y la
  // geocerca del cliente lo necesita para validar el punto del reporte: se
  // guarda el municipio completo en el estado y en la sesión.
  if (activo) {
    store.actualizar({ municipioActivo: activo, municipio: activo }, 'municipio');
    sesion.actualizarMunicipio(activo);
  }
  loginView.renderMunicipios(municipios.municipios, activo?.id);

  montarMapa(activo);
  // Al mover o hacer zoom solo se recargan los puntos visibles; el listado se
  // queda como está para no rehacer toda la interfaz.
  mapa.alMover(
    debounce(() => {
      if (document.hidden) return;
      recargarIncidencias({ soloMapa: true }).catch(() => {
        /* el refresco del mapa no debe interrumpir al usuario */
      });
    }, 450)
  );
  // Las zonas (polígonos de localidades) se cargan bajo demanda al activarlas.
  await Promise.all([cargarColindantes(activo?.id), recargarIncidencias()]);
  await recargarNotificaciones();

  if (sesion.esEmpleado()) {
    await cargarEstadisticas();
  }

  iniciarTemporizador();
}

export function detener() {
  detenerTemporizador();
  cerrarTodosLosModales();
  store.limpiarDatos();
}

/**
 * Muestra u oculta el panel lateral.
 * Después hay que avisar a Leaflet: el mapa mide su contenedor solo al crearse
 * y, si el panel cambia de tamaño, queda una franja en blanco hasta que se
 * recalcula (lo que hacía `Sidebar.toggle` en la versión nueva del monolito).
 */
export function alternarSidebar(abrir) {
  if (estadoAntesVistaLimpia) {
    if (abrir === false) return false;
    alternarVistaLimpia(false);
    abrir = true;
  }
  const abierto = loginView.alternarSidebar(abrir);
  // La transición del panel dura 250 ms: se recalcula al terminar para evitar
  // la franja en blanco de Leaflet.
  mapa.invalidarTamano();
  window.setTimeout(() => mapa.invalidarTamano(), 280);
  return abierto;
}

/** Simplifica los controles y conserva la vista anterior para recuperarla. */
export function alternarVistaLimpia(activar = !estadoAntesVistaLimpia) {
  const app = document.getElementById('app');
  const sidebar = document.getElementById('sidebar');
  const boton = document.getElementById('btnVistaLimpia');
  if (!app || !sidebar || activar === !!estadoAntesVistaLimpia) return;

  if (activar) {
    estadoAntesVistaLimpia = {
      sidebarAbierto: !sidebar.classList.contains('collapsed'),
      capa: mapa.capaBaseActual()
    };
    loginView.alternarSidebar(false);
    app.classList.add('vista-limpia');
    mapa.cambiarCapaBase('satelite');
  } else {
    const anterior = estadoAntesVistaLimpia;
    estadoAntesVistaLimpia = null;
    app.classList.remove('vista-limpia');
    loginView.alternarSidebar(anterior.sidebarAbierto);
    mapa.cambiarCapaBase(anterior.capa);
  }

  const etiqueta = activar ? 'Salir de vista limpia' : 'Vista limpia';
  boton?.setAttribute('aria-pressed', String(activar));
  boton?.setAttribute('aria-label', etiqueta);
  boton?.setAttribute('title', etiqueta);
  const icono = boton?.querySelector('i');
  if (icono) icono.className = `bi bi-arrows-angle-${activar ? 'contract' : 'expand'}`;
  boton?.focus({ preventScroll: true });
  mapa.invalidarTamano();
  window.setTimeout(() => mapa.invalidarTamano(), 280);
}

/** Cierra el drawer (útil al navegar en móvil). */
export function cerrarSidebar() {
  if (window.matchMedia('(max-width: 768px)').matches) {
    return alternarSidebar(false);
  }
  return false;
}

/* ------------------------------- mapa ------------------------------- */

export function montarMapa(municipio) {
  if (!municipio) return;
  mapa.inicializar(municipio);
  mapa.centrarMunicipio(municipio);
}

export async function cargarZonas(municipioId) {
  if (!municipioId) return;
  const { zonas } = await catalogosService.zonas(municipioId);
  store.actualizar({ zonas }, 'zonas');
  mapa.dibujarZonas(zonas);
  listaView.renderizarFiltros({
    tipos: store.estado.tipos,
    zonas,
    filtros: store.estado.filtros
  });
  adminView.renderZonas(
    zonas.map((z) => ({ ...z, reportes: 0, pendientes: 0, resueltas: 0 }))
  );
}

/* ------------------------------ datos ------------------------------- */

/**
 * Botones para saltar a los municipios que tocan las fronteras del activo.
 * El funcionario está atado a su municipio, así que no se le ofrecen.
 */
export async function cargarColindantes(municipioId) {
  const puedeCambiar = !sesion.esEmpleado() || sesion.esAdmin();
  if (!municipioId || !puedeCambiar) {
    loginView.renderColindantes([], { visible: false });
    return [];
  }

  try {
    const { colindantes } = await catalogosService.colindantes(municipioId);
    store.actualizar({ colindantes }, 'colindantes');
    loginView.renderColindantes(colindantes, { visible: true });
    return colindantes;
  } catch {
    // Es un atajo, no un dato esencial: si falla, el municipio sigue viéndose
    // y el bloque simplemente no aparece.
    loginView.renderColindantes([], { visible: false });
    return [];
  }
}

let consultaMapaActual = 0;

export async function recargarIncidencias({ soloMapa = false } = {}) {
  const consulta = ++consultaMapaActual;
  const filtros = { ...store.estado.filtros, municipio: store.estado.municipioActivo?.id };
  const firma = JSON.stringify(filtros);
  const filtrosVigentes = () => firma === JSON.stringify({
    ...store.estado.filtros, municipio: store.estado.municipioActivo?.id
  });
  // El movimiento del mapa no cambia el estado de las calles; los filtros y
  // las recargas tras escrituras sí. Un fallo queda señalado en su leyenda.
  const calles = soloMapa ? Promise.resolve() : actualizarEstadoCalles().catch(() => {});

  const consultaMapa = incidenciasService.mapa({
    ...filtros,
    bbox: mapa.bboxActual(),
    cluster: true,
    limite: 4000
  });

  if (soloMapa) {
    const datosMapa = await consultaMapa;
    if (consulta === consultaMapaActual && filtrosVigentes()) {
      mapa.refrescarPuntos(datosMapa.puntos, store.estado.tipos);
    }
    return store.estado.incidencias;
  }

  const [{ incidencias }, datosMapa] = await Promise.all([
    incidenciasService.listar(filtros),
    consultaMapa,
    calles
  ]);

  if (!filtrosVigentes()) return store.estado.incidencias;
  store.actualizar({ incidencias }, 'incidencias');
  listaView.renderizar(incidencias, {
    tipos: store.estado.tipos,
    // Ciudadano y anónimo comparten el estado vacío: ambos ven todo el
    // municipio, pero solo editan lo suyo.
    esCiudadano: !sesion.esEmpleado()
  });
  if (consulta === consultaMapaActual) mapa.refrescarPuntos(datosMapa.puntos, store.estado.tipos);
  return incidencias;
}

export async function recargarNotificaciones() {
  const { notificaciones } = await notificacionesService.listar();
  store.actualizar({ notificaciones }, 'notificaciones');
  notifView.renderizarBadge(notificaciones);
  if (notifView.panelVisible()) notifView.renderizarPanel(notificaciones);
  return notificaciones;
}

export async function cargarTipos() {
  const { tipos } = await tiposService.listar();
  store.actualizar({ tipos }, 'tipos');
  tiposView.renderIconPickers(store.estado.catalogos.iconos);
  formView.renderSelectTipos(tipos);
  listaView.renderizarFiltros({
    tipos,
    zonas: store.estado.zonas,
    filtros: store.estado.filtros
  });
  adminView.renderTipos(tipos, {
    puedeEliminar: sesion.puede('eliminar_tipos') && sesion.puedeEscribir()
  });
  return tipos;
}

export async function cargarEstadisticas(filtros = null) {
  // Sin filtros explícitos se usa el municipio activo, como antes. El panel
  // puede enviar varios municipios o estados para comparar.
  const activo = store.estado.municipioActivo?.id;
  const consulta = filtros || (activo ? { municipios: [activo] } : {});
  const [panel, informes] = await Promise.all([
    statsService.panel(consulta),
    statsService.informes(consulta)
  ]);
  store.actualizar({ estadisticas: { panel, informes } }, 'estadisticas');
  adminView.renderStats(panel);
  // El bloque destacado y la tabla se pintan juntos: la marca de peligro
  // afecta a los dos.
  adminView.renderPeligrosas(store.estado.incidencias, { tipos: store.estado.tipos });
  adminView.renderTablaIncidencias(store.estado.incidencias, {
    tipos: store.estado.tipos,
    esAdmin: sesion.esAdmin(),
    busqueda: store.estado.busquedaAdmin,
    soloPeligrosas: store.estado.soloPeligrosas
  });
  return { panel, informes };
}

export async function cargarResumenZonas(municipioId) {
  const { zonas } = await catalogosService.resumenZonas(municipioId);
  adminView.renderZonas(zonas);
  return zonas;
}

/**
 * Carga la pestaña de moderación: cola de denuncias, contadores y sanciones.
 * Es del personal; si un ciudadano la pidiera, el backend responde 403.
 */
export async function cargarModeracion() {
  const municipioId = store.estado.municipioActivo?.id || null;
  const [cola, resumen, cuentas] = await Promise.all([
    moderacionService.cola({ estado: 'pendiente', municipio: municipioId }),
    moderacionService.resumen(municipioId),
    moderacionService.sanciones()
  ]);

  store.actualizar(
    {
      denuncias: cola.denuncias,
      gruposDenuncia: cola.grupos,
      resumenModeracion: resumen.resumen,
      sanciones: cuentas.cuentas
    },
    'moderacion'
  );

  adminView.renderModeracion({
    grupos: cola.grupos,
    resumen: resumen.resumen,
    sanciones: cuentas.cuentas,
    // Las publicaciones ocultas ya vienen en el listado del personal.
    ocultas: store.estado.incidencias.filter((i) => i.oculta === true),
    tipos: store.estado.tipos,
    motivos: store.estado.catalogos.motivosDenuncia || {},
    puedeEliminar: sesion.puede('moderar')
  });

  return { cola, resumen, cuentas };
}

/**
 * Reportes de conversación: los ve quien tiene `ver_moderacion` y los resuelve
 * quien tiene `moderar`.
 */
export async function cargarReportesConversacion() {
  if (!sesion.puede('ver_moderacion')) return [];
  const { reportes } = await reportesConversacionService.listar({ limite: 200 });
  store.actualizar({ reportesConversacion: reportes }, 'reportesConversacion');
  adminView.renderReportesConversacion(reportes, {
    puedeResolver: sesion.puede('moderar')
  });
  return reportes;
}

export async function cargarUsuarios(tipo = 'personal') {
  const { usuarios } = await catalogosService.usuarios(tipo);
  store.actualizar({ usuarios }, 'usuarios');
  adminView.renderUsuarios(usuarios, store.estado.municipios || [], {
    esAdmin: sesion.esAdmin(),
    puedeCrear: sesion.esAlgunaAdmin() && sesion.puede('crear_usuarios'),
    puedeEditar: sesion.puede('editar_usuarios'),
    puedeEliminar: sesion.esAlgunaAdmin() && sesion.puede('eliminar_usuarios'),
    puedeRevelar: sesion.puede('revelar_password_usuarios'),
    puedeSolicitarBaja:
      !sesion.esAlgunaAdmin() &&
      (sesion.puede('editar_usuarios') || sesion.puede('eliminar_usuarios')),
    puedeSolicitarPassword:
      !sesion.esAlgunaAdmin() &&
      (sesion.puede('editar_usuarios') || sesion.puede('gestionar_usuarios')),
    puedeReactivar: sesion.esAlgunaAdmin() && sesion.puede('editar_usuarios'),
    puedeSolicitarAlta: !sesion.esAlgunaAdmin() && sesion.puede('crear_usuarios'),
    puedeGestionarClaves: sesion.esAlgunaAdmin() && sesion.puede('editar_usuarios'),
    usuarioActualId: sesion.usuario?.id || null,
    tipo
  });
  return usuarios;
}

/**
 * Alta o edición de una cuenta del personal.
 * `id` nulo = alta; con id = parche (la contraseña solo viaja si se escribió).
 * Devuelve `{ usuario, clave }`: `clave` viene cuando el panel pidió generar una
 * clave de acceso para esa cuenta.
 */
export async function guardarUsuario(id, datos) {
  const respuesta = id
    ? await catalogosService.actualizarUsuario(id, datos)
    : await catalogosService.crearUsuario(datos);
  await cargarUsuarios();
  return respuesta;
}

/** Baja lógica de una cuenta del personal. */
export async function eliminarUsuario(id) {
  const respuesta = await catalogosService.eliminarUsuario(id);
  await cargarUsuarios();
  return respuesta;
}

/* --------------------------- temporizador --------------------------- */

/** Refresco periódico silencioso (paridad con el setInterval de 60 s). */
function iniciarTemporizador() {
  detenerTemporizador();
  temporizador = setInterval(async () => {
    // No molestar mientras el usuario trabaja en un modal o la pestaña está oculta.
    if (document.hidden || modalAbierto('modalDetalle') || modalAbierto('modalIncidencia')) return;
    if (document.querySelector('.modal-overlay.show')) return;
    try {
      await recargarIncidencias();
      await recargarNotificaciones();
    } catch {
      /* el refresco silencioso no debe interrumpir al usuario */
    }
  }, INTERVALO_REFRESCO_MS);
}

function detenerTemporizador() {
  if (temporizador) clearInterval(temporizador);
  temporizador = null;
}

/**
 * Municipio con su contorno. El listado llega sin polígonos (113 municipios
 * con sus límites suman más de un megabyte), así que se pide el detalle.
 * Si el municipio guardado en la sesión ya no existe (catálogo anterior) se
 * devuelve null para que quien llame use el municipio por defecto.
 */
async function municipioCompleto(municipio) {
  if (!municipio) return null;
  const enCatalogo = (id) => (store.estado.municipios || []).some((m) => m.id === id);
  if (municipio.poligono && !store.estado.municipios?.length) return municipio;
  if (municipio.poligono && enCatalogo(municipio.id)) return municipio;
  try {
    const { municipio: detalle } = await catalogosService.municipio(municipio.id);
    return detalle || null;
  } catch {
    return null;
  }
}

/**
 * Cambia el municipio activo desde el selector público.
 * Cualquiera puede hacerlo (el ciudadano anónimo y el admin); un funcionario
 * está atado al suyo, así que el servidor ignorará el cambio.
 */
export async function cambiarMunicipio(municipioId) {
  const actual = store.estado.municipioActivo;
  if (!municipioId || municipioId === actual?.id) return actual;

  const { municipio: detalle } = await catalogosService.municipio(municipioId);
  if (!detalle) return actual;

  await aplicarMunicipio(detalle);
  return detalle;
}

/** Aplica un nuevo municipio activo (selector público o panel de admin). */
export async function aplicarMunicipio(municipio) {
  const completo = await municipioCompleto(municipio);
  if (!completo) return;

  store.actualizar({ municipioActivo: completo, municipio: completo }, 'municipio');
  // El filtro de comunidades es del municipio anterior: se reinicia.
  store.actualizar({ filtros: { ...store.estado.filtros, zona: 'todos' } }, 'filtros');

  loginView.actualizarMunicipioTitulo(completo);
  loginView.renderMunicipios(store.estado.municipios || [], completo.id);
  sesion.actualizarMunicipio(completo);
  adminView.renderMunicipios(store.estado.municipios || [], completo.id);

  mapa.reiniciarMunicipio(completo);
  // Refresca el estado del mapa descargado del municipio (sin bloquear el cambio).
  import('./controllers/incidencias.controller.js')
    .then((modulo) => modulo.actualizarEstadoMapaOffline?.())
    .catch(() => {});
  await Promise.all([cargarZonas(completo.id), cargarColindantes(completo.id), recargarIncidencias()]);
  if (sesion.esEmpleado()) await cargarEstadisticas();
}
