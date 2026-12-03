// Datos de la obra: nombre y modelo IFC en Forma.
//   GET  /api/obra                               cualquier usuario con sesión
//   GET  /api/obra?revisar=1                     admin: además dice si en Forma hay una versión más nueva del IFC
//   POST /api/obra {action:"nombre", nombre}     admin
//   POST /api/obra {action:"modelo", url}        admin: liga del IFC en Forma Docs
//   POST /api/obra {action:"actualizar"}         admin: toma la versión más reciente del IFC
//   POST /api/obra {action:"unidad", unidad}     admin: "elemento" o "ensamble" (assemblies del IFC)
//   POST /api/obra {action:"carpeta", url, contratista?}  admin: carpeta de Forma para los generadores
//        (con contratista: la de ese contratista; url vacía la quita; sin contratista: la carpeta general)
import { route, readJson, HttpError, cleanText } from "../lib/http.js";
import { key, getJson, setJson } from "../lib/store.js";
import { requireUser, can } from "../lib/users.js";
import { guardarNombreProyecto, listaProyectos } from "./proyectos.js";
import { conProyecto } from "../lib/proyecto.js";
import { formaStatus, parseFormaLink, latestVersion, parseFolderLink, folderInfo, b64url, versionVisible } from "../lib/forma.js";

const AUTO_MIN = 10; // cada cuántos minutos, como máximo, se busca sola una versión nueva del IFC

// Pone en la obra la versión más reciente del IFC que el visor ya puede mostrar
// y anota la más nueva que todavía no está lista (pendiente).
async function tomarVersionVisible(o) {
  const { lista, pendiente } = await versionVisible(o.projectId, o.lineage);
  o.pendiente = pendiente && (!lista || (pendiente.version || 0) > (lista.versionNumber || 0)) ? pendiente : null;
  if (lista && (lista.versionUrn !== o.versionUrn || lista.derivUrn !== o.derivUrn)) {
    if (!/\.ifc$/i.test(lista.fileName)) throw new HttpError(400, `El archivo "${lista.fileName}" no es un IFC.`);
    Object.assign(o, lista, { actualizado: new Date().toISOString() });
    return true;
  }
  return false;
}

const OBRA = () => key("obra");

// Revisión programada (Cron de Cloudflare, en la noche y antes de la junta): en cada proyecto pide la conversión
// del IFC nuevo y cambia a la versión más reciente que ya se puede ver, sin que nadie abra la app.
export async function revisionProgramada() {
  const out = [];
  for (const p of await listaProyectos()) {
    await conProyecto(p.id, async () => {
      const o = (await getJson(OBRA())) || {};
      if (!o.projectId || !o.lineage) return;
      try {
        const cambio = await tomarVersionVisible(o);
        if (cambio) o.actualizadoPor = "automático";
        out.push({ proyecto: p.id, version: o.versionNumber, pendiente: o.pendiente && o.pendiente.version, cambio });
      } catch (e) {
        out.push({ proyecto: p.id, error: String((e && e.message) || e).slice(0, 200) });
        return;
      }
      o.revisadoAuto = new Date().toISOString();
      await setJson(OBRA(), o);
    });
  }
  return out;
}

export default route(["GET", "POST"], async (req, res) => {
  if (req.method === "GET") {
    const me = await requireUser(req);
    const o = (await getJson(OBRA())) || {};
    // Actualización automática: al abrir la app se usa la versión más reciente del IFC que ya se puede ver
    // (así, a la hora de la junta, aparece la exportada la noche anterior sin que nadie la cambie a mano).
    if (o.projectId && o.lineage && Date.now() - (o.revisadoAuto ? Date.parse(o.revisadoAuto) : 0) > AUTO_MIN * 60000) {
      o.revisadoAuto = new Date().toISOString();
      try {
        if (await tomarVersionVisible(o)) o.actualizadoPor = "automático";
      } catch { /* sin conexión con Forma: se queda la versión actual */ }
      await setJson(OBRA(), o);
    }
    const out = {
      nombre: o.nombre || "Obra sin nombre",
      unidad: o.unidad === "ensamble" ? "ensamble" : "elemento", // qué cuenta como pieza: el elemento o el ensamble del IFC
      modelo: o.versionUrn
        ? { urn: o.derivUrn || b64url(o.versionUrn), version: o.versionNumber, archivo: o.fileName, fecha: o.fecha, actualizado: o.actualizado }
        : null,
      pendiente: o.pendiente || null, // versión más nueva que Autodesk aún no deja ver
      carpeta: o.carpeta ? { nombre: o.carpeta.nombre, ruta: o.carpeta.ruta || [] } : null,
      carpetas: Object.fromEntries(Object.entries(o.carpetas || {}).map(([c, x]) => [c, { nombre: x.nombre, ruta: x.ruta || [] }])),
    };
    if (can(me, "administrar")) {
      out.forma = await formaStatus();
      out.formaUrl = o.formaUrl || "";
      out.carpetaUrl = (o.carpeta && o.carpeta.url) || "";
      // ¿Hay una versión más nueva del IFC en Forma? (no cambia nada; solo avisa)
      if (req.query && req.query.revisar && o.projectId && o.lineage) {
        try {
          const v = await latestVersion(o.projectId, o.lineage);
          if (v.versionUrn !== o.versionUrn && (v.versionNumber || 0) > (o.versionNumber || 0) && !(o.pendiente && o.pendiente.version === v.versionNumber)) {
            out.nueva = { version: v.versionNumber, archivo: v.fileName, fecha: v.fecha };
          }
        } catch { /* sin conexión con Forma: no se avisa */ }
      }
      out.carpetasUrl = Object.fromEntries(Object.entries(o.carpetas || {}).map(([c, x]) => [c, x.url]));
    }
    res.status(200).json(out);
    return;
  }

  const me = await requireUser(req, "administrar");
  const body = await readJson(req);
  const o = (await getJson(OBRA())) || {};

  if (body.action === "nombre") {
    o.nombre = cleanText(body.nombre, 120, "El nombre de la obra", { required: true });
    await guardarNombreProyecto(o.nombre);
  } else if (body.action === "unidad") {
    if (!["elemento", "ensamble"].includes(body.unidad)) throw new HttpError(400, "Elige elemento o ensamble.");
    o.unidad = body.unidad;
  } else if (body.action === "modelo" || body.action === "actualizar") {
    const link = body.action === "modelo" ? cleanText(body.url, 2000, "La liga", { required: true }) : o.formaUrl;
    if (!link) throw new HttpError(400, "Primero pega la liga del IFC en Forma.");
    const { projectId, lineage } = parseFormaLink(link);
    const v = await latestVersion(projectId, lineage);
    if (!/\.ifc$/i.test(v.fileName)) throw new HttpError(400, `El archivo "${v.fileName}" no es un IFC.`);
    Object.assign(o, { formaUrl: link, projectId, lineage, ...v, derivUrn: null, actualizado: new Date().toISOString(), actualizadoPor: me.email });
    // Si la última versión todavía no se puede ver, se usa la más reciente que sí (y se anota la pendiente).
    try { await tomarVersionVisible(o); } catch { /* sin revisar el visor: se queda la última versión */ }
    o.revisadoAuto = new Date().toISOString();
  } else if (body.action === "carpeta") {
    const contratista = cleanText(body.contratista, 60, "El contratista").toUpperCase();
    const url = cleanText(body.url, 2000, "La liga", { required: !contratista });
    if (contratista && !url) {
      if (o.carpetas) delete o.carpetas[contratista]; // vuelve a usar la carpeta general
    } else {
      const { projectId, folderUrn } = parseFolderLink(url);
      const { nombre } = await folderInfo(projectId, folderUrn);
      const c = { url, projectId, folderUrn, nombre, actualizado: new Date().toISOString(), por: me.email };
      if (contratista) o.carpetas = { ...(o.carpetas || {}), [contratista]: c };
      else o.carpeta = c;
    }
  } else {
    throw new HttpError(400, "Acción no reconocida.");
  }
  await setJson(OBRA(), o);
  res.status(200).json({ ok: true });
});
