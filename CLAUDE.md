# Registro de ventas – Luxury Skincar's

Link: https://ventas.luxuryskincars.com (panel: `/admin.html`) · Repositorio: KriikeTT/ventas · Carpeta: `C:\Luxury Skincars Claude\ventas`

## Qué hace

Un solo link con tres entradas: Naye, Bri y Admin.
- **Vendedoras (PIN):** registrar ventas de varios productos, preventa o venta cerrada por producto, descuento, "Mis preventas" (cerrar), "Registro de preventa nueva" (pisos fuera de lista), "Mis ventas por día" (solo lectura), asistencia con break y avisos de anulación.
- **Admin (clave):** ventas con filtros y buscador, aprobación de clientes repetidos, anulaciones, semana a semana, descuentos, asistencia, pagos y Excel.

## Reglas del negocio

- **Nunca modificar ni borrar ventas o asistencias registradas.** En la base solo se agregan tablas o columnas; las consultas de revisión son de solo lectura y no se guardan ventas de prueba en producción.
- La fecha y la hora las pone el servidor (Perú). Un día se cierra a medianoche: la vendedora no puede editarlo ni registrar en otra fecha.
- Piso 2F = S/360 y 3F = S/400; los accesorios usan la columna PRECIO de MODELOS.xlsx. "Modificar precio" solo acepta un precio mayor, y el servidor también lo valida.
- Una preventa no cuenta hasta que se cierra; cuenta el día del cierre. La venta original no se modifica (tabla `cierres`).
- Cliente repetido (celular o @usuario) → queda pendiente hasta que Admin apruebe.
- La preventa nueva se reconoce porque el producto termina en "(Preventa nueva)".
- El break no es pagado: se descuenta el tiempo real tomado; si no se registró, no se descuenta.
- Las tarifas de pago nunca van en el código, commits ni páginas. Solo Admin puede ver los pagos, calculados en el servidor.

## Cómo está armado

- `plantilla.html` → `index.html` (vendedoras) y `plantilla-admin.html` → `admin.html`. Editar solo las plantillas.
- `construir.ps1`: lee MODELOS.xlsx (columnas VEHICULO, FILAS, MODELO, AÑO, PRECIO, ubicadas por su encabezado), `marcas-peru.txt` y el logo de `..\shalom-form\img-logo.txt`; genera `index.html`, `admin.html` y `catalogo.json`.
- `marcas-peru.txt`: marcas y modelos del Perú para la preventa nueva ("Marca: modelo, modelo").
- `catalogo.json`: modelos y precios que el servidor lee para validar.
- `worker.js`: servidor, Cloudflare Worker `ventas-luxury` con la base D1 `ventas` (binding `DB`). Tablas: `ventas`, `asistencia`, `cierres`, `config`, `intentos`.
- Las funciones de nombres (`titulo`, `limpiaVeh`, `anioCorto`, `normCod`) están en `plantilla.html` y en `worker.js`: se cambian en los dos.
- Vendedora nueva: agregarla a `VENDEDORAS` en `worker.js` y `plantilla.html`; el usuario crea el secret `PIN_<NOMBRE>`.

## Cómo se despliega

1. **Página (GitHub Pages):** `powershell -NoProfile -ExecutionPolicy Bypass -File construir.ps1`, revisar que en `catalogo.json` solo cambie lo esperado, commit y `git push`. Se publica en 1 o 2 minutos. No borrar `CNAME` ni `.nojekyll`.
2. **Servidor (Cloudflare):** subir `worker.js` a GitHub NO lo despliega. Hay que pasar el cambio al editor del Worker en Cloudflare, con la sesión iniciada por el usuario, y pulsar Deploy.
   - En el navegador integrado de Claude no funciona pegar: se usa Ctrl+H (buscar y reemplazar) con fragmentos de una línea, se comprueba "1 of 1", se revisa y se pulsa Deploy.
   - Verificar con curl: una ruta sin PIN responde 401 si existe y 404 si no.
   - La copia de Cloudflare funciona igual que la del repositorio, pero `/api/dias` está allí en una sola línea y sin comentarios.
3. Variable: `ORIGENES`. Secrets (solo los pone el usuario): `ADMIN_KEY`, `PIN_NAYE`, `PIN_BRI`.

Para probar sin tocar datos reales: servir la carpeta en local y simular las respuestas del servidor.

## Pendiente

- Comprobar "Mis ventas por día" con el PIN de una vendedora y ventas reales (el servidor se desplegó el 19/12/2026).
- Primera revisión mensual de modelos nuevos: 01/01/2027. Es una tarea programada de Claude que vive solo en la PC de escritorio.
- Tapasoles y ambientadores: código listo y probado en la rama `claude/tapasoles-ambientadores`, sin publicar. **Orden obligatorio:** 1) desplegar `worker.js` en Cloudflare y comprobarlo; 2) unir la rama a `main`; 3) ejecutar `construir.ps1` con MODELOS.xlsx, revisar `catalogo.json` y subir. Si la página sale antes que el Worker, esas ventas se guardan contadas como pisos y no se pueden corregir.
- Comisión de tapasoles y ambientadores: falta que el usuario la registre en `tarifas` (base de datos, nunca aquí). Mientras tanto se calcula en 0 y Admin lo avisa.
- En `marcas-peru.txt`, Geely, GAC, Ford, Peugeot, Citroën, Fiat, Jeep y Maxus no se pudieron contrastar con su web oficial.

## Regla para Claude (siempre)

1. Antes de empezar: `git pull --rebase` (se trabaja desde dos equipos, la PC y la laptop).
2. Después de cada cambio: agrega una línea arriba del todo en "Historial de cambios" (`- DD/MM/AAAA — qué cambió`), actualiza "Pendiente" si corresponde y sube todo a GitHub en el mismo commit.
3. Este repositorio es PÚBLICO y este archivo se puede leer en internet: nunca escribas aquí claves, PIN, tokens, tarifas de pago, costos ni datos de clientes.
4. Responde en español.

## Historial de cambios

<!-- historial: lo más nuevo arriba -->
- 23/12/2026 — Tapasoles y ambientadores como productos propios en el formulario, Admin, Excel y servidor (falta desplegar el Worker antes de publicar)
- 23/12/2026 — Lista de modelos actualizada (MODELOS 23/12): agotados Rush mecánico CM-531, Picanto, Mazda CX5 (CM-545 y sin código), Changan X7 Plus CM-518 y Elantra CM-554
- 21/12/2026 — Lista de modelos actualizada: nuevos Changan CS35 Plus y Hyundai Accent 2024+ sin código; Tucson CM-516 vuelve a estar disponible
- 19/12/2026 — Se crea este CLAUDE.md con el contexto del proyecto para trabajar también desde la laptop
- 19/12/2026 — Mis ventas por día: consulta de solo lectura por día, semana o mes para cada vendedora
- 18/12/2026 — Preventa nueva: lista ampliada con webs oficiales y opción para escribir otra marca o modelo
- 18/12/2026 — Registro de preventa nueva: mini formulario para pisos fuera de lista (marcas y modelos del Perú) y filtro en Admin
- 18/12/2026 — Corregir Triton L200 (Mitsubishi), CR-V 2012-2016 y CX-30 CM-546
- 17/12/2026 — Cobertores como producto nuevo (comision opcional en tarifas) y lista de modelos 17/12/2026
- 17/12/2026 — Lista de modelos y almacen 17/12/2026 (23:32)
- 17/12/2026 — Lista de modelos 17/12/2026: leer columnas del Excel por su encabezado
- 15/12/2026 — Break no pagado: inicio y fin para las vendedoras, descuento en horas y pagos del Admin
- 15/12/2026 — Admin: buscador de clientes en Ventas (celular o usuario, sugerencias aproximadas)
- 15/12/2026 — Actualizar lista de modelos y almacen (15/12/2026)
- 15/12/2026 — Actualizar lista de modelos (15/12/2026)
- 15/12/2026 — Preventas: lista y cierre para las vendedoras, se cuentan el dia del cierre; pagos calculados en el servidor
- 14/12/2026 — Preventa o venta cerrada por producto, y filtro por tipo de venta en el panel Admin y los Excel
- 14/12/2026 — Asistencia: aviso de marcar la salida al momento de salir y jornada bloqueada
- 14/12/2026 — Asistencia: ingreso y salida de las vendedoras (hora del servidor, no modificable) y dashboard por persona semanal/quincenal/mensual en el admin
- 11/12/2026 — Modelos actualizados: portaplacas como producto propio (precio de MODELOS, conteo aparte)
- 10/12/2026 — El servidor también bloquea precios menores al original (lee catalogo.json generado desde MODELOS)
- 10/12/2026 — Modificar precio por producto: solo a un precio mayor al original, con alerta si es menor
- 10/12/2026 — Dashboard de descuentos por vendedora en el panel admin y descarga en Excel
- 10/12/2026 — Anulación de ventas con motivo, conformidad o reclamo de la vendedora y resolución del admin; aviso antes de guardar la venta
- 07/12/2026 — Opción de descuento por venta (combos y precios especiales) en formulario, panel, Excel y dashboard
- 07/12/2026 — Panel admin con el mismo fondo verde a azul y barra translúcida
- 07/12/2026 — Portada rediseñada: fondo verde a azul, logo grande y texto a la izquierda, adaptada a PC, iPhone y iPad
- 07/12/2026 — Portada con cartillas de foto (Naye, Bri, Admin) tipo botón con animación
- 07/12/2026 — Un solo link: bienvenida y elegir Naye, Bri o Admin en la misma entrada
- 07/12/2026 — Precios automáticos (2F S/360, 3F S/400, accesorios desde MODELOS) y dashboard semana a semana en el panel
- 07/12/2026 — Correlluvias y pisaderas en el formulario y el panel, contadas aparte de los pisos
- 07/12/2026 — Índices por fecha y estado para no leer toda la tabla
- 07/12/2026 — Registro de ventas diarias (formulario, panel y worker)
