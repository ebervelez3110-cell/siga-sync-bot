const { chromium } = require('playwright');
const { createClient } = require('@supabase/supabase-js');

// Control por ciclo + soporte multi-ciclo cada 4 min (v5.3 Resiliente Dual Supabase)
const CYCLE_TIMEOUT_MS = 120000;
let activeBrowser = null;

function parseArgInt(flag, defVal) {
  const prefix = flag + '=';
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i].indexOf(prefix) === 0) {
      const n = parseInt(process.argv[i].slice(prefix.length), 10);
      if (!isNaN(n) && n > 0) return n;
    }
  }
  return defVal;
}
const MAX_CYCLES = parseArgInt('--cycles', parseInt(process.env.SYNC_CYCLES || '1', 10) || 1);
const INTERVAL_MIN = parseArgInt('--interval-min', parseInt(process.env.SYNC_INTERVAL_MIN || '4', 10) || 4);

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim();
const SUPABASE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('Faltan variables de entorno SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}

const SUPABASE_URL_2 = (process.env.SUPABASE_URL_2 || '').trim();
const SUPABASE_KEY_2 = (process.env.SUPABASE_SERVICE_ROLE_KEY_2 || '').trim();

const clientes = [{ idx: 1, url: SUPABASE_URL, sb: createClient(SUPABASE_URL, SUPABASE_KEY) }];
if (SUPABASE_URL_2 && SUPABASE_KEY_2) {
  if (/^https?:\/\//i.test(SUPABASE_URL_2)) {
    clientes.push({ idx: 2, url: SUPABASE_URL_2, sb: createClient(SUPABASE_URL_2, SUPABASE_KEY_2) });
    console.log('Modo Dual activo: sincronizando hacia 2 proyectos Supabase.');
  } else {
    console.error('Aviso: SUPABASE_URL_2 no es una URL valida (debe empezar con https://). Se omitira proyecto #2.');
  }
} else {
  console.log('Aviso: SUPABASE_URL_2 o SUPABASE_SERVICE_ROLE_KEY_2 no configurados en el workflow. Solo se sincronizara proyecto #1.');
}

// Coordenadas del Aeropuerto Internacional Jorge Chavez (LIM)
const LIM_LAT = -12.0219;
const LIM_LON = -77.1143;

function decodificarJwtExp(urlStr) {
  try {
    const u = new URL(urlStr);
    const p = u.searchParams.get('p');
    if (!p) return null;
    const parts = p.split('.');
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    return json.exp ? new Date(json.exp * 1000) : null;
  } catch (e) {
    return null;
  }
}

function parseHoraFecha(rawText, fallbackFechaIso) {
  const txt = String(rawText || '').replace(/\s+/g, ' ').trim();
  const mTime = txt.match(/(\d{2}:\d{2})/);
  if (!mTime) return null;
  const hora = mTime[1];
  const mDate = txt.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  let fecha = fallbackFechaIso;
  if (mDate) {
    fecha = mDate[3] + '-' + mDate[2] + '-' + mDate[1];
  }
  const horaTs = fecha + 'T' + hora + ':00-05:00';
  return { hora: hora, fecha: fecha, horaTs: horaTs };
}

function fechaHoyLima() {
  const now = new Date();
  const lima = new Date(now.getTime() - 5 * 3600 * 1000);
  return lima.toISOString().slice(0, 10);
}

function horaLimaDesdeMs(ms) {
  const lima = new Date(ms - 5 * 3600 * 1000);
  const hh = String(lima.getUTCHours()).padStart(2, '0');
  const mm = String(lima.getUTCMinutes()).padStart(2, '0');
  return hh + ':' + mm;
}

function distanciaNm(lat1, lon1, lat2, lon2) {
  const R = 3440.065;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function limpiarClave(s) {
  return String(s || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
}

async function consultarRadarAbiertoLima() {
  const urls = [
    'https://api.airplanes.live/v2/point/' + LIM_LAT + '/' + LIM_LON + '/250',
    'https://api.adsb.lol/v2/lat/' + LIM_LAT + '/lon/' + LIM_LON + '/dist/250'
  ];
  for (let i = 0; i < urls.length; i++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(function () { ctrl.abort(); }, 9000);
      const res = await fetch(urls[i], {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'SAASA-PBB-Sync/5.2' }
      });
      clearTimeout(t);
      if (!res.ok) continue;
      const data = await res.json();
      const list = Array.isArray(data && data.ac) ? data.ac : [];
      console.log('Radar ADS-B (' + (i === 0 ? 'airplanes.live' : 'adsb.lol') + '): ' + list.length + ' aeronaves.');
      return list;
    } catch (e) {
      console.log('Aviso radar fuente ' + (i + 1) + ': ' + (e && e.message ? e.message : e));
    }
  }
  return [];
}

function construirIndiceRadar(acList) {
  const byReg = {};
  const byNum = {};
  for (let i = 0; i < acList.length; i++) {
    const a = acList[i];
    if (!a || typeof a.lat !== 'number' || typeof a.lon !== 'number') continue;
    const reg = limpiarClave(a.r);
    if (reg) byReg[reg] = a;
    const fl = limpiarClave(a.flight);
    if (fl) {
      byNum[fl] = a;
      const m = fl.match(/(\d{3,4})$/);
      if (m && (fl.indexOf('LPE') === 0 || fl.indexOf('LAN') === 0 || fl.indexOf('TAM') === 0 || fl.indexOf('LNE') === 0 || fl.indexOf('LCO') === 0 || fl.indexOf('LA') === 0)) {
        byNum['LA' + m[1]] = a;
      }
    }
  }
  return { byReg: byReg, byNum: byNum };
}

function calcularEtaRadarParaLlegada(reg, idxRadar) {
  const nowMs = Date.now();
  if (reg.hora_ts) {
    const diffH = (new Date(reg.hora_ts).getTime() - nowMs) / 3600000;
    if (diffH < -0.5 || diffH > 4.5) return null;
  }

  const kMat = limpiarClave(reg.matricula);
  const kVu = limpiarClave(reg.vuelo);
  const ac = (kMat && idxRadar.byReg[kMat]) || (kVu && idxRadar.byNum[kVu]) || null;
  if (!ac) return null;

  const dist = distanciaNm(ac.lat, ac.lon, LIM_LAT, LIM_LON);
  const gs = typeof ac.gs === 'number' ? ac.gs : 0;
  const alt = ac.alt_baro === 'ground' ? 0 : (typeof ac.alt_baro === 'number' ? ac.alt_baro : 9999);

  if (ac.alt_baro === 'ground' || (dist <= 2.5 && alt < 1500 && gs < 70)) {
    return {
      radar_eta: horaLimaDesdeMs(nowMs),
      radar_estado: 'En pista / Rodaje'
    };
  }

  if (gs < 65) return null;

  const velEff = dist < 40 ? Math.max(140, Math.min(gs, 210)) : Math.max(220, Math.min(gs, 480));
  const minRest = Math.max(1, Math.round((dist / velEff) * 60 + 3));
  const etaMs = nowMs + minRest * 60000;
  const etaStr = horaLimaDesdeMs(etaMs);
  const distRnd = Math.round(dist);
  const est = minRest <= 15
    ? ('Aprox. ~' + minRest + ' min (' + distRnd + ' NM)')
    : ('En ruta ~' + minRest + ' min (' + distRnd + ' NM)');

  return {
    radar_eta: etaStr,
    radar_estado: est
  };
}

async function actualizarEstadoConfig(patch, targetClientes) {
  const list = targetClientes || clientes;
  const payload = Object.assign({ id: 'LIM', updated_at: new Date().toISOString() }, patch);
  for (let i = 0; i < list.length; i++) {
    try {
      const r = await list[i].sb.from('siga_config').upsert(payload, { onConflict: 'id' });
      if (r.error) console.log('Aviso siga_config proyecto #' + list[i].idx + ': ' + r.error.message);
    } catch (e) {
      console.log('Aviso siga_config proyecto #' + list[i].idx + ': ' + (e && e.message ? e.message : e));
    }
  }
}

async function esperarTablaVuelos(page) {
  for (let intento = 1; intento <= 2; intento++) {
    try {
      await page.waitForFunction(function () {
        const txt = document.body ? document.body.innerText : '';
        return /\b[A-Z0-9]{2}\d{3,4}\b/.test(txt);
      }, null, { timeout: 35000 });
      return true;
    } catch (e) {
      const preview = await page.evaluate(function () {
        return (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').trim().slice(0, 260);
      }).catch(function () { return ''; });
      console.log('Intento ' + intento + ' sin vuelos aun. Texto visible: ' + preview);
      if (/expir|vencid|inval|unauthor|acceso|token/i.test(preview)) {
        throw new Error('Link SIGA expirado o rechazado por servidor: ' + preview);
      }
      if (intento === 1) {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 35000 });
      } else {
        throw new Error('Timeout esperando vuelos en SIGA. Texto: ' + (preview || '(pantalla en blanco)'));
      }
    }
  }
  return false;
}

async function leerSnapshotTabla(page) {
  return await page.evaluate(function () {
    function clean(s) {
      return String(s || '').replace(/\s+/g, ' ').trim();
    }
    const bodyTxt = document.body ? document.body.innerText : '';
    const mItems = bodyTxt.match(/(\d+)\s+ITEMS/i);
    const totalItemsReportado = mItems ? parseInt(mItems[1], 10) : null;

    const tables = Array.from(document.querySelectorAll('table'));
    let mainTable = null;
    let maxRows = 0;
    for (let i = 0; i < tables.length; i++) {
      const count = tables[i].querySelectorAll('tbody tr').length;
      if (count > maxRows) {
        maxRows = count;
        mainTable = tables[i];
      }
    }

    let rows = [];
    let headers = [];

    if (mainTable && maxRows > 0) {
      rows = Array.from(mainTable.querySelectorAll('tbody tr'))
        .map(function (tr) {
          return Array.from(tr.querySelectorAll('td')).map(function (td) { return clean(td.innerText); });
        })
        .filter(function (r) { return r.length >= 4; });

      const candidateHeaderRows = Array.from(mainTable.querySelectorAll('thead tr'))
        .concat(Array.from(document.querySelectorAll('table thead tr')));

      const colCount = rows[0] ? rows[0].length : 0;
      let bestH = [];
      let bestScore = -1;
      for (let j = 0; j < candidateHeaderRows.length; j++) {
        const hs = Array.from(candidateHeaderRows[j].querySelectorAll('th, td'))
          .map(function (el) { return clean(el.innerText).toUpperCase(); });
        if (!hs.length) continue;
        let score = 0;
        if (hs.some(function (h) { return h.indexOf('VUELO') >= 0 || h === 'VOO'; })) score += 5;
        if (hs.some(function (h) { return h.indexOf('ETA') >= 0; })) score += 3;
        if (hs.some(function (h) { return h.indexOf('ETD') >= 0; })) score += 3;
        if (hs.some(function (h) { return h.indexOf('PREFIX') >= 0 || h.indexOf('MATR') >= 0; })) score += 4;
        if (colCount && hs.length === colCount) score += 6;
        score += hs.length * 0.05;
        if (score > bestScore) {
          bestScore = score;
          bestH = hs;
        }
      }
      headers = bestH;
    }

    return { totalItemsReportado: totalItemsReportado, headers: headers, rows: rows };
  });
}

async function extraerTodasLasFilasConScroll(page) {
  const rowMap = new Map();
  let headers = [];
  let totalItemsReportado = null;

  function agregar(snap) {
    if (!snap) return;
    if (snap.totalItemsReportado) totalItemsReportado = snap.totalItemsReportado;
    if (snap.headers && snap.headers.length > headers.length) headers = snap.headers;
    for (let i = 0; i < snap.rows.length; i++) {
      const r = snap.rows[i];
      const key = r.join('|');
      if (!rowMap.has(key)) rowMap.set(key, r);
    }
  }

  try { agregar(await leerSnapshotTabla(page)); } catch (e) {}

  let sinNuevas = 0;
  for (let paso = 0; paso < 40; paso++) {
    const antes = rowMap.size;
    let scrolled = false;
    try {
      scrolled = await page.evaluate(function () {
        let movio = false;
        const all = Array.from(document.querySelectorAll('div, section, main, tbody, cdk-virtual-scroll-viewport'));
        for (let i = 0; i < all.length; i++) {
          const el = all[i];
          if (el.scrollHeight > el.clientHeight + 80 && el.clientHeight > 120) {
            const prev = el.scrollTop;
            const step = Math.max(300, Math.floor(el.clientHeight * 0.75));
            el.scrollTop = Math.min(el.scrollHeight, prev + step);
            if (el.scrollTop > prev + 2) movio = true;
          }
        }
        const prevWin = window.scrollY;
        window.scrollBy(0, 600);
        if (window.scrollY > prevWin + 2) movio = true;
        return movio;
      });
    } catch (e) {
      break;
    }

    await page.waitForTimeout(300);
    try { agregar(await leerSnapshotTabla(page)); } catch (e) { break; }

    if (rowMap.size === antes) sinNuevas++;
    else sinNuevas = 0;

    if (!scrolled && sinNuevas >= 2) break;
    if (totalItemsReportado && rowMap.size >= totalItemsReportado) break;
    if (sinNuevas >= 4) break;
  }

  return {
    totalItemsReportado: totalItemsReportado,
    headers: headers,
    rows: Array.from(rowMap.values())
  };
}

async function guardarEnProyecto(cliObj, registros, cutoff, metaConfig) {
  const client = cliObj.sb;
  for (let i = 0; i < registros.length; i += 100) {
    const chunk = registros.slice(i, i + 100);
    const up = await client.from('siga_vuelos').upsert(chunk, { onConflict: 'id' });
    if (up.error) {
      if (String(up.error.message || '').indexOf('radar_') >= 0) {
        const cleanChunk = chunk.map(function (x) {
          const c = Object.assign({}, x);
          delete c.radar_eta;
          delete c.radar_estado;
          return c;
        });
        const up2 = await client.from('siga_vuelos').upsert(cleanChunk, { onConflict: 'id' });
        if (up2.error) throw up2.error;
      } else {
        throw up.error;
      }
    }
  }
  await client.from('siga_vuelos').delete().lt('hora_ts', cutoff);
  await actualizarEstadoConfig(metaConfig, [cliObj]);
  console.log('Proyecto #' + cliObj.idx + ' actualizado OK (' + registros.length + ' vuelos).');
}

async function main() {
  console.log('Iniciando ciclo SIGA v5.3 (Dual Supabase independiente + anti-paro por link vencido)...');
  let cfg = null;
  for (let i = 0; i < clientes.length; i++) {
    try {
      const r = await clientes[i].sb.from('siga_config').select('*').eq('id', 'LIM').maybeSingle();
      if (!r.error && r.data && r.data.url_siga && /^https?:\/\//i.test(r.data.url_siga.trim())) {
        if (!cfg || new Date(r.data.updated_at || 0) > new Date(cfg.updated_at || 0)) {
          cfg = r.data;
        }
      }
    } catch (e) {
      console.log('Aviso leyendo siga_config proyecto #' + clientes[i].idx + ': ' + (e && e.message ? e.message : e));
    }
  }

  if (!cfg || !cfg.url_siga || !/^https?:\/\//i.test(cfg.url_siga.trim())) {
    console.log('No hay link SIGA configurado en siga_config.');
    await actualizarEstadoConfig({ estado: 'SIN_LINK', ultimo_error: 'Pega un link vigente en CCO.' });
    return;
  }

  const urlSiga = cfg.url_siga.trim().replace(/^https?:/i, function (m) { return m.toLowerCase(); });
  const expDate = decodificarJwtExp(urlSiga);
  if (expDate && expDate.getTime() < Date.now()) {
    console.log('Link SIGA vencido desde ' + expDate.toISOString());
    await actualizarEstadoConfig({
      estado: 'VENCIDO',
      token_exp: expDate.toISOString(),
      ultimo_error: 'El enlace de 48h vencio. Pega uno nuevo en CCO.'
    });
    return;
  }

  // Consultar radar ADS-B en paralelo con manejo seguro de errores
  const radarPromise = consultarRadarAbiertoLima().catch(function () { return []; });

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-extensions',
      '--no-zygote'
    ]
  });
  activeBrowser = browser;

  try {
    const context = await browser.newContext({
      viewport: { width: 2560, height: 1440 },
      locale: 'es-PE',
      timezoneId: 'America/Lima'
    });
    const page = await context.newPage();

    // Bloquear imagenes, fuentes y multimedia para acelerar carga y evitar congelamientos
    await page.route('**/*', function (route) {
      const rt = route.request().resourceType();
      if (rt === 'image' || rt === 'media' || rt === 'font') {
        route.abort();
      } else {
        route.continue();
      }
    });

    console.log('Abriendo pizarra SIGA...');
    await page.goto(urlSiga, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await esperarTablaVuelos(page);
    await page.waitForTimeout(2000);

    const extracted = await extraerTodasLasFilasConScroll(page);
    const acRadar = await radarPromise;
    const idxRadar = construirIndiceRadar(acRadar);

    const totalItemsReportado = extracted.totalItemsReportado;
    const headers = extracted.headers;
    const rows = extracted.rows;

    console.log('SIGA reporta: ' + (totalItemsReportado || '?') + ' ITEMS | Filas capturadas: ' + rows.length);

    if (!rows.length) {
      await actualizarEstadoConfig({
        estado: 'ERROR',
        ultimo_error: 'La pagina cargo pero no se encontraron filas en la tabla.'
      });
      return;
    }

    let idxPrefix = headers.findIndex(function (h) {
      return h.indexOf('PREFIX') >= 0 || h.indexOf('MATR') >= 0;
    });
    if (idxPrefix < 0) {
      const counts = {};
      rows.slice(0, 40).forEach(function (r) {
        r.forEach(function (val, idx) {
          if (/^[A-Z]{2}-[A-Z0-9]{3,5}$/.test(val.trim())) {
            counts[idx] = (counts[idx] || 0) + 1;
          }
        });
      });
      const sorted = Object.entries(counts).sort(function (a, b) { return b[1] - a[1]; });
      if (sorted[0]) idxPrefix = parseInt(sorted[0][0], 10);
    }

    function findBefore(pred, limit) {
      const end = limit >= 0 ? limit : headers.length;
      for (let i = 0; i < end; i++) {
        if (pred(headers[i])) return i;
      }
      return -1;
    }
    function findAfter(pred, start) {
      if (start < 0) return -1;
      for (let i = start + 1; i < headers.length; i++) {
        if (pred(headers[i])) return i;
      }
      return -1;
    }

    const idxArrVuelo = findBefore(function (h) { return h === 'VUELO' || h.indexOf('VUELO') >= 0 || h === 'VOO'; }, idxPrefix);
    const idxArrOrigen = findBefore(function (h) { return h.indexOf('ORIGEN') >= 0 || h.indexOf('ORIG') >= 0; }, idxPrefix);
    const idxArrPea = findBefore(function (h) { return h.indexOf('P.POS') >= 0 || h.indexOf('POS') >= 0; }, idxPrefix);
    const idxArrEta = findBefore(function (h) { return h === 'ETA' || h.indexOf('ETA') === 0; }, idxPrefix);
    const idxArrSta = findBefore(function (h) { return h === 'STA' || h.indexOf('STA') === 0; }, idxPrefix);

    const idxDepVuelo = findAfter(function (h) { return h === 'VUELO' || h.indexOf('VUELO') >= 0 || h === 'VOO'; }, idxPrefix);
    const idxDepDest = findAfter(function (h) { return h.indexOf('DEST') >= 0; }, idxPrefix);
    const idxDepPea = findAfter(function (h) { return h.indexOf('P.POS') >= 0 || h.indexOf('POS') >= 0; }, idxPrefix);
    const idxDepEtd = findAfter(function (h) { return h === 'ETD' || h.indexOf('ETD') === 0; }, idxPrefix);
    const idxDepStd = findAfter(function (h) { return h === 'STD' || h.indexOf('STD') === 0; }, idxPrefix);

    const hoyLima = fechaHoyLima();
    const registrosMap = new Map();
    let arrCount = 0;
    let depCount = 0;
    let radarHits = 0;
    function cleanVuelo(v) { return String(v || '').replace(/\s+/g, '').toUpperCase(); }
    function cleanPea(p) { return String(p || '').replace(/\s+/g, '').toUpperCase().replace(/^-$/, ''); }
    function cleanTxt(m) { return String(m || '').replace(/\s+/g, '').toUpperCase().replace(/^-$/, ''); }

    for (let r = 0; r < rows.length; r++) {
      const cells = rows[r];
      if (!cells || cells.length < 4) continue;
      const matricula = idxPrefix >= 0 ? cleanTxt(cells[idxPrefix]) : '';

      if (idxArrVuelo >= 0) {
        const vuelo = cleanVuelo(cells[idxArrVuelo]);
        if (vuelo && vuelo !== '-' && /[A-Z0-9]{2,}/.test(vuelo)) {
          const rawHora = (idxArrEta >= 0 && cells[idxArrEta] && cells[idxArrEta] !== '-')
            ? cells[idxArrEta]
            : (idxArrSta >= 0 ? cells[idxArrSta] : '');
          const parsed = parseHoraFecha(rawHora, hoyLima);
          if (parsed) {
            const id = parsed.fecha + '_' + vuelo + '_ACOPLE';
            if (!registrosMap.has(id)) arrCount++;
            // Claves 100% uniformes para ACOPLE y DESACOPLE (evita error PostgREST PGRST102)
            const reg = {
              id: id,
              fecha: parsed.fecha,
              tipo: 'ACOPLE',
              vuelo: vuelo,
              ruta: idxArrOrigen >= 0 ? cleanTxt(cells[idxArrOrigen]) : '',
              pea: idxArrPea >= 0 ? cleanPea(cells[idxArrPea]) : '',
              hora_estimada: parsed.hora,
              hora_ts: parsed.horaTs,
              matricula: matricula,
              radar_eta: null,
              radar_estado: null
            };
            const rInfo = calcularEtaRadarParaLlegada(reg, idxRadar);
            if (rInfo) {
              reg.radar_eta = rInfo.radar_eta;
              reg.radar_estado = rInfo.radar_estado;
              radarHits++;
            }
            registrosMap.set(id, reg);
          }
        }
      }

      if (idxDepVuelo >= 0) {
        const vuelo = cleanVuelo(cells[idxDepVuelo]);
        if (vuelo && vuelo !== '-' && /[A-Z0-9]{2,}/.test(vuelo)) {
          const rawHora = (idxDepEtd >= 0 && cells[idxDepEtd] && cells[idxDepEtd] !== '-')
            ? cells[idxDepEtd]
            : (idxDepStd >= 0 ? cells[idxDepStd] : '');
          const parsed = parseHoraFecha(rawHora, hoyLima);
          if (parsed) {
            const id = parsed.fecha + '_' + vuelo + '_DESACOPLE';
            if (!registrosMap.has(id)) depCount++;
            registrosMap.set(id, {
              id: id,
              fecha: parsed.fecha,
              tipo: 'DESACOPLE',
              vuelo: vuelo,
              ruta: idxDepDest >= 0 ? cleanTxt(cells[idxDepDest]) : '',
              pea: idxDepPea >= 0 ? cleanPea(cells[idxDepPea]) : '',
              hora_estimada: parsed.hora,
              hora_ts: parsed.horaTs,
              matricula: matricula,
              radar_eta: null,
              radar_estado: null
            });
          }
        }
      }
    }

    const registros = Array.from(registrosMap.values());
    console.log('Eventos -> Acople: ' + arrCount + ' | Desacople: ' + depCount + ' | Con ETA Radar: ' + radarHits);

    if (registros.length > 0) {
      const cutoff = new Date(Date.now() - 36 * 3600 * 1000).toISOString();
      const metaOk = {
        url_siga: urlSiga,
        estado: 'ACTIVO',
        token_exp: expDate ? expDate.toISOString() : null,
        ultima_sync: new Date().toISOString(),
        total_vuelos: registros.length,
        ultimo_error: null
      };
      for (let cIdx = 0; cIdx < clientes.length; cIdx++) {
        try {
          await guardarEnProyecto(clientes[cIdx], registros, cutoff, metaOk);
        } catch (errCli) {
          const msg = errCli && errCli.message ? errCli.message : String(errCli);
          console.error('Aviso proyecto #' + clientes[cIdx].idx + ' (no detiene al otro): ' + msg);
          await actualizarEstadoConfig({ estado: 'ERROR', ultimo_error: msg.slice(0, 280) }, [clientes[cIdx]]);
        }
      }
    } else {
      await actualizarEstadoConfig({
        estado: 'ERROR',
        ultimo_error: 'Se leyeron filas pero 0 vuelos normalizados.'
      });
    }

    console.log('Sincronizacion completada.');
  } finally {
    try { await browser.close(); } catch (e) {}
    activeBrowser = null;
  }
}

async function ejecutarCicloSeguro(cicloNum) {
  let timer = null;
  try {
    await Promise.race([
      main(),
      new Promise(function (_, reject) {
        timer = setTimeout(function () {
          reject(new Error('Timeout de ciclo (' + (CYCLE_TIMEOUT_MS / 1000) + 's)'));
        }, CYCLE_TIMEOUT_MS);
      })
    ]);
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    const esVencido = /expir|vencid|inval|unauthor|token|rechazad/i.test(msg);
    console.error('[Ciclo ' + cicloNum + '] ' + (esVencido ? 'Enlace SIGA vencido/rechazado (bot sigue activo): ' : 'Error recuperable (bot sigue activo): ') + msg);
    try {
      await actualizarEstadoConfig({
        estado: esVencido ? 'VENCIDO' : 'ERROR',
        ultimo_error: msg.slice(0, 280)
      });
    } catch (e) {}
  } finally {
    if (timer) clearTimeout(timer);
    if (activeBrowser) {
      try { await activeBrowser.close(); } catch (e) {}
      activeBrowser = null;
    }
  }
}

async function runAll() {
  console.log('Bot SIGA v5.3 iniciado -> ciclos=' + MAX_CYCLES + ', intervalo=' + INTERVAL_MIN + ' min, proyectos Supabase=' + clientes.length);
  for (let c = 1; c <= MAX_CYCLES; c++) {
    const t0 = Date.now();
    await ejecutarCicloSeguro(c);
    if (c < MAX_CYCLES) {
      const elapsed = Date.now() - t0;
      const waitMs = Math.max(15000, INTERVAL_MIN * 60 * 1000 - elapsed);
      console.log('Esperando ' + Math.round(waitMs / 1000) + 's para ciclo ' + (c + 1) + '/' + MAX_CYCLES + '...');
      await new Promise(function (r) { setTimeout(r, waitMs); });
    }
  }
  console.log('Jornada de sincronizacion finalizada limpiamente (exit 0).');
  process.exit(0);
}

runAll();
