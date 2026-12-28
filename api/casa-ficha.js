// Vercel Serverless Function — POST /api/casa-ficha
// Ficha de cada casa: pasos del alta, mantenimiento, versión y acceso remoto.
// Acciones: "listar" | "marcar" | "datos" | "comprobar"
// "comprobar" solo LEE de cada casa (versión, última copia y si responde). No actualiza nada.
//
// Requiere: sql/10_ficha_casas.sql. Variables: SUPABASE_URL, SUPABASE_SERVICE_KEY

const SUPABASE_URL         = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

// Primera versión con el fallo crítico de diciembre de 2026 corregido
const VERSION_SEGURA = '2026.12.2';

const PASOS = ['papeles', 'acceso', 'copia', 'restauracion', 'usuario_cliente', 'soporte_2fa', 'claves_gestor', 'acta'];
const FASES = ['laboratorio', 'casa_ander', 'piloto', 'resto'];
const ORIGENES = new Set(['https://panel-gestion.domotekan.com', 'http://localhost:3000', 'http://localhost:5173']);
// El token de una casa solo se envía a una dirección nuestra
const URL_CASA = /^https:\/\/[a-z0-9-]+\.domotekan\.com$/;

const HDR = {
  apikey:         SUPABASE_SERVICE_KEY,
  Authorization:  `Bearer ${SUPABASE_SERVICE_KEY}`,
  Accept:         'application/json',
  'Content-Type': 'application/json',
};

class Fallo extends Error {
  constructor(status, mensaje, codigo) { super(mensaje); this.status = status; this.codigo = codigo; }
}

async function db(ruta, opciones = {}) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${ruta}`, {
    ...opciones,
    headers: { ...HDR, ...(opciones.headers || {}) },
    signal:  AbortSignal.timeout(8000),
  }).catch(() => null);
  if (!r) throw new Fallo(502, 'La base de datos no responde');
  const texto = await r.text();
  let datos = null;
  try { datos = texto ? JSON.parse(texto) : null; } catch (_) { /* sin JSON */ }
  if (r.ok) return datos;
  if (datos?.code === 'PGRST205' || datos?.code === '42P01')
    throw new Fallo(503, 'Falta activar las fichas en la base de datos (10_ficha_casas.sql)', 'falta_sql');
  if (datos?.code === '23514') throw new Fallo(409, 'El acta va la última: faltan pasos anteriores');
  console.error('[casa-ficha] base de datos:', r.status, datos?.code);
  throw new Fallo(500, 'Error en la base de datos');
}

async function identificar(token) {
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}` },
    signal:  AbortSignal.timeout(8000),
  }).catch(() => null);
  const email = r?.ok ? (await r.json().catch(() => ({}))).email : null;
  if (!email) throw new Fallo(401, 'Sesión expirada. Vuelve a entrar.');
  const [perfil] = await db(`usuarios?email=eq.${encodeURIComponent(email)}&select=rol,activo,empresa_id&limit=1`) || [];
  if (!perfil?.activo || !['superadmin', 'admin'].includes(perfil.rol))
    throw new Fallo(403, 'No tienes permiso para ver las fichas');
  if (perfil.rol === 'admin' && !perfil.empresa_id)
    throw new Fallo(403, 'Tu usuario no tiene empresa asignada');
  return { email, ...perfil };
}

// Un admin solo ve las casas de su empresa
function casasDe(usuario, campos, id) {
  const filtros = [`select=${campos}`, 'status=eq.active', 'order=client_name'];
  if (usuario.rol === 'admin') filtros.push(`empresa_id=eq.${encodeURIComponent(usuario.empresa_id)}`);
  if (id) filtros.push(`id=eq.${encodeURIComponent(id)}`);
  return db(`hardware_devices?${filtros.join('&')}`);
}

async function guardar(casaId, cambios) {
  // Primero se asegura la fila y luego se cambia solo lo pedido
  await db('casa_ficha?on_conflict=casa_id', {
    method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify({ casa_id: casaId }),
  });
  await db(`casa_ficha?casa_id=eq.${encodeURIComponent(casaId)}`, {
    method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(cambios),
  });
}

function apuntar(usuario, accion, recurso, detalle, ip) {
  return db('audit_log', {
    method: 'POST', headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ user_email: usuario.email, action: accion, resource: recurso, detail: detalle, ip }),
  });
}

async function leerCasa(url, token) {
  const pedir = (ruta, conToken) => fetch(url + ruta, {
    headers:  conToken ? { Authorization: `Bearer ${token}` } : {},
    redirect: 'error', // nunca reenviar el token a otra dirección
    signal:   AbortSignal.timeout(6000),
  }).then(async r => (r.ok ? await r.json() : null)).catch(() => null);

  const [web, config, nucleo, copia] = await Promise.all([
    pedir('/manifest.json', false),
    token ? pedir('/api/config', true) : null,
    token ? pedir('/api/states/update.home_assistant_core_update', true) : null,
    token ? pedir('/api/states/sensor.backup_last_successful_automatic_backup', true) : null,
  ]);
  const fechaCopia = copia?.state ? new Date(copia.state) : null;
  const leido = { acceso_remoto: !!(web || config), comprobado_en: new Date().toISOString() };
  // Si la casa no contesta se conserva lo último que se supo
  if (typeof config?.version === 'string') leido.ha_version = config.version.slice(0, 30);
  if (typeof nucleo?.attributes?.latest_version === 'string') leido.ha_ultima = nucleo.attributes.latest_version.slice(0, 30);
  if (fechaCopia && !isNaN(fechaCopia)) leido.ultima_copia = fechaCopia.toISOString();
  return leido;
}

function esAnterior(a, b) {
  const [x, y] = [a, b].map(v => String(v).split('.').map(n => parseInt(n, 10) || 0));
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
  return false;
}

async function listar(usuario) {
  const casas = await casasDe(usuario, 'id,hw_id,client_name,alias,ha_token');
  const ids = casas.map(c => c.id);
  const fichas = ids.length ? await db(`casa_ficha?casa_id=in.(${ids.join(',')})&select=*`) : await db('casa_ficha?select=casa_id&limit=1');
  const porCasa = Object.fromEntries(fichas.map(f => [f.casa_id, f]));
  return casas.map(c => {
    const f = porCasa[c.id] || {};
    return {
      id: c.id, hw_id: c.hw_id, nombre: c.alias || c.client_name || c.hw_id,
      puede_leer_version: !!c.ha_token, // el token nunca sale de aquí
      pasos: Object.fromEntries(PASOS.map(p => [p, f[`${p}_en`] || null])),
      mantenimiento_hasta: f.mantenimiento_hasta || null, fase: f.fase || 'resto',
      ha_version: f.ha_version || null, ha_ultima: f.ha_ultima || null,
      insegura: f.ha_version ? esAnterior(f.ha_version, VERSION_SEGURA) : null,
      ultima_copia: f.ultima_copia || null,
      acceso_remoto: f.acceso_remoto ?? null, comprobado_en: f.comprobado_en || null,
    };
  });
}

module.exports = async function handler(req, res) {
  const origen = req.headers.origin;
  if (origen && ORIGENES.has(origen)) {
    res.setHeader('Access-Control-Allow-Origin', origen);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST')    return res.status(405).json({ error: 'Método no permitido' });

  try {
    const { auth_token, action, casa_id, paso, hecho, fase, mantenimiento_hasta } = req.body || {};
    if (typeof auth_token !== 'string' || !auth_token) throw new Fallo(401, 'Falta la sesión');
    const usuario = await identificar(auth_token);
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || null;

    if (action === 'listar') return res.status(200).json({ casas: await listar(usuario) });

    if (action === 'comprobar') {
      const casas = await casasDe(usuario, 'id,hw_id,client_url,ha_token', casa_id);
      await apuntar(usuario, 'casas_comprobar', casa_id || 'todas', { casas: casas.length }, ip);
      const fallos = (await Promise.allSettled(casas.map(async c => {
        const url = (c.client_url || '').replace(/\/$/, '');
        if (!URL_CASA.test(url)) return;
        await guardar(c.id, await leerCasa(url, c.ha_token));
      }))).filter(r => r.status === 'rejected');
      if (fallos.length) throw fallos[0].reason;
      return res.status(200).json({ casas: await listar(usuario) });
    }

    if (action !== 'marcar' && action !== 'datos') throw new Fallo(400, 'Acción no válida');
    if (typeof casa_id !== 'string' || !casa_id) throw new Fallo(400, 'Falta la casa');
    const [casa] = await casasDe(usuario, 'id,hw_id', casa_id);
    if (!casa) throw new Fallo(404, 'Casa no encontrada');

    const cambios = {};
    if (action === 'marcar') {
      if (!PASOS.includes(paso) || typeof hecho !== 'boolean') throw new Fallo(400, 'Paso no válido');
      const actual = (await listar(usuario)).find(c => c.id === casa.id).pasos;
      if (paso === 'acta' && hecho && PASOS.some(p => p !== 'acta' && !actual[p]))
        throw new Fallo(409, 'El acta va la última: faltan pasos anteriores');
      if (paso !== 'acta' && !hecho && actual.acta)
        throw new Fallo(409, 'El acta ya está firmada. Quita primero el acta.');
      cambios[`${paso}_en`] = hecho ? new Date().toISOString() : null;
    } else {
      if (usuario.rol !== 'superadmin') throw new Fallo(403, 'Solo el superadmin puede cambiar esto');
      if (fase !== undefined) {
        if (!FASES.includes(fase)) throw new Fallo(400, 'Fase no válida');
        cambios.fase = fase;
      }
      if (mantenimiento_hasta !== undefined) {
        if (mantenimiento_hasta !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(mantenimiento_hasta) || isNaN(new Date(mantenimiento_hasta))))
          throw new Fallo(400, 'Fecha no válida');
        cambios.mantenimiento_hasta = mantenimiento_hasta;
      }
      if (!Object.keys(cambios).length) throw new Fallo(400, 'No hay nada que cambiar');
    }
    // Se apunta antes de cambiar: nunca hay un cambio sin apuntar
    await apuntar(usuario, `ficha_${action}`, casa.hw_id, cambios, ip);
    await guardar(casa.id, cambios);
    return res.status(200).json({ casas: await listar(usuario) });
  } catch (e) {
    if (!(e instanceof Fallo)) console.error('[casa-ficha]', e);
    return res.status(e.status || 500).json({ error: e instanceof Fallo ? e.message : 'Error interno', codigo: e.codigo });
  }
};
