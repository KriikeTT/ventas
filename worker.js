/*
  Worker "ventas-luxury": guarda las ventas diarias de las vendedoras en Cloudflare D1.
  Configuración en Cloudflare (Workers → ventas-luxury → Settings):
    - Binding D1:  DB  → base "ventas"
    - Secrets:     ADMIN_KEY, PIN_NAYE, PIN_BRI   (una vendedora nueva = otro secret PIN_<NOMBRE>)
    - Variable:    ORIGENES = https://ventas.luxuryskincars.com,https://kriikett.github.io
  La tabla se crea sola en la primera petición.
*/
const VENDEDORAS = ["Naye", "Bri"];
const MODOS = ["preventa", "cerrada"];   // tipo de venta de cada producto

const SQL_TABLA = `CREATE TABLE IF NOT EXISTS ventas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL, fecha TEXT NOT NULL, vendedora TEXT NOT NULL,
  tipo TEXT NOT NULL, cliente TEXT NOT NULL, clave TEXT NOT NULL,
  items TEXT NOT NULL, pisos INTEGER NOT NULL,
  estado TEXT NOT NULL, nota TEXT, revisado TEXT, descuento REAL NOT NULL DEFAULT 0)`;
// Para tablas creadas antes de existir la columna descuento (si ya existe, da error y se ignora)
const SQL_COL_DESCUENTO = "ALTER TABLE ventas ADD COLUMN descuento REAL NOT NULL DEFAULT 0";
// Flujo de anulación (solo agrega columnas; no toca las ventas registradas):
//   anul_estado: null | solicitada (admin pidió anular, espera a la vendedora) | aceptada (vendedora conforme → anulada)
//                | reclamada (vendedora no conforme, espera al admin) | procede (reclamo aceptado → la venta sigue)
//                | no_procede (reclamo rechazado → anulada, sin lugar a reclamo)
//   anul_visto:  0 mientras la vendedora no haya visto el resultado (procede / no_procede)
const SQL_COLS_ANUL = [
  "ALTER TABLE ventas ADD COLUMN anul_estado TEXT",
  "ALTER TABLE ventas ADD COLUMN anul_motivo TEXT",
  "ALTER TABLE ventas ADD COLUMN anul_reclamo TEXT",
  "ALTER TABLE ventas ADD COLUMN anul_respuesta TEXT",
  "ALTER TABLE ventas ADD COLUMN anul_ts TEXT",
  "ALTER TABLE ventas ADD COLUMN anul_visto INTEGER NOT NULL DEFAULT 1",
];
const SQL_INDICE_ANUL = "CREATE INDEX IF NOT EXISTS ventas_anul ON ventas(anul_estado, vendedora)";
// Ventas que no cuentan para "cliente ya registrado"
const NO_VIGENTE = "('rechazada','anulada')";
const SQL_INDICE = "CREATE INDEX IF NOT EXISTS ventas_clave ON ventas(clave)";
// Índices para que "ventas de hoy", el panel y los pendientes no lean toda la tabla (límite de lecturas diarias)
const SQL_INDICE_FECHA = "CREATE INDEX IF NOT EXISTS ventas_fecha ON ventas(fecha, vendedora)";
const SQL_INDICE_ESTADO = "CREATE INDEX IF NOT EXISTS ventas_estado ON ventas(estado)";
// Asistencia: un registro por vendedora y día. La hora la pone el servidor y no se puede modificar.
const SQL_ASISTENCIA = `CREATE TABLE IF NOT EXISTS asistencia (
  id INTEGER PRIMARY KEY AUTOINCREMENT, vendedora TEXT NOT NULL, fecha TEXT NOT NULL,
  entrada TEXT NOT NULL, salida TEXT, UNIQUE(vendedora, fecha))`;
// Break (refrigerio): no es pagado. Uno por día; se descuenta el tiempo real tomado, sea menos o más de una hora.
const SQL_COLS_BREAK = ["ALTER TABLE asistencia ADD COLUMN break_ini TEXT", "ALTER TABLE asistencia ADD COLUMN break_fin TEXT"];
const COLS_ASIS = "fecha, entrada, salida, break_ini, break_fin";
const minBreak = r => r.break_ini && r.break_fin ? (new Date(r.break_fin) - new Date(r.break_ini)) / 6e4 : 0;
// Cierre de preventas: un registro por producto (idx = posición en items). No modifica la venta registrada.
// La preventa se cuenta (monto, contadores y comisión) recién el día del cierre.
const SQL_CIERRES = `CREATE TABLE IF NOT EXISTS cierres (
  venta_id INTEGER NOT NULL, idx INTEGER NOT NULL, vendedora TEXT NOT NULL,
  fecha TEXT NOT NULL, ts TEXT NOT NULL, PRIMARY KEY (venta_id, idx))`;
const SQL_INDICE_CIERRES = "CREATE INDEX IF NOT EXISTS cierres_fecha ON cierres(fecha, venta_id)";
// Datos privados (clave "tarifas": pago por hora y comisiones). Se guardan solo en la base, nunca en el código,
// porque el código es público. Formato: {"hora":0,"piso":0,"pisadera":0,"portaplaca":0,"correlluvia":0,"cobertor":0,"tapasol":0,"ambientador":0} ("cobertor", "tapasol" y "ambientador" son opcionales: si faltan se paga 0 y el Admin lo avisa)
const SQL_CONFIG = "CREATE TABLE IF NOT EXISTS config (clave TEXT PRIMARY KEY, valor TEXT NOT NULL)";
// Intentos fallidos de la clave de administrador, para bloquear a quien intente adivinarla
const SQL_INTENTOS = "CREATE TABLE IF NOT EXISTS intentos (ip TEXT NOT NULL, ts INTEGER NOT NULL)";
const SQL_INDICE_INTENTOS = "CREATE INDEX IF NOT EXISTS intentos_ip ON intentos(ip, ts)";
const MAX_INTENTOS = 8, VENTANA_INTENTOS = 15 * 60 * 1000;
let tablaLista = false;

/* ===== Preventas =====
   etapa de cada producto: cerrada | preventa (aún no cuenta) | pcerrada (preventa cerrada: cuenta el día del cierre) | sin (venta antigua) */
const etapaDe = x => x.modo === "preventa" ? (x.cerrada ? "pcerrada" : "preventa") : x.modo === "cerrada" ? "cerrada" : "sin";
// Productos con su etapa, su cierre y la parte del descuento que les toca según su monto (las partes suman exacto)
function detallar(v, cierres) {
  const items = JSON.parse(v.items || "[]"), monto = x => Math.round((x.precio != null ? +x.precio || 0 : PRECIO_FILAS[x.filas] || 0) * (+x.cant || 0) * 100);
  const sub = items.reduce((s, x) => s + monto(x), 0), d = Math.round((+v.descuento || 0) * 100);
  let ac = 0;
  return items.map((x, k) => {
    const c = cierres.get(v.id + "|" + k), a = sub ? Math.round(d * ac / sub) : 0; ac += monto(x);
    const desc = (sub ? Math.round(d * ac / sub) : 0) - a;
    const y = { ...x, k }; if (x.modo === "preventa" && c) { y.cerrada = c.fecha; y.cerradaTs = c.ts; }
    return { x: y, etapa: etapaDe(y), desc, neto: Math.max(0, monto(x) - desc) / 100 };
  });
}
// Divide una venta en partes: lo que cuenta el día del registro, lo que sigue en preventa y lo cerrado otro día
function partesDe(v, cierres) {
  const det = detallar(v, cierres), g = new Map();
  for (const p of det) {
    const fecha = p.etapa === "pcerrada" ? p.x.cerrada : v.fecha, k = p.etapa + "|" + fecha;
    if (!g.has(k)) g.set(k, { ...v, etapa: p.etapa, fecha, fechaReg: v.fecha, ts: p.x.cerradaTs || v.ts, items: [], descuento: 0 });
    const o = g.get(k); o.items.push(p.x); o.descuento += p.desc;
    if (p.x.cerradaTs > o.ts) o.ts = p.x.cerradaTs;
  }
  const full = g.size > 1 ? { items: JSON.stringify(det.map(p => p.x)), descuento: v.descuento, fecha: v.fecha, ts: v.ts } : undefined;
  return [...g.values()].map(o => ({ ...o, items: JSON.stringify(o.items), descuento: o.descuento / 100, full }));
}

// Hora de Perú (UTC-5, sin horario de verano)
const ahoraPeru = () => new Date(Date.now() - 5 * 3600 * 1000);
const fechaPeru = () => ahoraPeru().toISOString().slice(0, 10);

// Mismo cliente aunque lo escriban distinto: celular = últimos 9 dígitos; usuario = sin @ ni espacios
function claveCliente(tipo, valor) {
  if (tipo === "celular") {
    const d = String(valor).replace(/\D/g, "");
    return d.length >= 9 ? "cel:" + d.slice(-9) : "";
  }
  const u = String(valor).trim().toLowerCase().replace(/^@+/, "").replace(/\s+/g, "");
  return u.length >= 2 ? "usr:" + u : "";
}

/* ===== Precios originales =====
   La lista sale de MODELOS.xlsx (construir.ps1 publica catalogo.json junto a la página).
   Los nombres se arman igual que en plantilla.html, para reconocer el producto que eligió la vendedora.
   Regla: el precio puede subir ("Modificar precio"), nunca bajar del original. */
const CATALOGO_URL = "https://ventas.luxuryskincars.com/catalogo.json";
const PRECIO_FILAS = { "2F": 360, "3F": 400 };
const N = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/\s+/g, " ").trim();
const titulo = s => s.toLowerCase().replace(/(^|[\s\/(-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase())
  .replace(/\b(Cm|Bk|Sx6|Cx5|Cs35|Cs55|Gx3|Np300|Rav4|Mk2|I10|K3|Cx30|Js2|Jac|T1|S06|S07|L200|Fl|Xl)\b/g, w => w.toUpperCase()).replace(/\bSuv\b/g, "SUV");
const normCod = c => { const m = N(c).match(/\b(CM|BK)-\s*([A-Z]*\d+)/); return m ? m[1] + "-" + m[2] : ""; };
const limpiaVeh = v => v.replace(/\s+(2F|3F)\b/gi, " ").replace(/\bTODAS LAS \w+/gi, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")")
  .replace(/\b(19|20)\d\d\s*(\+|(-|al)\s*(19|20)\d\d)?/gi, " ").replace(/\s+/g, " ").trim();
const anioCorto = a => {
  const s = String(a || ""), r = s.match(/((?:19|20)\d\d)\s*(?:al|-|–|a)\s*((?:19|20)\d\d)/i);
  if (r) return `${r[1]}-${r[2]}`;
  const m = s.match(/((?:19|20)\d\d)\s*(\+)?/); return m ? m[1] + (m[2] || "") : "";
};
const catDe = s => { const t = N(s); return /CORRE\s*LLUVIA|CORTA\s*LLUVIA/.test(t) ? "correlluvia" : /PISADERA/.test(t) ? "pisadera" : /PORTA\s*PLACA/.test(t) ? "portaplaca" : /COBERTOR/.test(t) ? "cobertor" : /TAPA\s*SOL/.test(t) ? "tapasol" : /AMBIENTADOR/.test(t) ? "ambientador" : "piso"; };
function armarCatalogo(data) {
  const porId = new Map(), porNombre = new Map();
  for (const [veh, filas, cod, anio, , pre] of data.modelos || []) {
    const cat = catDe(veh), v = titulo(limpiaVeh(veh)), c = cat === "cobertor" ? "" : anioCorto(anio), nombre = c ? `${v} ${c}` : v;
    const cd = normCod(cod) || (cat !== "piso" ? N(cod).replace(/\s+/g, "") : "");
    const precio = cat === "piso" ? (PRECIO_FILAS[filas] || 0) : (+pre || 0);
    if (!precio) continue;
    const m = { nombre, filas: String(filas || ""), precio };
    porId.set(cd + "|" + nombre, m);
    const k = N(nombre); porNombre.set(k, porNombre.has(k) ? null : m);   // nombre repetido → solo se reconoce con el código
  }
  return { porId, porNombre };
}
let catalogo = null, catalogoTs = 0;
async function leerCatalogo() {
  if (catalogo && Date.now() - catalogoTs < 10 * 60 * 1000) return catalogo;
  try {
    const r = await fetch(CATALOGO_URL, { cf: { cacheTtl: 300 } });
    if (r.ok) { catalogo = armarCatalogo(await r.json()); catalogoTs = Date.now(); }
  } catch (e) {}
  return catalogo;   // si falla, se usa la última lista leída (o solo la regla 2F/3F)
}
// Precio original del producto (0 si es un producto escrito a mano que no está en la lista)
function precioOriginal(cat, x) {
  const m = cat && (cat.porId.get(x.cod + "|" + x.nombre) || cat.porNombre.get(N(x.nombre)));
  if (m) return { precio: m.precio, filas: m.filas };
  return { precio: PRECIO_FILAS[x.filas] || 0, filas: x.filas };
}

function iguales(a, b) {
  // comparación en tiempo constante para PIN y clave
  a = String(a || ""); b = String(b || "");
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export default {
  async fetch(req, env) {
    const origen = req.headers.get("Origin") || "";
    const permitidos = String(env.ORIGENES || "").split(",").map(s => s.trim()).filter(Boolean);
    const cors = {
      "Access-Control-Allow-Origin": permitidos.includes(origen) ? origen : (permitidos[0] || "*"),
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type,X-Pin,X-Vendedora,X-Admin",
      "Vary": "Origin",
    };
    const json = (data, status = 200) => new Response(JSON.stringify(data), {
      status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    if (!env.DB) return json({ error: "Falta conectar la base de datos (binding DB)." }, 500);

    if (!tablaLista) { await env.DB.batch([env.DB.prepare(SQL_TABLA), env.DB.prepare(SQL_INDICE), env.DB.prepare(SQL_INDICE_FECHA), env.DB.prepare(SQL_INDICE_ESTADO)]); try { await env.DB.prepare(SQL_COL_DESCUENTO).run(); } catch (e) {}
      for (const s of SQL_COLS_ANUL) { try { await env.DB.prepare(s).run(); } catch (e) {} }   // si ya existe, da error y se ignora
      await env.DB.prepare(SQL_INDICE_ANUL).run();
      await env.DB.batch([SQL_ASISTENCIA, SQL_CIERRES, SQL_INDICE_CIERRES, SQL_CONFIG, SQL_INTENTOS, SQL_INDICE_INTENTOS].map(s => env.DB.prepare(s)));
      for (const s of SQL_COLS_BREAK) { try { await env.DB.prepare(s).run(); } catch (e) {} }   // si ya existe, da error y se ignora
      tablaLista = true; }
    const leerJson = async () => { try { return await req.json(); } catch { return null; } };
    const texto = (v, n = 500) => String(v || "").trim().replace(/\s+/g, " ").slice(0, n);
    const ahoraIso = () => new Date().toISOString();

    // Cierres de las ventas leídas: Map "id|posición" → { fecha, ts }
    const leerCierres = async ventas => {
      const m = new Map(), ids = ventas.filter(v => v.items.includes('"preventa"')).map(v => +v.id);
      for (let i = 0; i < ids.length; i += 1000) {
        const { results } = await env.DB.prepare(`SELECT venta_id, idx, fecha, ts FROM cierres WHERE venta_id IN (${ids.slice(i, i + 1000).join(",")})`).all();
        results.forEach(c => m.set(c.venta_id + "|" + c.idx, c));
      }
      return m;
    };
    // Ventas completas, con el cierre anotado en cada producto
    const conCierres = async ventas => { const m = await leerCierres(ventas); return ventas.map(v => ({ ...v, items: JSON.stringify(detallar(v, m).map(p => p.x)) })); };
    // Partes de ventas que corresponden a un rango: registradas o con una preventa cerrada en esas fechas
    const partesEntre = async (desde, hasta, vend, movidas) => {
      const { results } = await env.DB.prepare(`SELECT * FROM ventas WHERE (fecha BETWEEN ? AND ? OR id IN (SELECT venta_id FROM cierres WHERE fecha BETWEEN ? AND ?))${vend ? " AND vendedora = ?" : ""} ORDER BY id DESC`)
        .bind(...[desde, hasta, desde, hasta, ...(vend ? [vend] : [])]).all();
      const m = await leerCierres(results);
      const partes = results.flatMap(v => partesDe(v, m));
      // movidas: preventas registradas en esas fechas y cerradas otro día (cuentan el día del cierre); solo para informar
      if (movidas) movidas.push(...partes.filter(p => p.etapa === "pcerrada" && p.fecha !== p.fechaReg && p.fechaReg >= desde && p.fechaReg <= hasta));
      return partes.filter(p => p.fecha >= desde && p.fecha <= hasta).sort((a, b) => a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0);
    };

    const url = new URL(req.url);
    const ruta = url.pathname.replace(/\/+$/, "");

    // ---------- Vendedoras ----------
    const vendedora = req.headers.get("X-Vendedora") || "";
    const pinOk = VENDEDORAS.includes(vendedora) && iguales(req.headers.get("X-Pin"), env["PIN_" + vendedora.toUpperCase()]);
    const adminOk = iguales(req.headers.get("X-Admin"), env.ADMIN_KEY);

    if (ruta === "/api/entrar" && req.method === "POST") {
      if (!pinOk) { await new Promise(r => setTimeout(r, 800)); return json({ error: "PIN incorrecto." }, 401); }
      return json({ ok: true, vendedora });
    }

    if (ruta === "/api/cliente" && req.method === "GET") {
      if (!pinOk) return json({ error: "Sin acceso." }, 401);
      const clave = claveCliente(url.searchParams.get("tipo"), url.searchParams.get("valor") || "");
      if (!clave) return json({ existe: false });
      const r = await env.DB.prepare(`SELECT vendedora, fecha, estado FROM ventas WHERE clave = ? AND estado NOT IN ${NO_VIGENTE} ORDER BY id LIMIT 1`).bind(clave).first();
      return json(r ? { existe: true, vendedora: r.vendedora, fecha: r.fecha, estado: r.estado } : { existe: false });
    }

    if (ruta === "/api/venta" && req.method === "POST") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      let b; try { b = await req.json(); } catch { return json({ error: "Datos inválidos." }, 400); }
      const tipo = b.tipo === "usuario" ? "usuario" : "celular";
      const cliente = String(b.cliente || "").trim().slice(0, 60);
      const clave = claveCliente(tipo, cliente);
      if (!clave) return json({ error: tipo === "celular" ? "Escribe un celular válido (9 dígitos)." : "Escribe el usuario del cliente." }, 400);
      const items = (Array.isArray(b.items) ? b.items : []).slice(0, 30).map(x => ({
        cod: String(x.cod || "").slice(0, 20), nombre: String(x.nombre || "").slice(0, 80),
        cant: Math.max(1, Math.min(50, parseInt(x.cant, 10) || 1)),
        filas: String(x.filas || "").slice(0, 10),
        precio: Math.round(Math.max(0, Math.min(20000, Number(x.precio) || 0)) * 100) / 100,   // precio unitario en soles
        modo: MODOS.includes(x.modo) ? x.modo : "",   // preventa | cerrada (las ventas antiguas no lo tienen)
      })).filter(x => x.nombre);
      if (!items.length) return json({ error: "Agrega al menos un producto." }, 400);
      const sinModo = items.find(x => !x.modo);
      if (sinModo) return json({ error: `Indica si “${sinModo.nombre}” es preventa o venta cerrada. Si no ves la opción, recarga la página.` }, 400);
      // Precio: nunca menor al original (solo se puede modificar a un precio mayor); escrito a mano → mayor a 0
      const cat = await leerCatalogo();
      for (const x of items) {
        const o = precioOriginal(cat, x);
        x.filas = o.filas || x.filas;
        if (o.precio && x.precio < o.precio)
          return json({ error: `El precio de “${x.nombre}” no puede ser menor al original (S/ ${o.precio.toFixed(2)}). Solo se puede modificar a un precio mayor.` }, 400);
        if (!(x.precio > 0)) return json({ error: `Escribe el precio de “${x.nombre}”.` }, 400);
      }
      // "pisos" cuenta solo pisos; correlluvias, pisaderas, portaplacas y demás accesorios van en items y se suman aparte en las páginas
      const esPiso = n => !/CORRE\s*LLUVIA|CORTA\s*LLUVIA|PISADERA|PORTA\s*PLACA|COBERTOR|TAPA\s*SOL|AMBIENTADOR/i.test(n.normalize("NFD").replace(/[\u0300-\u036f]/g, ""));
      const pisos = items.filter(x => esPiso(x.nombre)).reduce((s, x) => s + x.cant, 0);
      // descuento en soles por combos o precios especiales: no puede pasar el subtotal
      const subtotal = items.reduce((s, x) => s + x.precio * x.cant, 0);
      const descuento = Math.round(Math.max(0, Math.min(subtotal, Number(b.descuento) || 0)) * 100) / 100;

      const previa = await env.DB.prepare(`SELECT vendedora, fecha FROM ventas WHERE clave = ? AND estado NOT IN ${NO_VIGENTE} ORDER BY id LIMIT 1`).bind(clave).first();
      const estado = previa ? "pendiente" : "aprobada";
      const nota = previa ? `Cliente ya registrado por ${previa.vendedora} el ${previa.fecha}` : null;
      const r = await env.DB.prepare("INSERT INTO ventas (ts, fecha, vendedora, tipo, cliente, clave, items, pisos, estado, nota, descuento) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
        .bind(new Date().toISOString(), fechaPeru(), vendedora, tipo, cliente, clave, JSON.stringify(items), pisos, estado, nota, descuento).run();
      return json({ ok: true, id: r.meta.last_row_id, estado, nota, pisos, descuento });
    }

    // ---------- Asistencia de la vendedora: ingreso, break y salida (no modificables) ----------
    const registroHoy = () => env.DB.prepare(`SELECT ${COLS_ASIS} FROM asistencia WHERE vendedora = ? AND fecha = ?`).bind(vendedora, fechaPeru()).first();
    if (ruta === "/api/asistencia" && req.method === "GET") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      return json({ fecha: fechaPeru(), breaks: true, registro: (await registroHoy()) || null });   // "breaks" le avisa a la página que ya puede mostrar el break
    }
    if (ruta === "/api/asistencia/entrada" && req.method === "POST") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const r = await env.DB.prepare("INSERT OR IGNORE INTO asistencia (vendedora, fecha, entrada) VALUES (?,?,?)").bind(vendedora, fechaPeru(), ahoraIso()).run();
      const reg = await registroHoy();
      return r.meta.changes ? json({ ok: true, registro: reg }) : json({ error: "Tu ingreso de hoy ya está registrado y no se puede modificar.", registro: reg }, 409);
    }
    if (ruta === "/api/asistencia/break-inicio" && req.method === "POST") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const r = await env.DB.prepare("UPDATE asistencia SET break_ini = ? WHERE vendedora = ? AND fecha = ? AND salida IS NULL AND break_ini IS NULL").bind(ahoraIso(), vendedora, fechaPeru()).run();
      const reg = await registroHoy();
      if (r.meta.changes) return json({ ok: true, registro: reg });
      return json({ error: !reg ? "Primero registra tu ingreso de hoy." : reg.break_ini ? "Tu break de hoy ya está registrado y no se puede modificar." : "Ya registraste tu salida de hoy.", registro: reg || null }, 409);
    }
    if (ruta === "/api/asistencia/break-fin" && req.method === "POST") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const r = await env.DB.prepare("UPDATE asistencia SET break_fin = ? WHERE vendedora = ? AND fecha = ? AND salida IS NULL AND break_ini IS NOT NULL AND break_fin IS NULL").bind(ahoraIso(), vendedora, fechaPeru()).run();
      const reg = await registroHoy();
      if (r.meta.changes) return json({ ok: true, registro: reg });
      return json({ error: reg && reg.break_fin ? "El fin de tu break ya está registrado y no se puede modificar." : "Hoy no has iniciado tu break.", registro: reg || null }, 409);
    }
    if (ruta === "/api/asistencia/salida" && req.method === "POST") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const r = await env.DB.prepare("UPDATE asistencia SET salida = ? WHERE vendedora = ? AND fecha = ? AND salida IS NULL AND (break_ini IS NULL OR break_fin IS NOT NULL)").bind(ahoraIso(), vendedora, fechaPeru()).run();
      const reg = await registroHoy();
      if (r.meta.changes) return json({ ok: true, registro: reg });
      if (reg && !reg.salida) return json({ error: "Estás en break. Marca primero el fin de tu break.", registro: reg }, 409);
      return json({ error: reg ? "Tu salida de hoy ya está registrada y no se puede modificar." : "Primero registra tu ingreso de hoy.", registro: reg || null }, 409);
    }

    if (ruta === "/api/hoy" && req.method === "GET") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const hoy = fechaPeru();
      return json({ fecha: hoy, ventas: await partesEntre(hoy, hoy, vendedora), modos: MODOS, dias: true });   // "modos" y "dias" le avisan a la página que ya puede usar esas opciones
    }

    // ---------- Ventas por día de la vendedora: solo consulta y solo las suyas ----------
    // Un día queda cerrado al terminar (medianoche de Perú): /api/venta siempre guarda con la fecha actual del servidor
    // y no existe ninguna ruta para que la vendedora edite una venta ni registre en otra fecha.
    if (ruta === "/api/dias" && req.method === "GET") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const desde = url.searchParams.get("desde") || "", hasta = url.searchParams.get("hasta") || "";
      const dia = s => /^20\d\d-\d\d-\d\d$/.test(s) ? Date.parse(s + "T12:00:00Z") : NaN;
      const largo = (dia(hasta) - dia(desde)) / 864e5;
      if (!(largo >= 0 && largo <= 31)) return json({ error: "Elige un día, una semana o un mes." }, 400);
      const movidas = [], ventas = await partesEntre(desde, hasta, vendedora, movidas);
      return json({ hoy: fechaPeru(), desde, hasta, ventas, movidas });
    }

    // ---------- Preventas de la vendedora: las que faltan cerrar y las cerradas en los últimos 30 días ----------
    if (ruta === "/api/preventas" && req.method === "GET") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const { results } = await env.DB.prepare(`SELECT * FROM ventas WHERE vendedora = ? AND items LIKE '%"modo":"preventa"%' AND estado NOT IN ${NO_VIGENTE} ORDER BY id DESC`).bind(vendedora).all();
      const m = await leerCierres(results), corte = new Date(Date.now() - 5 * 3600e3 - 30 * 864e5).toISOString().slice(0, 10);
      const lista = results.flatMap(v => detallar(v, m).filter(p => p.etapa === "preventa" || (p.etapa === "pcerrada" && p.x.cerrada >= corte))
        .map(p => ({ id: v.id, k: p.x.k, fecha: v.fecha, tipo: v.tipo, cliente: v.cliente, cod: p.x.cod, nombre: p.x.nombre, cant: p.x.cant, monto: p.neto, cerrada: p.x.cerrada || null, cerradaTs: p.x.cerradaTs || null, estado: v.estado, enCurso: v.anul_estado === "solicitada" || v.anul_estado === "reclamada" })));
      return json({ fecha: fechaPeru(), preventas: lista });
    }
    if (ruta === "/api/preventas/cerrar" && req.method === "POST") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const b = await leerJson(); if (!b) return json({ error: "Datos inválidos." }, 400);
      const id = parseInt(b.id, 10) || 0, k = Number.isInteger(b.k) ? b.k : -1;
      const v = await env.DB.prepare("SELECT items FROM ventas WHERE id = ? AND vendedora = ?").bind(id, vendedora).first();
      const x = v && JSON.parse(v.items || "[]")[k];
      if (!x || x.modo !== "preventa") return json({ error: "No se encontró esa preventa." }, 400);
      const r = await env.DB.prepare(`INSERT OR IGNORE INTO cierres (venta_id, idx, vendedora, fecha, ts) SELECT id, ?, vendedora, ?, ? FROM ventas
        WHERE id = ? AND vendedora = ? AND estado = 'aprobada' AND (anul_estado IS NULL OR anul_estado = 'procede')`).bind(k, fechaPeru(), ahoraIso(), id, vendedora).run();
      return r.meta.changes ? json({ ok: true, fecha: fechaPeru() }) : json({ error: "No se puede cerrar: ya está cerrada, falta que el administrador la apruebe o tiene una anulación en proceso." }, 409);
    }

    // Notificaciones de la vendedora: anulaciones por responder y resultados de sus reclamos
    if (ruta === "/api/avisos" && req.method === "GET") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const { results } = await env.DB.prepare(`SELECT id, ts, fecha, tipo, cliente, items, descuento, anul_estado, anul_motivo, anul_reclamo, anul_respuesta
        FROM ventas WHERE vendedora = ? AND (anul_estado = 'solicitada' OR (anul_estado IN ('procede','no_procede') AND anul_visto = 0)) ORDER BY id`)
        .bind(vendedora).all();
      return json({ avisos: await conCierres(results) });
    }

    // La vendedora responde a la anulación: conforme (se anula) o no conforme (con motivo, vuelve al admin)
    if (ruta === "/api/avisos/responder" && req.method === "POST") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const b = await leerJson(); if (!b) return json({ error: "Datos inválidos." }, 400);
      const id = parseInt(b.id, 10) || 0;
      if (b.conforme === true) {
        const r = await env.DB.prepare("UPDATE ventas SET anul_estado = 'aceptada', estado = 'anulada', anul_visto = 1, revisado = ? WHERE id = ? AND vendedora = ? AND anul_estado = 'solicitada'")
          .bind(ahoraIso(), id, vendedora).run();
        return r.meta.changes ? json({ ok: true }) : json({ error: "Esta anulación ya no está pendiente." }, 409);
      }
      const motivo = texto(b.motivo);
      if (motivo.length < 5) return json({ error: "Escribe el motivo por el que no estás conforme." }, 400);
      const r = await env.DB.prepare("UPDATE ventas SET anul_estado = 'reclamada', anul_reclamo = ?, anul_ts = ? WHERE id = ? AND vendedora = ? AND anul_estado = 'solicitada'")
        .bind(motivo, ahoraIso(), id, vendedora).run();
      return r.meta.changes ? json({ ok: true }) : json({ error: "Esta anulación ya no está pendiente." }, 409);
    }

    // La vendedora marca como visto el resultado de su reclamo
    if (ruta === "/api/avisos/visto" && req.method === "POST") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const b = await leerJson(); if (!b) return json({ error: "Datos inválidos." }, 400);
      await env.DB.prepare("UPDATE ventas SET anul_visto = 1 WHERE id = ? AND vendedora = ? AND anul_estado IN ('procede','no_procede')")
        .bind(parseInt(b.id, 10) || 0, vendedora).run();
      return json({ ok: true });
    }

    // ---------- Administrador ----------
    if (ruta.startsWith("/api/admin")) {
      // Tras varios intentos fallidos desde la misma conexión, se bloquea 15 minutos (aunque luego acierte)
      const ip = req.headers.get("CF-Connecting-IP") || "?", ahora = Date.now();
      const fallos = await env.DB.prepare("SELECT COUNT(*) AS n FROM intentos WHERE ip = ? AND ts > ?").bind(ip, ahora - VENTANA_INTENTOS).first();
      if (fallos && fallos.n >= MAX_INTENTOS) return json({ error: "Demasiados intentos fallidos. Espera 15 minutos y vuelve a probar." }, 429);
      if (!adminOk) {
        await env.DB.batch([env.DB.prepare("DELETE FROM intentos WHERE ts < ?").bind(ahora - 24 * 3600e3), env.DB.prepare("INSERT INTO intentos (ip, ts) VALUES (?,?)").bind(ip, ahora)]);
        await new Promise(r => setTimeout(r, 800));
        return json({ error: "Clave de administrador incorrecta." }, 401);
      }

      if (ruta === "/api/admin/ventas" && req.method === "GET") {
        const desde = url.searchParams.get("desde") || "2000-01-01";
        const hasta = url.searchParams.get("hasta") || "2999-12-31";
        const vend = url.searchParams.get("vendedora") || "";
        const ventas = await partesEntre(desde, hasta, vend);
        const pend = await env.DB.prepare("SELECT * FROM ventas WHERE estado = 'pendiente' ORDER BY id").all();
        const anul = await env.DB.prepare("SELECT * FROM ventas WHERE anul_estado IN ('solicitada','reclamada') ORDER BY id").all();
        return json({ hoy: fechaPeru(), vendedoras: VENDEDORAS, ventas, pendientes: await conCierres(pend.results), anulaciones: await conCierres(anul.results) });
      }

      // Pago por vendedora: horas con ingreso y salida + comisión por unidad de ventas cerradas y preventas cerradas.
      // Las tarifas se leen de la base y solo salen con la clave de administrador.
      if (ruta === "/api/admin/pagos" && req.method === "GET") {
        const desde = url.searchParams.get("desde") || "2000-01-01", hasta = url.searchParams.get("hasta") || "2999-12-31";
        const cfg = await env.DB.prepare("SELECT valor FROM config WHERE clave = 'tarifas'").first();
        let T = null; try { T = cfg && JSON.parse(cfg.valor); } catch (e) {}
        const CATS = ["piso", "pisadera", "portaplaca", "correlluvia", "cobertor", "tapasol", "ambientador"], OPCIONAL = ["cobertor", "tapasol", "ambientador"];
        if (!T || !["hora", ...CATS].every(k => (OPCIONAL.includes(k) && T[k] == null) || (typeof T[k] === "number" && T[k] >= 0))) return json({ faltaTarifas: true, pagos: {} });
        const asis = (await env.DB.prepare(`SELECT vendedora, ${COLS_ASIS} FROM asistencia WHERE fecha BETWEEN ? AND ?`).bind(desde, hasta).all()).results;
        const partes = (await partesEntre(desde, hasta, "")).filter(p => p.estado === "aprobada");
        const contar = L => { const o = { piso: 0, pisadera: 0, portaplaca: 0, correlluvia: 0, cobertor: 0, tapasol: 0, ambientador: 0 }; L.forEach(p => JSON.parse(p.items).forEach(x => o[catDe(x.nombre)] += +x.cant || 0)); return o; };
        const suma = o => Object.values(o).reduce((s, n) => s + n, 0), pagos = {};
        for (const v of VENDEDORAS) {
          const A = asis.filter(r => r.vendedora === v), P = partes.filter(p => p.vendedora === v), C = P.filter(p => p.etapa !== "preventa"), c = contar(C);
          const D = A.filter(r => r.salida), bruto = D.reduce((s, r) => s + (new Date(r.salida) - new Date(r.entrada)) / 6e4, 0), descanso = D.reduce((s, r) => s + minBreak(r), 0);
          const min = Math.max(0, Math.round(bruto - descanso));   // solo tiempo trabajado: jornada menos break
          const lineas = CATS.map(k => T[k] == null ? { k, cant: c[k], tarifa: 0, monto: 0, sinTarifa: true } : { k, cant: c[k], tarifa: T[k], monto: Math.round(c[k] * T[k] * 100) / 100 });
          const horas = Math.round(min / 60 * T.hora * 100) / 100, comision = lineas.reduce((s, l) => s + l.monto, 0);
          pagos[v] = { min, minBreak: Math.round(descanso), sinBreak: D.filter(r => !r.break_ini).length, tarifaHora: T.hora, horas, lineas, comision, total: Math.round((horas + comision) * 100) / 100,
            sinSalida: A.filter(r => !r.salida).length, revision: new Set(C.filter(p => p.anul_estado === "solicitada" || p.anul_estado === "reclamada").map(p => p.id)).size,
            pcerradas: suma(contar(C.filter(p => p.etapa === "pcerrada"))), abiertas: suma(contar(P.filter(p => p.etapa === "preventa"))) };
        }
        return json({ pagos });
      }

      // Asistencia de todas las vendedoras en un rango de fechas (solo lectura)
      if (ruta === "/api/admin/asistencia" && req.method === "GET") {
        const desde = url.searchParams.get("desde") || "2000-01-01", hasta = url.searchParams.get("hasta") || "2999-12-31";
        const { results } = await env.DB.prepare(`SELECT vendedora, ${COLS_ASIS} FROM asistencia WHERE fecha BETWEEN ? AND ? ORDER BY fecha, vendedora`).bind(desde, hasta).all();
        return json({ hoy: fechaPeru(), vendedoras: VENDEDORAS, registros: results });
      }

      // El admin pide anular una venta aprobada: queda esperando la respuesta de la vendedora
      if (ruta === "/api/admin/anular" && req.method === "POST") {
        const b = await leerJson(); if (!b) return json({ error: "Datos inválidos." }, 400);
        const motivo = texto(b.motivo);
        if (motivo.length < 5) return json({ error: "Escribe el motivo de la anulación." }, 400);
        const r = await env.DB.prepare(`UPDATE ventas SET anul_estado = 'solicitada', anul_motivo = ?, anul_reclamo = NULL, anul_respuesta = NULL, anul_ts = ?, anul_visto = 1
          WHERE id = ? AND estado = 'aprobada' AND (anul_estado IS NULL OR anul_estado = 'procede')`)
          .bind(motivo, ahoraIso(), parseInt(b.id, 10) || 0).run();
        return r.meta.changes ? json({ ok: true }) : json({ error: "Esta venta no se puede anular (no está aprobada o ya tiene una anulación en curso)." }, 409);
      }

      // El admin resuelve el reclamo: procede (la venta NO se anula) o no procede (se anula, sin lugar a reclamo)
      if (ruta === "/api/admin/reclamo" && req.method === "POST") {
        const b = await leerJson(); if (!b) return json({ error: "Datos inválidos." }, 400);
        const id = parseInt(b.id, 10) || 0, detalle = texto(b.detalle);
        let r;
        if (b.procede === true) {
          r = await env.DB.prepare("UPDATE ventas SET anul_estado = 'procede', anul_respuesta = ?, anul_visto = 0, revisado = ? WHERE id = ? AND anul_estado = 'reclamada'")
            .bind(detalle || null, ahoraIso(), id).run();
        } else {
          if (detalle.length < 5) return json({ error: "Escribe el detalle de por qué no procede." }, 400);
          r = await env.DB.prepare("UPDATE ventas SET anul_estado = 'no_procede', estado = 'anulada', anul_respuesta = ?, anul_visto = 0, revisado = ? WHERE id = ? AND anul_estado = 'reclamada'")
            .bind(detalle, ahoraIso(), id).run();
        }
        return r.meta.changes ? json({ ok: true }) : json({ error: "Este reclamo ya fue resuelto." }, 409);
      }

      if (ruta === "/api/admin/estado" && req.method === "POST") {
        let b; try { b = await req.json(); } catch { return json({ error: "Datos inválidos." }, 400); }
        if (!["aprobada", "rechazada"].includes(b.estado)) return json({ error: "Estado inválido." }, 400);
        // Solo para aprobar/rechazar clientes repetidos; las anulaciones van por /api/admin/anular
        const r = await env.DB.prepare("UPDATE ventas SET estado = ?, revisado = ? WHERE id = ? AND estado IN ('pendiente','rechazada','aprobada') AND (anul_estado IS NULL OR anul_estado = 'procede')")
          .bind(b.estado, new Date().toISOString(), parseInt(b.id, 10) || 0).run();
        return r.meta.changes ? json({ ok: true }) : json({ error: "Esta venta tiene una anulación en curso o ya fue anulada." }, 409);
      }
    }

    return json({ error: "No encontrado." }, 404);
  },
};
