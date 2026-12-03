// Conexión con Autodesk Forma sin que cada usuario tenga cuenta de Autodesk.
// Un administrador conecta su cuenta una vez y se guardan dos accesos independientes:
//   "data": data:read, solo en el servidor, para encontrar la versión más reciente del IFC y leer carpetas.
//   "view": viewables:read, el único que llega al navegador; solo sirve para ver modelos ya convertidos.
import { HttpError } from "./http.js";
import { key, getJson, setJson, lock, unlock, cmd } from "./store.js";

export const BASE = "https://developer.api.autodesk.com";
// La conexión del administrador solo lee (IFC y nombres de carpetas); los envíos usan la cuenta de cada residente.
// data incluye account:read para leer los datos del proyecto en ACC (dirección para el clima).
export const CHAINS = { data: "data:read data:write account:read", view: "viewables:read", cuenta: "data:read data:write data:create" };
// "cuenta:<correo>" es la cuenta de Autodesk propia de un residente: con ella sube sus generadores.
const scopeOf = (chain) => CHAINS[String(chain).split(":")[0]];
export const cuentaChain = (email) => "cuenta:" + email;

export function callbackUrl(req) {
  if (process.env.APS_CALLBACK_URL) return process.env.APS_CALLBACK_URL;
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const proto = req.headers["x-forwarded-proto"] || "https";
  return `${proto}://${host}/api/forma/callback`;
}

function basicAuth() {
  const id = process.env.APS_CLIENT_ID, secret = process.env.APS_CLIENT_SECRET;
  if (!id || !secret) throw new HttpError(500, "Faltan APS_CLIENT_ID o APS_CLIENT_SECRET en las variables del servidor.");
  return "Basic " + Buffer.from(`${id}:${secret}`).toString("base64");
}

export async function tokenRequest(params) {
  const r = await fetch(BASE + "/authentication/v2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", Authorization: basicAuth() },
    body: new URLSearchParams(params),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(502, "Autodesk rechazó la conexión. Vuelve a conectar Forma desde Configuración.", j);
  return { access: j.access_token, refresh: j.refresh_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
}

const chainKey = (chain) => key("forma", chain);

export async function saveChain(chain, tokens, by) {
  await setJson(chainKey(chain), { ...tokens, by, at: new Date().toISOString(), scope: scopeOf(chain) });
}

export async function cuentaStatus(email) {
  const t = await getJson(chainKey(cuentaChain(email)));
  return { conectada: Boolean(t && t.refresh), desde: (t && t.at) || null };
}
export const borrarCuenta = (email) => cmd(["DEL", chainKey(cuentaChain(email))]);

export async function formaStatus() {
  const [d, v] = await Promise.all([getJson(chainKey("data")), getJson(chainKey("view"))]);
  return { conectado: Boolean(d && v), por: (d && d.by) || null, desde: (d && d.at) || null };
}

// Token vigente de una cadena; lo renueva si está por vencer. Autodesk entrega un refresh token nuevo
// en cada renovación e invalida el anterior, así que solo una solicitud a la vez puede renovar.
const MARGEN = 10 * 60 * 1000;
export async function getToken(chain) {
  for (let i = 0; i < 8; i++) {
    const t = await getJson(chainKey(chain));
    if (!t || !t.refresh) {
      throw new HttpError(409, String(chain).startsWith("cuenta:")
        ? "Conecta tu cuenta de Autodesk (botón «Conectar mi cuenta de Autodesk») para enviar generadores a Forma."
        : "Forma no está conectado. Un administrador debe conectarlo desde Configuración.");
    }
    // Se renueva con 10 minutos de margen: el visor de Autodesk pide otro token 5 minutos antes de que venza,
    // y si le entregamos uno que vence antes de eso lo vuelve a pedir sin parar.
    if (t.access && Date.now() < t.exp - MARGEN) return t;
    const lk = chainKey(chain) + ":lock";
    if (await lock(lk, 20)) {
      try {
        const fresh = await getJson(chainKey(chain));
        if (fresh.access && Date.now() < fresh.exp - MARGEN) return fresh;
        // Renueva con los permisos que se concedieron al conectar (una conexión anterior no tiene account:read).
        const n = await tokenRequest({ grant_type: "refresh_token", refresh_token: fresh.refresh, scope: fresh.scope || scopeOf(chain) });
        const doc = { ...fresh, ...n };
        await setJson(chainKey(chain), doc);
        return doc;
      } finally {
        await unlock(lk);
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new HttpError(503, "Forma está ocupado renovando la conexión. Intenta de nuevo en unos segundos.");
}

export async function call(path, { method = "GET", json, chain = "data" } = {}) {
  const t = await getToken(chain);
  const headers = { Authorization: "Bearer " + t.access };
  if (json) headers["Content-Type"] = path.startsWith("/data/") ? "application/vnd.api+json" : "application/json";
  const r = await fetch(path.startsWith("http") ? path : BASE + path, { method, headers, body: json ? JSON.stringify(json) : undefined });
  const text = await r.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!r.ok) {
    // Texto de Autodesk para saber qué rechazó (permisos, nombre, carpeta…).
    const e0 = body && body.errors && body.errors[0];
    const det = String((e0 && (e0.detail || e0.title)) || (body && (body.reason || body.developerMessage || body.message || body.diagnostic || (typeof body === "string" ? body : ""))) || "").slice(0, 200);
    const msg = (r.status === 403 || r.status === 404
      ? "La cuenta conectada no tiene acceso en Forma a ese archivo o carpeta (o no puede subir archivos ahí), o la liga no es correcta."
      : `Forma respondió con un error (${r.status}).`) + (det ? " Autodesk: " + det : "");
    throw new HttpError(r.status === 401 ? 409 : 502, msg, body);
  }
  return body;
}

// Lee la liga que se copia de Forma Docs: https://acc.autodesk.com/docs/files/projects/<id>?...&entityId=urn:adsk.wipprod:dm.lineage:...
export function parseFormaLink(link) {
  let u;
  try { u = new URL(String(link || "").trim()); } catch { throw new HttpError(400, "Pega la liga completa del archivo IFC en Forma."); }
  const pm = /\/projects\/([0-9a-fA-F-]{36})/.exec(u.pathname);
  const entity = u.searchParams.get("entityId") || "";
  if (!pm || !/^urn:adsk\.wip[a-z]+:dm\.lineage:[A-Za-z0-9_-]+$/.test(entity)) {
    throw new HttpError(400, "La liga no trae el proyecto y el archivo. En Forma Docs abre el IFC y copia la liga desde la barra del navegador.");
  }
  return { projectId: "b." + pm[1].toLowerCase(), lineage: entity };
}

// Versión más reciente de un archivo de Docs.
export async function latestVersion(projectId, lineage) {
  const it = await call(`/data/v1/projects/${encodeURIComponent(projectId)}/items/${encodeURIComponent(lineage)}`);
  const tip = it && it.data && it.data.relationships && it.data.relationships.tip && it.data.relationships.tip.data;
  const ver = ((it && it.included) || []).find((x) => tip && x.id === tip.id) || null;
  if (!tip) throw new HttpError(502, "Forma no devolvió la versión del archivo.");
  const a = (ver && ver.attributes) || {};
  return {
    versionUrn: tip.id,
    versionNumber: a.versionNumber || null,
    fileName: a.displayName || a.name || (it.data.attributes && it.data.attributes.displayName) || "",
    fecha: a.lastModifiedTime || a.createTime || null,
  };
}

// Liga de una carpeta de Forma Docs: https://acc.autodesk.com/docs/files/projects/<id>?folderUrn=urn:adsk.wipprod:fs.folder:co.XXXX
export function parseFolderLink(link) {
  let u;
  try { u = new URL(String(link || "").trim()); } catch { throw new HttpError(400, "Pega la liga completa de la carpeta en Forma."); }
  const pm = /\/projects\/([0-9a-fA-F-]{36})/.exec(u.pathname);
  const folder = u.searchParams.get("folderUrn") || "";
  if (!pm || !/^urn:adsk\.wip[a-z]+:fs\.folder:co\.[A-Za-z0-9_-]+$/.test(folder)) {
    throw new HttpError(400, "La liga no trae el proyecto y la carpeta. En Forma Docs abre la carpeta y copia la liga desde la barra del navegador.");
  }
  return { projectId: "b." + pm[1].toLowerCase(), folderUrn: folder };
}

export async function folderInfo(projectId, folderUrn, chain = "data") {
  const f = await call(`/data/v1/projects/${encodeURIComponent(projectId)}/folders/${encodeURIComponent(folderUrn)}`, { chain });
  const a = (f && f.data && f.data.attributes) || {};
  return { nombre: a.displayName || a.name || "Carpeta" };
}

// Hub (cuenta de Forma) al que pertenece un proyecto; se guarda para no buscarlo cada vez.
async function hubDe(projectId, chain) {
  const k = key("forma", "hub", projectId);
  const guardado = await getJson(k);
  if (guardado) return guardado;
  const hubs = (await call("/project/v1/hubs", { chain })).data || [];
  for (const h of hubs) {
    try {
      await call(`/project/v1/hubs/${encodeURIComponent(h.id)}/projects/${encodeURIComponent(projectId)}`, { chain });
      await setJson(k, h.id);
      return h.id;
    } catch { /* no es de este hub */ }
  }
  throw new HttpError(404, "No se encontró el proyecto de Forma con esta cuenta de Autodesk.");
}

// Ruta de carpetas desde la más alta visible (Project Files) hasta la carpeta del IFC. No necesita el hub,
// así que funciona aunque Autodesk no deje listar los proyectos de la cuenta.
export async function rutaIfc(projectId, lineage, chain) {
  const P = encodeURIComponent(projectId);
  const nom = (f) => (f.attributes && (f.attributes.displayName || f.attributes.name)) || "Carpeta";
  let f = (await call(`/data/v1/projects/${P}/items/${encodeURIComponent(lineage)}/parent`, { chain })).data;
  const ruta = [];
  for (let i = 0; f && i < 30; i++) {
    ruta.unshift({ id: f.id, nombre: nom(f) });
    let padre = null;
    try { padre = (await call(`/data/v1/projects/${P}/folders/${encodeURIComponent(f.id)}/parent`, { chain })).data; } catch { padre = null; }
    if (!padre || (padre.attributes && padre.attributes.hidden)) break; // llegó a la raíz oculta del proyecto
    f = padre;
  }
  return ruta;
}
async function raizDesdeIfc(projectId, lineage, chain) {
  const ruta = await rutaIfc(projectId, lineage, chain);
  return ruta.length ? [ruta[0]] : [];
}

// Busca carpetas por nombre debajo de "desde" (hasta 4 niveles, sin recorrer todo el proyecto).
export async function buscarCarpetas(projectId, desde, texto, chain = "data") {
  const norm = (x) => String(x || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
  const q = norm(texto);
  const hallados = [];
  let nivel = [{ id: desde, ruta: [] }], listados = 0;
  for (let prof = 0; prof < 4 && nivel.length && listados < 60; prof++) {
    const siguiente = [];
    for (let i = 0; i < nivel.length && listados < 60; i += 6) {
      const lote = nivel.slice(i, i + 6);
      listados += lote.length;
      const hijos = await Promise.all(lote.map((n) => listarCarpetas(projectId, n.id, chain).catch(() => [])));
      lote.forEach((n, k) => hijos[k].forEach((h) => {
        const ruta = n.ruta.concat([{ id: h.id, nombre: h.nombre }]);
        if (norm(h.nombre).includes(q)) hallados.push({ id: h.id, nombre: h.nombre, ruta });
        siguiente.push({ id: h.id, ruta });
      }));
    }
    nivel = siguiente;
  }
  return hallados.slice(0, 50);
}

// Carpetas para el explorador: sin "padre", las carpetas principales del proyecto (Project Files, …).
export async function listarCarpetas(projectId, padre, chain = "data", { lineage } = {}) {
  const P = encodeURIComponent(projectId);
  const out = [];
  let url;
  if (!padre) {
    try {
      const hub = await hubDe(projectId, chain);
      url = `/project/v1/hubs/${encodeURIComponent(hub)}/projects/${P}/topFolders?excludeDeleted=true`;
    } catch (e) {
      if (!lineage) throw e;
      return raizDesdeIfc(projectId, lineage, chain);
    }
  } else {
    url = `/data/v1/projects/${P}/folders/${encodeURIComponent(padre)}/contents?filter[type]=folders&page[limit]=200`;
  }
  for (let i = 0; url && i < 20; i++) {
    const r = await call(url, { chain });
    for (const f of (r && r.data) || []) {
      const a = f.attributes || {};
      if (f.type !== "folders" || a.hidden) continue;
      out.push({ id: f.id, nombre: a.displayName || a.name || "Carpeta" });
    }
    url = r && r.links && r.links.next && r.links.next.href;
  }
  return out.sort((a, b) => a.nombre.localeCompare(b.nombre, "es", { numeric: true }));
}

// Sube un archivo a una carpeta de Docs. Si ya existe uno con el mismo nombre, se guarda como versión nueva.
export async function subirArchivo(projectId, folderUrn, nombre, bytes, chain = "data") {
  const P = encodeURIComponent(projectId);
  // Cada paso con su nombre, para que el error diga dónde falló.
  const paso = async (txt, fn) => {
    try { return await fn(); } catch (e) { if (e instanceof HttpError) e.message = `Al ${txt}: ${e.message}`; throw e; }
  };
  // 1) Espacio de almacenamiento en la carpeta.
  const st = await paso("reservar espacio en la carpeta", () => call(`/data/v1/projects/${P}/storage`, { method: "POST", chain, json: {
    jsonapi: { version: "1.0" },
    data: { type: "objects", attributes: { name: nombre }, relationships: { target: { data: { type: "folders", id: folderUrn } } } },
  } }));
  const objId = st && st.data && st.data.id; // urn:adsk.objects:os.object:<bucket>/<objeto>
  const m = /^urn:adsk\.objects:os\.object:([^/]+)\/(.+)$/.exec(objId || "");
  if (!m) throw new HttpError(502, "Forma no devolvió dónde guardar el archivo.");
  const oss = `/oss/v2/buckets/${encodeURIComponent(m[1])}/objects/${encodeURIComponent(m[2])}/signeds3upload`;
  // 2) Liga firmada, 3) subida directa y 4) cierre de la subida.
  await paso("subir el archivo", async () => {
    const sig = await call(oss, { chain });
    const put = await fetch(sig.urls[0], { method: "PUT", body: bytes });
    if (!put.ok) throw new HttpError(502, `No se pudo subir el archivo a Forma (${put.status}).`);
    await call(oss, { method: "POST", chain, json: { uploadKey: sig.uploadKey } });
  });
  // 5) ¿Ya existe un archivo con ese nombre en la carpeta?
  const cont = await paso("revisar la carpeta", () => call(`/data/v1/projects/${P}/folders/${encodeURIComponent(folderUrn)}/contents?filter[type]=items&filter[attributes.displayName]=${encodeURIComponent(nombre)}`, { chain }));
  const existente = ((cont && cont.data) || []).find((x) => x.attributes && x.attributes.displayName === nombre);
  const storage = { data: { type: "objects", id: objId } };
  const ext = (t) => ({ type: t, version: "1.0" });
  if (existente) {
    const v = await paso("guardar la versión nueva", () => call(`/data/v1/projects/${P}/versions`, { method: "POST", chain, json: {
      jsonapi: { version: "1.0" },
      data: { type: "versions", attributes: { name: nombre, extension: ext("versions:autodesk.bim360:File") },
        relationships: { item: { data: { type: "items", id: existente.id } }, storage } },
    } }));
    return { nombre, version: (v && v.data && v.data.attributes && v.data.attributes.versionNumber) || null, nuevo: false };
  }
  await paso("registrar el archivo en la carpeta", () => call(`/data/v1/projects/${P}/items`, { method: "POST", chain, json: {
    jsonapi: { version: "1.0" },
    data: { type: "items", attributes: { displayName: nombre, extension: ext("items:autodesk.bim360:File") },
      relationships: { tip: { data: { type: "versions", id: "1" } }, parent: { data: { type: "folders", id: folderUrn } } } },
    included: [{ type: "versions", id: "1", attributes: { name: nombre, extension: ext("versions:autodesk.bim360:File") }, relationships: { storage } }],
  } }));
  return { nombre, version: 1, nuevo: true };
}

export const b64url = (s) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// ---------- Versión visible del IFC ----------
// Forma puede marcar una versión como procesada sin que el visor (Model Derivative) tenga aún su derivado.
// Aquí se revisa el manifest de cada versión y se elige la más reciente que sí se puede ver.

// URN (base64url) del derivado de una versión: el que Forma indica en la versión; si no, el de la propia versión.
const urnDerivado = (v) => {
  const d = v && v.relationships && v.relationships.derivatives && v.relationships.derivatives.data;
  return (d && d.id) || b64url(v.id);
};

// Estado del derivado: "listo", "procesando", "fallo" o "sin" (Autodesk no tiene derivado: 404).
export async function estadoDerivado(urn) {
  const t = await getToken("view");
  const r = await fetch(`${BASE}/modelderivative/v2/designdata/${encodeURIComponent(urn)}/manifest`, { headers: { Authorization: "Bearer " + t.access } });
  if (r.status === 404) return { estado: "sin" };
  if (!r.ok) throw new HttpError(502, `Forma respondió con un error (${r.status}) al revisar el modelo.`);
  const m = await r.json().catch(() => ({}));
  const tieneVista = JSON.stringify(m.derivatives || []).includes('"role":"3d"') || JSON.stringify(m.derivatives || []).includes('"role":"graphics"');
  if (m.status === "success" && tieneVista) return { estado: "listo" };
  if (m.status === "failed" || m.status === "timeout" || (m.status === "success" && !tieneVista)) return { estado: "fallo" };
  return { estado: "procesando", progreso: m.progress || "" };
}

// Versiones del IFC (de la más nueva a la más vieja) y la más reciente que el visor puede mostrar.
// Revisa como máximo `max` versiones para no tardar.
export async function versionVisible(projectId, lineage, max = 6) {
  const r = await call(`/data/v1/projects/${encodeURIComponent(projectId)}/items/${encodeURIComponent(lineage)}/versions`);
  const vs = ((r && r.data) || []).slice().sort((a, b) => ((b.attributes || {}).versionNumber || 0) - ((a.attributes || {}).versionNumber || 0));
  const info = (v) => {
    const a = v.attributes || {};
    return { versionUrn: v.id, derivUrn: urnDerivado(v), versionNumber: a.versionNumber || null, fileName: a.displayName || a.name || "", fecha: a.lastModifiedTime || a.createTime || null };
  };
  let pendiente = null;
  for (const v of vs.slice(0, max)) {
    const i = info(v);
    const e = await estadoDerivado(i.derivUrn);
    if (e.estado === "listo") return { lista: i, pendiente };
    if (!pendiente) {
      pendiente = { version: i.versionNumber, archivo: i.fileName, fecha: i.fecha, estado: e.estado, progreso: e.progreso || "" };
      // Autodesk no tiene la vista de la versión más nueva: se le pide que la convierta.
      if (e.estado === "sin") Object.assign(pendiente, await pedirConversion(i.derivUrn));
    }
  }
  return { lista: null, pendiente };
}

// Pide a Model Derivative convertir una versión para el visor. Se pide una sola vez cada 6 horas por versión.
// Requiere que la conexión de Forma tenga data:write (si es anterior, hay que volver a conectar).
async function pedirConversion(urn) {
  const t = await getJson(chainKey("data"));
  if (!t || !String(t.scope || "").split(" ").includes("data:write")) return { nota: "reconectar" };
  const k = key("forma", "conversion", urn);
  const antes = await getJson(k);
  if (antes && Date.now() - Date.parse(antes.at) < 6 * 3600 * 1000) return { estado: "convirtiendo", pedida: antes.at };
  try {
    const job = (type) => call("/modelderivative/v2/designdata/job", {
      method: "POST",
      json: { input: { urn }, output: { formats: [{ type, views: ["2d", "3d"] }] } },
    });
    // 406 = Autodesk no acepta ese formato de salida para el archivo: se intenta con el formato anterior (svf).
    try { await job("svf2"); } catch (e) { if (!/\(406\)/.test(String(e && e.message))) throw e; await job("svf"); }
    const at = new Date().toISOString();
    await setJson(k, { at });
    return { estado: "convirtiendo", pedida: at };
  } catch (err) {
    return { nota: "error", detalle: String((err && err.message) || err).slice(0, 200) };
  }
}
