// Descarga los precios oficiales (MITECO), genera un JSON compacto para la app
// y mantiene un historial diario de 90 días.
// Uso: node scripts/build-data.mjs --out app/data --hist .datos [--input fichero.json]
import fs from 'node:fs/promises';
import path from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1]]);
    return acc;
  }, [])
);
const OUT = args.out || 'app/data';
const HIST = args.hist || '.datos';
const DIAS_HIST = 90;
// En diciembre de 2026 el Ministerio cambió de dirección: la antigua (sedeaplicaciones.minetur.gob.es)
// da error 503 y la nueva (energia.serviciosmin.gob.es) a veces devuelve la lista de hoy vacía.
// Probamos varias fuentes oficiales por orden; el histórico da los precios completos del último día cerrado.
const HOSTS = [
  'https://energia.serviciosmin.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/',
  'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/',
];
const PREV_URL = args.prev; // copia publicada anteriormente (por si todo falla)

function diaMadrid(menosDias) {
  // fecha dd-mm-aaaa en horario peninsular
  const d = new Date(Date.now() - menosDias * 86400000);
  const [y, m, dd] = d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' }).split('-');
  return `${dd}-${m}-${y}`;
}
function fuentes() {
  const f = [];
  for (const h of HOSTS) f.push({ url: h + 'EstacionesTerrestres/', tipo: 'hoy' });
  for (const dias of [1, 2])
    for (const h of HOSTS) f.push({ url: h + 'EstacionesTerrestresHist/' + diaMadrid(dias), tipo: 'historico' });
  return f;
}

// clave corta -> campo de la API
export const FUELS = {
  g95: 'Precio Gasolina 95 E5',
  g95p: 'Precio Gasolina 95 E5 Premium',
  e10: 'Precio Gasolina 95 E10',
  g98: 'Precio Gasolina 98 E5',
  dsl: 'Precio Gasoleo A',
  dslp: 'Precio Gasoleo Premium',
  hvo: 'Precio Diésel Renovable',
  glp: 'Precio Gases licuados del petróleo',
  gnc: 'Precio Gas Natural Comprimido',
  adb: 'Precio Adblue',
};
const FUEL_KEYS = Object.keys(FUELS);
const HIST_FUELS = ['g95', 'g98', 'dsl', 'dslp'];

const num = (s) => {
  if (s == null || s === '') return null;
  const n = parseFloat(String(s).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};

async function pedir(url) {
  const r = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'gasolineras-pwa (GitHub Actions)' },
    signal: AbortSignal.timeout(120000),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = JSON.parse((await r.text()).replace(/^\uFEFF/, ''));
  const n = Array.isArray(j.ListaEESSPrecio) ? j.ListaEESSPrecio.length : 0;
  if (n < 1000) throw new Error(`respuesta incompleta (${n} estaciones)`);
  return j;
}

async function descargar() {
  if (args.input) return JSON.parse((await fs.readFile(args.input, 'utf8')).replace(/^\uFEFF/, ''));
  for (let ronda = 1; ronda <= 2; ronda++) {
    for (const f of fuentes()) {
      try {
        const j = await pedir(f.url);
        console.log(`OK: ${f.url} (${j.ListaEESSPrecio.length} estaciones, ${j.Fecha})`);
        j._fuente = f.tipo;
        return j;
      } catch (e) {
        console.warn(`Falla ${f.url}: ${e.message}`);
      }
    }
    if (ronda === 1) await new Promise((res) => setTimeout(res, 20000));
  }
  return null;
}

// Si el Ministerio no responde: se vuelve a publicar la última copia buena (no se rompe la web).
async function conservarAnterior() {
  await fs.mkdir(OUT, { recursive: true });
  let txt = null;
  try {
    txt = await fs.readFile(path.join(HIST, 'stations.json'), 'utf8');
  } catch {}
  if (!txt && PREV_URL) {
    try {
      const r = await fetch(PREV_URL, { signal: AbortSignal.timeout(60000) });
      if (r.ok) txt = await r.text();
    } catch {}
  }
  if (txt) await fs.writeFile(path.join(OUT, 'stations.json'), txt);
  try {
    await fs.cp(path.join(HIST, 'hist'), path.join(OUT, 'hist'), { recursive: true });
    await fs.copyFile(path.join(HIST, 'resumen.json'), path.join(OUT, 'resumen.json'));
  } catch {}
  console.log(
    `::warning::El Ministerio no ha dado precios. Se publica la copia anterior${txt ? ' (' + JSON.parse(txt).fecha + ')' : ' (no había copia: la app los pedirá directamente)'}.`
  );
}

async function leerJSON(f, def) {
  try {
    return JSON.parse(await fs.readFile(f, 'utf8'));
  } catch {
    return def;
  }
}

function fechaISO(fechaApi) {
  // "08/11/2026 17:21:26" -> "2026-11-08"
  const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(fechaApi || '');
  return m ? `${m[3]}-${m[2]}-${m[1]}` : new Date().toISOString().slice(0, 10);
}

const media = (arr) => {
  const v = arr.filter((x) => x != null);
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
};

async function main() {
  const api = await descargar();
  if (!api) return conservarAnterior();
  const lista = api.ListaEESSPrecio;
  const hoy = fechaISO(api.Fecha);
  const provs = {};
  const est = [];

  for (const e of lista) {
    const lat = num(e['Latitud']);
    const lon = num(e['Longitud (WGS84)']);
    if (lat == null || lon == null) continue;
    const precios = FUEL_KEYS.map((k) => {
      const p = num(e[FUELS[k]]);
      return p ? Math.round(p * 1000) : 0; // milésimas de euro
    });
    if (!precios.some(Boolean)) continue;
    provs[e['IDProvincia']] = e['Provincia'];
    est.push([
      Number(e['IDEESS']),
      (e['Rótulo'] || '').trim(),
      Math.round(lat * 1e5) / 1e5,
      Math.round(lon * 1e5) / 1e5,
      (e['Dirección'] || '').trim(),
      (e['Localidad'] || e['Municipio'] || '').trim(),
      e['C.P.'] || '',
      e['IDProvincia'],
      (e['Horario'] || '').trim(),
      e['Margen'] || '',
      ...precios,
    ]);
  }

  await fs.mkdir(OUT, { recursive: true });
  const salida = {
    fecha: api.Fecha,
    fuente: api._fuente || 'hoy', // 'historico' = último día completo (el del momento no estaba disponible)
    generado: new Date().toISOString(),
    campos: ['id', 'rotulo', 'lat', 'lon', 'dir', 'loc', 'cp', 'prov', 'horario', 'margen', ...FUEL_KEYS],
    fuels: FUEL_KEYS,
    provs,
    est,
  };
  await fs.writeFile(path.join(OUT, 'stations.json'), JSON.stringify(salida));
  // copia de seguridad en la rama data, por si otro día falla el Ministerio
  await fs.mkdir(HIST, { recursive: true });
  await fs.writeFile(path.join(HIST, 'stations.json'), JSON.stringify(salida));
  console.log(`stations.json: ${est.length} estaciones (${api.Fecha})`);

  // ---------- Historial ----------
  const HDIR = path.join(HIST, 'hist');
  await fs.mkdir(HDIR, { recursive: true });
  const idx = Object.fromEntries(HIST_FUELS.map((k) => [k, 10 + FUEL_KEYS.indexOf(k)]));
  const porProv = {};
  for (const r of est) (porProv[r[7]] ||= []).push(r);

  const resumen = await leerJSON(path.join(HIST, 'resumen.json'), { d: [], nac: {}, prov: {} });
  if (resumen.d.length && hoy < resumen.d[resumen.d.length - 1]) {
    // datos de un día anterior al último guardado (p. ej. histórico tras un día bueno): no tocar el historial
    await fs.mkdir(path.join(OUT, 'hist'), { recursive: true });
    await fs.cp(HDIR, path.join(OUT, 'hist'), { recursive: true });
    await fs.copyFile(path.join(HIST, 'resumen.json'), path.join(OUT, 'resumen.json'));
    console.log(`Historial sin cambios (los datos son del ${hoy})`);
    return;
  }
  const nuevoDia = resumen.d[resumen.d.length - 1] !== hoy;
  const recorta = (a) => a.slice(-DIAS_HIST);
  const pon = (arr, v, len) => {
    // asegura longitud len-1 rellenando con null y pone v en la última posición
    arr = arr || [];
    while (arr.length < len - 1) arr.push(null);
    arr = arr.slice(0, len - 1);
    arr.push(v);
    return arr;
  };
  const fechas = nuevoDia ? recorta([...resumen.d, hoy]) : resumen.d;
  const corte = nuevoDia && resumen.d.length + 1 > DIAS_HIST ? 1 : 0;
  const L = fechas.length;
  const ajusta = (arr) => (corte ? (arr || []).slice(corte) : arr || []).slice(0, nuevoDia ? L - 1 : L - 1);

  const nac = {};
  for (const k of HIST_FUELS) nac[k] = [];

  for (const [pid, filas] of Object.entries(porProv)) {
    const f = path.join(HDIR, `p${pid}.json`);
    const h = await leerJSON(f, { d: [], s: {} });
    const s = {};
    const vistos = new Set();
    for (const r of filas) {
      const id = r[0];
      vistos.add(String(id));
      const prev = h.s[id] || {};
      const obj = {};
      for (const k of HIST_FUELS) {
        const v = r[idx[k]] || null;
        if (v == null && !prev[k]) continue;
        obj[k] = pon(ajusta(prev[k]), v, L);
      }
      if (Object.keys(obj).length) s[id] = obj;
    }
    // conservar estaciones que hoy no aparecen (si aún tienen datos en la ventana)
    for (const [id, prev] of Object.entries(h.s)) {
      if (vistos.has(id)) continue;
      const obj = {};
      for (const k of HIST_FUELS) {
        if (!prev[k]) continue;
        const a = pon(ajusta(prev[k]), null, L);
        if (a.some((x) => x != null)) obj[k] = a;
      }
      if (Object.keys(obj).length) s[id] = obj;
    }
    await fs.writeFile(f, JSON.stringify({ d: fechas, s }));

    const pr = (resumen.prov[pid] ||= {});
    for (const k of HIST_FUELS) {
      const vals = filas.map((r) => r[idx[k]] || null);
      pr[k] = pon(ajusta(pr[k]), media(vals), L);
      nac[k].push(...vals);
    }
  }
  for (const k of HIST_FUELS) resumen.nac[k] = pon(ajusta(resumen.nac[k]), media(nac[k]), L);
  resumen.d = fechas;
  await fs.writeFile(path.join(HIST, 'resumen.json'), JSON.stringify(resumen));

  // Copiar historial a la web
  await fs.mkdir(path.join(OUT, 'hist'), { recursive: true });
  await fs.cp(HDIR, path.join(OUT, 'hist'), { recursive: true });
  await fs.copyFile(path.join(HIST, 'resumen.json'), path.join(OUT, 'resumen.json'));
  console.log(`Historial: ${L} días (último ${hoy})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
