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
let tablaLista = false;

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
  .replace(/\b(Cm|Bk|Sx6|Cx5|Cs35|Cs55|Gx3|Np300|Rav4|Mk2|I10|K3|Cx30|Js2|Jac|T1|S06|S07|L200|Fl)\b/g, w => w.toUpperCase()).replace(/\bSuv\b/g, "SUV");
const normCod = c => { const m = N(c).match(/\b(CM|BK)-\s*([A-Z]*\d+)/); return m ? m[1] + "-" + m[2] : ""; };
const limpiaVeh = v => v.replace(/\s+(2F|3F)\b/gi, " ").replace(/\bTODAS LAS \w+/gi, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")")
  .replace(/\b(19|20)\d\d\s*(\+|(-|al)\s*(19|20)\d\d)?/gi, " ").replace(/\s+/g, " ").trim();
const anioCorto = a => {
  const s = String(a || ""), r = s.match(/((?:19|20)\d\d)\s*(?:al|-|–|a)\s*((?:19|20)\d\d)/i);
  if (r) return `${r[1]}-${r[2]}`;
  const m = s.match(/((?:19|20)\d\d)\s*(\+)?/); return m ? m[1] + (m[2] || "") : "";
};
const catDe = s => { const t = N(s); return /CORRE\s*LLUVIA|CORTA\s*LLUVIA/.test(t) ? "correlluvia" : /PISADERA/.test(t) ? "pisadera" : /PORTA\s*PLACA/.test(t) ? "portaplaca" : "piso"; };
function armarCatalogo(data) {
  const porId = new Map(), porNombre = new Map();
  for (const [veh, filas, cod, anio, , pre] of data.modelos || []) {
    const v = titulo(limpiaVeh(veh)), c = anioCorto(anio), nombre = c ? `${v} ${c}` : v;
    const cat = catDe(veh), cd = normCod(cod) || (cat !== "piso" ? N(cod).replace(/\s+/g, "") : "");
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
      await env.DB.prepare(SQL_ASISTENCIA).run();
      tablaLista = true; }
    const leerJson = async () => { try { return await req.json(); } catch { return null; } };
    const texto = (v, n = 500) => String(v || "").trim().replace(/\s+/g, " ").slice(0, n);
    const ahoraIso = () => new Date().toISOString();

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
      if (!pinOk && !adminOk) return json({ error: "Sin acceso." }, 401);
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
      // "pisos" cuenta solo pisos; correlluvias, pisaderas y portaplacas van en items y se suman aparte en las páginas
      const esPiso = n => !/CORRE\s*LLUVIA|CORTA\s*LLUVIA|PISADERA|PORTA\s*PLACA/i.test(n.normalize("NFD").replace(/[\u0300-\u036f]/g, ""));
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

    // ---------- Asistencia de la vendedora: ingreso y salida (no modificables) ----------
    if (ruta === "/api/asistencia" && req.method === "GET") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const r = await env.DB.prepare("SELECT fecha, entrada, salida FROM asistencia WHERE vendedora = ? AND fecha = ?").bind(vendedora, fechaPeru()).first();
      return json({ fecha: fechaPeru(), registro: r || null });
    }
    if (ruta === "/api/asistencia/entrada" && req.method === "POST") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const r = await env.DB.prepare("INSERT OR IGNORE INTO asistencia (vendedora, fecha, entrada) VALUES (?,?,?)").bind(vendedora, fechaPeru(), ahoraIso()).run();
      const reg = await env.DB.prepare("SELECT fecha, entrada, salida FROM asistencia WHERE vendedora = ? AND fecha = ?").bind(vendedora, fechaPeru()).first();
      return r.meta.changes ? json({ ok: true, registro: reg }) : json({ error: "Tu ingreso de hoy ya está registrado y no se puede modificar.", registro: reg }, 409);
    }
    if (ruta === "/api/asistencia/salida" && req.method === "POST") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const r = await env.DB.prepare("UPDATE asistencia SET salida = ? WHERE vendedora = ? AND fecha = ? AND salida IS NULL").bind(ahoraIso(), vendedora, fechaPeru()).run();
      const reg = await env.DB.prepare("SELECT fecha, entrada, salida FROM asistencia WHERE vendedora = ? AND fecha = ?").bind(vendedora, fechaPeru()).first();
      if (r.meta.changes) return json({ ok: true, registro: reg });
      return json({ error: reg ? "Tu salida de hoy ya está registrada y no se puede modificar." : "Primero registra tu ingreso de hoy.", registro: reg || null }, 409);
    }

    if (ruta === "/api/hoy" && req.method === "GET") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const { results } = await env.DB.prepare("SELECT id, ts, tipo, cliente, items, pisos, estado, nota, descuento, anul_estado FROM ventas WHERE vendedora = ? AND fecha = ? ORDER BY id DESC")
        .bind(vendedora, fechaPeru()).all();
      return json({ fecha: fechaPeru(), ventas: results, modos: MODOS });   // "modos" le avisa a la página que ya puede pedir preventa / venta cerrada
    }

    // Notificaciones de la vendedora: anulaciones por responder y resultados de sus reclamos
    if (ruta === "/api/avisos" && req.method === "GET") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const { results } = await env.DB.prepare(`SELECT id, ts, fecha, tipo, cliente, items, descuento, anul_estado, anul_motivo, anul_reclamo, anul_respuesta
        FROM ventas WHERE vendedora = ? AND (anul_estado = 'solicitada' OR (anul_estado IN ('procede','no_procede') AND anul_visto = 0)) ORDER BY id`)
        .bind(vendedora).all();
      return json({ avisos: results });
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
      if (!adminOk) { await new Promise(r => setTimeout(r, 800)); return json({ error: "Clave de administrador incorrecta." }, 401); }

      if (ruta === "/api/admin/ventas" && req.method === "GET") {
        const desde = url.searchParams.get("desde") || "2000-01-01";
        const hasta = url.searchParams.get("hasta") || "2999-12-31";
        const vend = url.searchParams.get("vendedora") || "";
        const q = vend
          ? env.DB.prepare("SELECT * FROM ventas WHERE fecha BETWEEN ? AND ? AND vendedora = ? ORDER BY id DESC").bind(desde, hasta, vend)
          : env.DB.prepare("SELECT * FROM ventas WHERE fecha BETWEEN ? AND ? ORDER BY id DESC").bind(desde, hasta);
        const { results } = await q.all();
        const pend = await env.DB.prepare("SELECT * FROM ventas WHERE estado = 'pendiente' ORDER BY id").all();
        const anul = await env.DB.prepare("SELECT * FROM ventas WHERE anul_estado IN ('solicitada','reclamada') ORDER BY id").all();
        return json({ hoy: fechaPeru(), vendedoras: VENDEDORAS, ventas: results, pendientes: pend.results, anulaciones: anul.results });
      }

      // Asistencia de todas las vendedoras en un rango de fechas (solo lectura)
      if (ruta === "/api/admin/asistencia" && req.method === "GET") {
        const desde = url.searchParams.get("desde") || "2000-01-01", hasta = url.searchParams.get("hasta") || "2999-12-31";
        const { results } = await env.DB.prepare("SELECT vendedora, fecha, entrada, salida FROM asistencia WHERE fecha BETWEEN ? AND ? ORDER BY fecha, vendedora").bind(desde, hasta).all();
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
