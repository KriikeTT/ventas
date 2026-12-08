/*
  Worker "ventas-luxury": guarda las ventas diarias de las vendedoras en Cloudflare D1.
  Configuración en Cloudflare (Workers → ventas-luxury → Settings):
    - Binding D1:  DB  → base "ventas"
    - Secrets:     ADMIN_KEY, PIN_NAYE, PIN_BRI   (una vendedora nueva = otro secret PIN_<NOMBRE>)
    - Variable:    ORIGENES = https://ventas.luxuryskincars.com,https://kriikett.github.io
  La tabla se crea sola en la primera petición.
*/
const VENDEDORAS = ["Naye", "Bri"];

const SQL_TABLA = `CREATE TABLE IF NOT EXISTS ventas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL, fecha TEXT NOT NULL, vendedora TEXT NOT NULL,
  tipo TEXT NOT NULL, cliente TEXT NOT NULL, clave TEXT NOT NULL,
  items TEXT NOT NULL, pisos INTEGER NOT NULL,
  estado TEXT NOT NULL, nota TEXT, revisado TEXT, descuento REAL NOT NULL DEFAULT 0)`;
// Para tablas creadas antes de existir la columna descuento (si ya existe, da error y se ignora)
const SQL_COL_DESCUENTO = "ALTER TABLE ventas ADD COLUMN descuento REAL NOT NULL DEFAULT 0";
const SQL_INDICE = "CREATE INDEX IF NOT EXISTS ventas_clave ON ventas(clave)";
// Índices para que "ventas de hoy", el panel y los pendientes no lean toda la tabla (límite de lecturas diarias)
const SQL_INDICE_FECHA = "CREATE INDEX IF NOT EXISTS ventas_fecha ON ventas(fecha, vendedora)";
const SQL_INDICE_ESTADO = "CREATE INDEX IF NOT EXISTS ventas_estado ON ventas(estado)";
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

    if (!tablaLista) { await env.DB.batch([env.DB.prepare(SQL_TABLA), env.DB.prepare(SQL_INDICE), env.DB.prepare(SQL_INDICE_FECHA), env.DB.prepare(SQL_INDICE_ESTADO)]); try { await env.DB.prepare(SQL_COL_DESCUENTO).run(); } catch (e) {} tablaLista = true; }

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
      const r = await env.DB.prepare("SELECT vendedora, fecha, estado FROM ventas WHERE clave = ? AND estado != 'rechazada' ORDER BY id LIMIT 1").bind(clave).first();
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
      })).filter(x => x.nombre);
      if (!items.length) return json({ error: "Agrega al menos un producto." }, 400);
      // "pisos" cuenta solo pisos; correlluvias y pisaderas van en items y se suman aparte en las páginas
      const esPiso = n => !/CORRE\s*LLUVIA|CORTA\s*LLUVIA|PISADERA/i.test(n.normalize("NFD").replace(/[\u0300-\u036f]/g, ""));
      const pisos = items.filter(x => esPiso(x.nombre)).reduce((s, x) => s + x.cant, 0);
      // descuento en soles por combos o precios especiales: no puede pasar el subtotal
      const subtotal = items.reduce((s, x) => s + x.precio * x.cant, 0);
      const descuento = Math.round(Math.max(0, Math.min(subtotal, Number(b.descuento) || 0)) * 100) / 100;

      const previa = await env.DB.prepare("SELECT vendedora, fecha FROM ventas WHERE clave = ? AND estado != 'rechazada' ORDER BY id LIMIT 1").bind(clave).first();
      const estado = previa ? "pendiente" : "aprobada";
      const nota = previa ? `Cliente ya registrado por ${previa.vendedora} el ${previa.fecha}` : null;
      const r = await env.DB.prepare("INSERT INTO ventas (ts, fecha, vendedora, tipo, cliente, clave, items, pisos, estado, nota, descuento) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
        .bind(new Date().toISOString(), fechaPeru(), vendedora, tipo, cliente, clave, JSON.stringify(items), pisos, estado, nota, descuento).run();
      return json({ ok: true, id: r.meta.last_row_id, estado, nota, pisos, descuento });
    }

    if (ruta === "/api/hoy" && req.method === "GET") {
      if (!pinOk) return json({ error: "Vuelve a entrar con tu PIN." }, 401);
      const { results } = await env.DB.prepare("SELECT id, ts, tipo, cliente, items, pisos, estado, nota, descuento FROM ventas WHERE vendedora = ? AND fecha = ? ORDER BY id DESC")
        .bind(vendedora, fechaPeru()).all();
      return json({ fecha: fechaPeru(), ventas: results });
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
        return json({ hoy: fechaPeru(), vendedoras: VENDEDORAS, ventas: results, pendientes: pend.results });
      }

      if (ruta === "/api/admin/estado" && req.method === "POST") {
        let b; try { b = await req.json(); } catch { return json({ error: "Datos inválidos." }, 400); }
        if (!["aprobada", "rechazada"].includes(b.estado)) return json({ error: "Estado inválido." }, 400);
        await env.DB.prepare("UPDATE ventas SET estado = ?, revisado = ? WHERE id = ?").bind(b.estado, new Date().toISOString(), parseInt(b.id, 10) || 0).run();
        return json({ ok: true });
      }
    }

    return json({ error: "No encontrado." }, 404);
  },
};
