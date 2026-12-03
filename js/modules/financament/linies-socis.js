import { supabase } from '../../lib/supabaseClient.js';
import { openModal, closeModal } from '../../lib/modal.js';

// ----------------------------------------------------------------------------
// Finançament → Línies de crèdit de socis.
// Línia que una persona (soci) concedeix a la SL: es disposa a mesura que cal.
//  - Disposat = suma dels imports dels moviments bancaris lligats a la línia
//    (gaco_moviments_n43.linia_credit_id; entrada > 0 = disposició, sortida < 0 = retorn).
//    Es lliguen des de Moviments → Conciliació. Independent del compte corrent del soci.
//  - Interès simple sobre el saldo disposat de cada dia (saldo de final de dia, com a les
//    pòlisses): interès = Σ saldo_diari × tipus% ÷ base_dies.
//  - Cada pagament d'interessos genera una liquidació + una despesa (base = interessos bruts,
//    IRPF = retenció, total = net pagat) des de Conciliació. La retenció s'ingressa amb el model 123
//    (trimestre de la data de pagament) i es resumeix a l'any per al model 193.
// ----------------------------------------------------------------------------

const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const fImport = (n) =>
  n === null || n === undefined || n === '' ? '—' : Number(n).toLocaleString('ca-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
const fData = (s) => {
  if (!s) return '—';
  const [y, m, d] = String(s).slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
};
const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const avui = () => new Date().toISOString().slice(0, 10);

export function dataSuma(dataStr, dies) {
  const d = new Date(dataStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + dies);
  return d.toISOString().slice(0, 10);
}
function diesFinsAvui(dataStr) {
  return Math.round((Date.parse(dataStr + 'T00:00:00Z') - Date.parse(avui() + 'T00:00:00Z')) / 86400000);
}
export const trimestreDe = (dataStr) => Math.ceil(Number(dataStr.slice(5, 7)) / 3);
function terminiModel123(any, t) {
  return t === 4 ? `${any + 1}-01-20` : `${any}-${['04', '07', '10'][t - 1]}-20`;
}

/** Disposat d'una línia: suma dels moviments lligats (entrades − sortides). */
export function dispostLinia(movs) {
  return r2(movs.reduce((s, m) => s + Number(m.import), 0));
}

/**
 * Interès simple sobre el saldo disposat de cada dia (saldo de final de dia, en cèntims).
 * El dia d'una disposició ja compta; el dia d'un retorn ja no.
 */
export function calcularInteressos(movs, inici, fi, tipusPct, baseDies = 365) {
  const ord = [...movs].sort((a, b) => (a.data_valor < b.data_valor ? -1 : a.data_valor > b.data_valor ? 1 : 0));
  let saldoCt = 0;
  let idx = 0;
  while (idx < ord.length && ord[idx].data_valor < inici) {
    saldoCt += Math.round(Number(ord[idx].import) * 100);
    idx++;
  }
  let numerosCt = 0;
  let dies = 0;
  let maxCt = 0;
  for (let d = inici; d <= fi; d = dataSuma(d, 1)) {
    while (idx < ord.length && ord[idx].data_valor <= d) {
      saldoCt += Math.round(Number(ord[idx].import) * 100);
      idx++;
    }
    const dispost = Math.max(0, saldoCt);
    numerosCt += dispost;
    maxCt = Math.max(maxCt, dispost);
    dies++;
  }
  const numeros = numerosCt / 100; // euros·dies
  return {
    dies,
    numeros: r2(numeros),
    interessos: r2((numeros * tipusPct) / 100 / baseDies),
    maxDispost: maxCt / 100,
    saldoFinal: saldoCt / 100,
  };
}

export const calcularRetencio = (interessos, pct) => r2((interessos * pct) / 100);

// Periodicitat de liquidació: períodes naturals (mes, trimestre, semestre, any).
const MESOS_PERIODE = { mensual: 1, trimestral: 3, semestral: 6, anual: 12 };
export function iniciPeriode(dataStr, per = 'trimestral') {
  const k = MESOS_PERIODE[per] ?? 3;
  const m0 = Math.floor((Number(dataStr.slice(5, 7)) - 1) / k) * k;
  return `${dataStr.slice(0, 4)}-${String(m0 + 1).padStart(2, '0')}-01`;
}
export function fiPeriodeNatural(dataStr, per = 'trimestral') {
  const k = MESOS_PERIODE[per] ?? 3;
  const d = new Date(iniciPeriode(dataStr, per) + 'T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() + k);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
export const ultimDiaPeriodeAnterior = (dataStr, per = 'trimestral') => dataSuma(iniciPeriode(dataStr, per), -1);
export function etiquetaPeriode(fi, per = 'trimestral') {
  const any = fi.slice(0, 4);
  const m = Number(fi.slice(5, 7));
  if (per === 'mensual') return `${any}-${fi.slice(5, 7)}`;
  if (per === 'semestral') return `${any}-S${m <= 6 ? 1 : 2}`;
  if (per === 'anual') return any;
  return `${any}-T${Math.ceil(m / 3)}`;
}

/** Trams consecutius amb el mateix saldo disposat de final de dia (per justificar el càlcul). */
export function trams(movs, inici, fi) {
  const ord = [...movs].sort((a, b) => (a.data_valor < b.data_valor ? -1 : a.data_valor > b.data_valor ? 1 : 0));
  let saldoCt = 0;
  let idx = 0;
  while (idx < ord.length && ord[idx].data_valor < inici) {
    saldoCt += Math.round(Number(ord[idx].import) * 100);
    idx++;
  }
  const res = [];
  for (let d = inici; d <= fi; d = dataSuma(d, 1)) {
    while (idx < ord.length && ord[idx].data_valor <= d) {
      saldoCt += Math.round(Number(ord[idx].import) * 100);
      idx++;
    }
    const dispost = Math.max(0, saldoCt);
    const ultim = res[res.length - 1];
    if (ultim && ultim.ct === dispost) {
      ultim.fins = d;
      ultim.dies++;
    } else res.push({ des: d, fins: d, dies: 1, ct: dispost });
  }
  return res.map((t) => ({ des: t.des, fins: t.fins, dies: t.dies, saldo: t.ct / 100, numeros: r2((t.ct / 100) * t.dies) }));
}

let linies = [];
let persones = [];
let movsPerLinia = {};
let liqs = [];
let anyVista = new Date().getFullYear();

async function carregarDades() {
  const { data: ls, error } = await supabase
    .from('gaco_linies_credit_socis')
    .select('*, soci:gaco_socis(id, nom, nif)')
    .order('data_formalitzacio', { ascending: false });
  if (error) throw error;
  linies = ls ?? [];

  const { data: mv, error: eM } = await supabase
    .from('gaco_moviments_n43')
    .select('id, linia_credit_id, data_valor, import, concepte')
    .not('linia_credit_id', 'is', null)
    .order('data_valor', { ascending: true });
  if (eM) throw eM;
  movsPerLinia = {};
  for (const m of mv ?? []) (movsPerLinia[m.linia_credit_id] ??= []).push(m);

  const { data: lq, error: eL } = await supabase.from('gaco_linies_credit_liquidacions').select('*').order('data', { ascending: true });
  if (eL) throw eL;
  liqs = lq ?? [];

  const { data: ps } = await supabase.from('gaco_socis').select('id, nom, nif').eq('actiu', true).order('nom');
  persones = ps ?? [];
}

export async function render() {
  const contenidor = document.getElementById('app-content');
  contenidor.innerHTML = '<p>Carregant...</p>';
  try {
    await carregarDades();
  } catch (err) {
    contenidor.innerHTML = `<p class="error">Error carregant les línies de crèdit (has executat schema_linies_credit_socis.sql?): ${esc(err.message)}</p>`;
    return;
  }
  pintar();
}

// ---------- Resum model 123 / 193 ----------

function htmlModel123() {
  const anys = new Set([new Date().getFullYear()]);
  liqs.forEach((l) => anys.add(Number(l.data.slice(0, 4))));
  const llistaAnys = [...anys].sort((a, b) => b - a);
  const delAny = liqs.filter((l) => l.data.startsWith(String(anyVista)));

  const files = [1, 2, 3, 4]
    .map((t) => {
      const lt = delAny.filter((l) => trimestreDe(l.data) === t);
      const termini = terminiModel123(anyVista, t);
      const base = r2(lt.reduce((s, l) => s + Number(l.interessos_bruts), 0));
      const ret = r2(lt.reduce((s, l) => s + Number(l.retencio), 0));
      let estat = '—';
      if (lt.length) {
        const pendents = lt.filter((l) => !l.data_ingres_123);
        if (!pendents.length) estat = `✔ ingressat el ${fData(lt.map((l) => l.data_ingres_123).sort().pop())}`;
        else {
          const dies = diesFinsAvui(termini);
          estat = `<strong style="color:#b00020;">⚠ pendent d'ingressar${dies < 0 ? ' (termini vençut)' : dies <= 30 ? ` (venç en ${dies} dies)` : ''}</strong>`;
        }
      }
      return `<tr>
        <td>T${t}</td><td>${fData(termini)}</td>
        <td style="text-align:right;">${lt.length ? fImport(base) : '—'}</td>
        <td style="text-align:right;">${lt.length ? fImport(ret) : '—'}</td>
        <td>${estat}</td>
        <td>${lt.length ? `<button type="button" data-ingres="${t}" style="font-size:11px;">Marcar ingressat</button>` : ''}</td>
      </tr>`;
    })
    .join('');

  const perPersona = new Map();
  for (const l of delAny) {
    const linia = linies.find((x) => x.id === l.linia_id);
    const k = linia?.soci?.id ?? '?';
    const g = perPersona.get(k) ?? { nom: linia?.soci?.nom ?? '?', nif: linia?.soci?.nif ?? '', base: 0, ret: 0 };
    g.base += Number(l.interessos_bruts);
    g.ret += Number(l.retencio);
    perPersona.set(k, g);
  }
  const files193 = [...perPersona.values()]
    .map(
      (g) =>
        `<tr><td>${esc(g.nom)}</td><td>${g.nif ? esc(g.nif) : '<strong style="color:#b00020;">⚠ sense NIF</strong>'}</td><td style="text-align:right;">${fImport(r2(g.base))}</td><td style="text-align:right;">${fImport(r2(g.ret))}</td></tr>`
    )
    .join('');

  return `
    <div class="card">
      <p class="modal-section-title">Model 123 — retencions dels interessos</p>
      <label>Any <select id="li-any">${llistaAnys.map((y) => `<option value="${y}" ${y === anyVista ? 'selected' : ''}>${y}</option>`).join('')}</select></label>
      <div style="overflow-x:auto;">
        <table style="width:100%; font-size:13px; border-collapse:collapse;">
          <thead><tr><th align="left">Trimestre</th><th align="left">Termini</th><th align="right">Base (interessos bruts)</th><th align="right">Retenció</th><th align="left">Ingrés a Hisenda</th><th></th></tr></thead>
          <tbody>${files}</tbody>
        </table>
      </div>
      <p class="modal-section-title" style="margin-top:12px;">Model 193 — resum de ${anyVista} per perceptor</p>
      <table style="width:100%; font-size:13px; border-collapse:collapse;">
        <thead><tr><th align="left">Perceptor</th><th align="left">NIF</th><th align="right">Base</th><th align="right">Retenció</th></tr></thead>
        <tbody>${files193 || '<tr><td colspan="4">Cap interès pagat aquest any.</td></tr>'}</tbody>
      </table>
      <p style="font-size:12px; color:var(--gaco-text-secondary);">
        El trimestre és el de la data de pagament dels interessos. El 123 es presenta del 1 al 20 del mes següent al trimestre (el 4T, fins al 20 de gener) i el 193 durant el gener següent.
        Valida amb la gestoria el tipus de retenció i el moment de meritació.
      </p>
    </div>`;
}

// ---------- Targetes de línia ----------

function htmlLinia(l) {
  const movs = movsPerLinia[l.id] ?? [];
  const dispost = Math.max(0, dispostLinia(movs));
  const limit = Number(l.limit_import);
  const disponible = r2(limit - dispost);

  let venc = '';
  if (l.data_venciment) {
    const dies = diesFinsAvui(l.data_venciment);
    venc = ` · Venciment: ${fData(l.data_venciment)}${
      dies < 0
        ? ` <strong style="color:#b00020;">(vençuda fa ${-dies} dies)</strong>`
        : dies <= 90
          ? ` <strong style="color:#b00020;">(venç en ${dies} dies)</strong>`
          : ` (en ${dies} dies)`
    }`;
  }

  // Interessos meritats des de l'última liquidació fins avui (indicatiu)
  const meves = liqs.filter((x) => x.linia_id === l.id);
  const ultimaFi = meves.reduce((mx, x) => (x.periode_fi > mx ? x.periode_fi : mx), '');
  let meritat = '';
  if (movs.length) {
    const inici = ultimaFi ? dataSuma(ultimaFi, 1) : movs[0].data_valor;
    if (inici <= avui()) {
      const c = calcularInteressos(movs, inici, avui(), Number(l.tipus_interes_pct), l.base_dies);
      meritat = `<p style="font-size:13px;">Interessos meritats des del ${fData(inici)} fins avui: <strong>${fImport(c.interessos)}</strong> bruts (indicatiu, sense liquidar).</p>`;
    }
  }

  return `
    <div class="card">
      <p class="modal-section-title">${esc(l.soci?.nom ?? '?')}${l.descripcio ? ' · ' + esc(l.descripcio) : ''}${l.actiu ? '' : ' · Inactiva'}</p>
      <p>Límit <strong>${fImport(limit)}</strong> · Disposat <strong>${fImport(dispost)}</strong> · Disponible <strong>${fImport(Math.max(0, disponible))}</strong>${venc}</p>
      <p style="font-size:13px;">Interès ${Number(l.tipus_interes_pct).toLocaleString('ca-ES', { maximumFractionDigits: 3 })}% simple, base ${l.base_dies} dies · Liquidació ${l.periodicitat ?? 'trimestral'} · Retenció ${Number(l.retencio_pct).toLocaleString('ca-ES')}%</p>
      ${disponible < -0.005 ? `<p style="color:#b00020;"><strong>⚠ El disposat supera el límit en ${fImport(-disponible)}.</strong></p>` : ''}
      ${meritat}
      <button type="button" data-moviments="${l.id}">Moviments</button>
      <button type="button" data-liquidacions="${l.id}">Liquidacions i extractes</button>
      <button type="button" data-condicions="${l.id}">Condicions</button>
    </div>`;
}

function pintar() {
  const contenidor = document.getElementById('app-content');
  contenidor.innerHTML = `
    <div class="card">
      <button type="button" id="btn-nova-linia" style="background:var(--gaco-accent); color:#fff; border:none; border-radius:var(--gaco-radius); padding:8px 14px; cursor:pointer;">+ Nova línia</button>
      <p style="font-size:13px; color:var(--gaco-text-secondary);">
        Les disposicions i els retorns es lliguen des de Moviments → Conciliació ("Què és?" → línia de crèdit). El pagament dels interessos també:
        genera la liquidació i una despesa amb la retenció. No passa pel compte corrent del soci.
      </p>
    </div>
    ${htmlModel123()}
    ${linies.map(htmlLinia).join('') || '<div class="card"><p>Cap línia de crèdit donada d\'alta.</p></div>'}
  `;

  contenidor.querySelector('#btn-nova-linia').addEventListener('click', () => obrirCondicions(null));
  contenidor.querySelector('#li-any').addEventListener('change', (e) => {
    anyVista = Number(e.target.value);
    pintar();
  });
  contenidor.querySelectorAll('[data-moviments]').forEach((b) => b.addEventListener('click', () => obrirMoviments(b.dataset.moviments)));
  contenidor.querySelectorAll('[data-liquidacions]').forEach((b) => b.addEventListener('click', () => obrirLiquidacions(b.dataset.liquidacions)));
  contenidor.querySelectorAll('[data-condicions]').forEach((b) =>
    b.addEventListener('click', () => obrirCondicions(linies.find((x) => x.id === b.dataset.condicions)))
  );
  contenidor.querySelectorAll('[data-ingres]').forEach((b) => b.addEventListener('click', () => marcarIngres(Number(b.dataset.ingres))));
}

async function marcarIngres(t) {
  const data = prompt(`Data de l'ingrés del 123 del T${t} de ${anyVista} (AAAA-MM-DD):`, avui());
  if (!data) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return alert('Format de data no vàlid (AAAA-MM-DD).');
  const ids = liqs.filter((l) => l.data.startsWith(String(anyVista)) && trimestreDe(l.data) === t).map((l) => l.id);
  if (!ids.length) return;
  const { error } = await supabase.from('gaco_linies_credit_liquidacions').update({ data_ingres_123: data }).in('id', ids);
  if (error) return alert('Error desant la data: ' + error.message);
  render();
}

// ---------- Moviments ----------

function obrirMoviments(liniaId) {
  const l = linies.find((x) => x.id === liniaId);
  const movs = movsPerLinia[liniaId] ?? [];
  let saldo = 0;
  const files = movs
    .map((m) => {
      saldo = r2(saldo + Number(m.import));
      return `<tr><td>${fData(m.data_valor)}</td><td>${esc(m.concepte ?? '')}</td><td>${Number(m.import) > 0 ? 'Disposició' : 'Retorn'}</td>
        <td style="text-align:right;">${fImport(m.import)}</td><td style="text-align:right;">${fImport(saldo)}</td></tr>`;
    })
    .join('');
  openModal({
    title: `Moviments — ${l?.soci?.nom ?? ''}`,
    wide: true,
    bodyHtml: `
      <div style="overflow-x:auto;">
        <table style="width:100%; font-size:13px; border-collapse:collapse;">
          <thead><tr><th align="left">Data valor</th><th align="left">Concepte</th><th align="left">Tipus</th><th align="right">Import</th><th align="right">Disposat</th></tr></thead>
          <tbody>${files || '<tr><td colspan="5">Cap moviment lligat encara.</td></tr>'}</tbody>
        </table>
      </div>
      <p style="font-size:12px; color:var(--gaco-text-secondary);">Els moviments es lliguen des de Moviments → Conciliació.</p>`,
  });
}

// ---------- Liquidacions i extractes ----------

// Període següent a liquidar segons la periodicitat: des de l'endemà de l'última liquidació (o del primer
// moviment) fins al final del període natural. Si encara no ha acabat, es planteja provisional fins avui.
function periodeSeguent(l) {
  const movs = movsPerLinia[l.id] ?? [];
  if (!movs.length) return null;
  const ultimaFi = liqs.filter((x) => x.linia_id === l.id).reduce((mx, x) => (x.periode_fi > mx ? x.periode_fi : mx), '');
  const inici = ultimaFi ? dataSuma(ultimaFi, 1) : movs[0].data_valor;
  let fi = fiPeriodeNatural(inici, l.periodicitat ?? 'trimestral');
  let provisional = false;
  if (fi >= avui()) {
    fi = avui();
    provisional = true;
  }
  return inici <= fi ? { inici, fi, provisional } : null;
}

function obrirLiquidacions(liniaId) {
  const l = linies.find((x) => x.id === liniaId);
  const meves = liqs.filter((x) => x.linia_id === liniaId).sort((a, b) => (a.data < b.data ? 1 : -1));
  const seg = periodeSeguent(l);
  const files = meves
    .map(
      (x) => `<tr>
        <td>${fData(x.periode_inici)} → ${fData(x.periode_fi)} (${x.dies} d)</td>
        <td>${fData(x.data)}</td>
        <td style="text-align:right;">${fImport(x.interessos_bruts)}</td>
        <td style="text-align:right;">${fImport(x.retencio)}</td>
        <td style="text-align:right;">${fImport(x.net)}</td>
        <td>T${trimestreDe(x.data)}/${x.data.slice(0, 4)}</td>
        <td>${x.data_ingres_123 ? '✔ ' + fData(x.data_ingres_123) : '<span style="color:#b00020;">pendent</span>'}</td>
        <td><button type="button" data-pdf="${x.id}" style="font-size:11px;">PDF</button></td>
      </tr>`
    )
    .join('');
  openModal({
    title: `Liquidacions d'interessos — ${l?.soci?.nom ?? ''}`,
    wide: true,
    bodyHtml: `
      <p style="font-size:13px;">Liquidació ${esc(l?.periodicitat ?? 'trimestral')}.</p>
      <div class="modal-section">
        ${
          seg
            ? `<button type="button" id="btn-extracte-seguent">Extracte del període ${fData(seg.inici)} → ${fData(seg.fi)}${seg.provisional ? ' (provisional)' : ''}</button>
               <span style="font-size:12px; color:var(--gaco-text-secondary);">${seg.provisional ? 'El període encara no ha acabat: es calcula fins avui.' : 'Pendent de pagar.'}</span>`
            : '<span style="font-size:13px;">Cap període pendent d\'extracte.</span>'
        }
      </div>
      <div style="overflow-x:auto;">
        <table style="width:100%; font-size:13px; border-collapse:collapse;">
          <thead><tr><th align="left">Període</th><th align="left">Pagat</th><th align="right">Bruts</th><th align="right">Retenció</th><th align="right">Net</th><th align="left">123</th><th align="left">Ingrés</th><th></th></tr></thead>
          <tbody>${files || '<tr><td colspan="8">Cap liquidació encara.</td></tr>'}</tbody>
        </table>
      </div>
      <p style="font-size:12px; color:var(--gaco-text-secondary);">
        Les liquidacions es creen des de Moviments → Conciliació, quan es paguen els interessos ("Pagament d'interessos d'una línia de crèdit").
        El PDF documenta el càlcul: moviments, trams de saldo, interessos, retenció i pagament.
      </p>`,
    onMount: (body) => {
      body.querySelector('#btn-extracte-seguent')?.addEventListener('click', () => generarExtracte(l, { ...seg, liq: null }));
      body.querySelectorAll('[data-pdf]').forEach((b) =>
        b.addEventListener('click', () => {
          const x = liqs.find((q) => q.id === b.dataset.pdf);
          generarExtracte(l, { inici: x.periode_inici, fi: x.periode_fi, liq: x });
        })
      );
    },
  });
}

// ---------- Condicions ----------

function obrirCondicions(l) {
  const v = l ?? {};
  const val = (x) => (x === null || x === undefined ? '' : esc(x));
  openModal({
    title: v.id ? `Condicions — ${v.soci?.nom ?? ''}` : 'Nova línia de crèdit',
    wide: true,
    bodyHtml: `
      <div class="modal-section">
        <label>Persona que concedeix la línia
          <select id="lc-soci" ${v.id ? 'disabled' : ''}>
            <option value="">Selecciona...</option>
            ${persones.map((p) => `<option value="${p.id}" ${v.soci_id === p.id ? 'selected' : ''}>${esc(p.nom)}${p.nif ? '' : ' (sense NIF)'}</option>`).join('')}
          </select>
        </label>
        <label>Descripció <input type="text" id="lc-descripcio" value="${val(v.descripcio)}" placeholder="p. ex. Línia de crèdit 2026-2029" /></label>
      </div>
      <div class="modal-section">
        <label>Límit (€) <input type="number" step="0.01" min="0" id="lc-limit" value="${val(v.limit_import)}" /></label>
        <label>Data de formalització <input type="date" id="lc-formalitzacio" value="${val(v.data_formalitzacio)}" /></label>
        <label>Data de venciment <input type="date" id="lc-venciment" value="${val(v.data_venciment)}" /></label>
      </div>
      <div class="modal-section">
        <label>Interès nominal anual (%), simple sobre el disposat <input type="number" step="0.001" min="0" id="lc-tipus" value="${v.tipus_interes_pct ?? 5}" /></label>
        <label>Base de dies
          <select id="lc-base"><option value="365" ${(v.base_dies ?? 365) === 365 ? 'selected' : ''}>365</option><option value="360" ${v.base_dies === 360 ? 'selected' : ''}>360</option></select>
        </label>
        <label>Periodicitat de liquidació
          <select id="lc-periodicitat">${['mensual', 'trimestral', 'semestral', 'anual'].map((x) => `<option value="${x}" ${(v.periodicitat ?? 'trimestral') === x ? 'selected' : ''}>${x}</option>`).join('')}</select>
        </label>
        <label>Retenció dels interessos (%) <input type="number" step="0.01" min="0" id="lc-retencio" value="${v.retencio_pct ?? 19}" /></label>
        <label><input type="checkbox" id="lc-actiu" ${v.id && !v.actiu ? '' : 'checked'} /> Activa</label>
        <label>Notes (contracte, condicions de retorn...) <textarea id="lc-notes" style="width:100%; min-height:50px;">${val(v.notes)}</textarea></label>
      </div>
      <button type="button" id="btn-desar-linia">Desar</button>
      ${v.id ? '<button type="button" id="btn-esborrar-linia" style="margin-left:8px; color:#b00020;">Esborrar</button>' : ''}`,
    onMount: (body) => {
      const g = (id) => body.querySelector(id).value;
      const num = (id) => (g(id) === '' ? null : parseFloat(g(id)));

      body.querySelector('#btn-desar-linia').addEventListener('click', async () => {
        const limit = num('#lc-limit');
        const sociId = v.id ? v.soci_id : g('#lc-soci');
        if (!sociId) return alert('Cal triar la persona.');
        if (limit === null || !(limit > 0)) return alert('Cal indicar un límit major que zero.');
        if (!g('#lc-formalitzacio')) return alert('Cal indicar la data de formalització.');
        if (g('#lc-venciment') && g('#lc-venciment') < g('#lc-formalitzacio')) return alert('El venciment no pot ser anterior a la formalització.');
        const tipus = num('#lc-tipus');
        const retencio = num('#lc-retencio');
        if (tipus === null || tipus < 0) return alert("Cal indicar el tipus d'interès (0 si no en porta).");
        if (retencio === null || retencio < 0) return alert('Cal indicar el % de retenció.');
        const registre = {
          soci_id: sociId,
          descripcio: g('#lc-descripcio').trim() || null,
          limit_import: limit,
          data_formalitzacio: g('#lc-formalitzacio'),
          data_venciment: g('#lc-venciment') || null,
          tipus_interes_pct: tipus,
          base_dies: Number(g('#lc-base')),
          periodicitat: g('#lc-periodicitat'),
          retencio_pct: retencio,
          actiu: body.querySelector('#lc-actiu').checked,
          notes: g('#lc-notes').trim() || null,
        };
        const q = v.id ? supabase.from('gaco_linies_credit_socis').update(registre).eq('id', v.id) : supabase.from('gaco_linies_credit_socis').insert(registre);
        const { error } = await q;
        if (error) return alert('Error desant la línia: ' + error.message);
        closeModal();
        render();
      });

      body.querySelector('#btn-esborrar-linia')?.addEventListener('click', async () => {
        if ((movsPerLinia[v.id] ?? []).length || liqs.some((x) => x.linia_id === v.id)) {
          return alert('Aquesta línia ja té moviments o liquidacions: no es pot esborrar. Marca-la com a inactiva.');
        }
        if (!confirm('Esborrar aquesta línia?')) return;
        const { error } = await supabase.from('gaco_linies_credit_socis').delete().eq('id', v.id);
        if (error) return alert('Error esborrant: ' + error.message);
        closeModal();
        render();
      });
    },
  });
}


// ---------- Extracte de liquidació en PDF ----------
// Justificant comptable del càlcul d'interessos d'un període: condicions, moviments, trams de saldo,
// interessos, retenció i pagament. Si la liquidació ja és pagada porta els imports registrats;
// si no, és un extracte provisional amb el càlcul actual.

const NOM_EMPRESA = 'NADAL LAVERNIA AGRÍCOLA, S.L.'; // comprova'l: deduït de la capçalera del fitxer N43
const NIF_EMPRESA = ''; // si el poses, apareix a l'extracte

let jsPdfCarregat = false;
async function carregarJsPdf() {
  if (jsPdfCarregat) return;
  // En sèrie: el plugin autotable necessita que window.jspdf ja existeixi.
  await carregarScript('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js');
  await carregarScript('https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js');
  jsPdfCarregat = true;
}
function carregarScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const sc = document.createElement('script');
    sc.src = src;
    sc.onload = resolve;
    sc.onerror = reject;
    document.head.appendChild(sc);
  });
}
const pla = (t) => String(t ?? '').replace(/[\u2212\u2012\u2013\u2014]/g, '-').replace(/[\u00a0\u202f]/g, ' ').replace(/→/g, 'a').replace(/✔/g, '');
const fNum = (n) => Number(n).toLocaleString('ca-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fPctTxt = (n) => Number(n).toLocaleString('ca-ES', { maximumFractionDigits: 3 }) + ' %';
const slug = (t) => String(t ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();

async function generarExtracte(l, { inici, fi, liq }) {
  try {
    await carregarJsPdf();

    const movs = movsPerLinia[l.id] ?? [];
    const tipus = liq ? Number(liq.tipus_pct) : Number(l.tipus_interes_pct);
    const base = liq ? Number(liq.base_dies) : Number(l.base_dies);
    const retPct = liq ? Number(liq.retencio_pct) : Number(l.retencio_pct);
    const c = calcularInteressos(movs, inici, fi, tipus, base);
    const tr = trams(movs, inici, fi);
    const movPeriode = movs.filter((m) => m.data_valor >= inici && m.data_valor <= fi);
    const saldoInicial = dispostLinia(movs.filter((m) => m.data_valor < inici));

    const brut = liq ? Number(liq.interessos_bruts) : c.interessos;
    const ret = liq ? Number(liq.retencio) : calcularRetencio(brut, retPct);
    const net = liq ? Number(liq.net) : r2(brut - ret);

    let mov = null;
    let fra = null;
    if (liq?.moviment_n43_id) {
      const { data } = await supabase
        .from('gaco_moviments_n43')
        .select('data_valor, import, concepte, gaco_comptes(descripcio, num_compte, gaco_entitats_bancaries(nom))')
        .eq('id', liq.moviment_n43_id)
        .maybeSingle();
      mov = data;
    }
    if (liq?.factura_rebuda_id) {
      const { data } = await supabase.from('gaco_factures_rebudes').select('num_factura, data_factura').eq('id', liq.factura_rebuda_id).maybeSingle();
      fra = data;
    }

    const { jsPDF } = window.jspdf;
    const doc = new jsPDF();
    const granat = [136, 0, 27];
    const perLabel = etiquetaPeriode(fi, l.periodicitat ?? 'trimestral');

    doc.setFontSize(14);
    doc.text(pla("Extracte de liquidació d'interessos"), 14, 16);
    doc.setFontSize(10);
    doc.text(pla(`Línia de crèdit de soci · Període ${fData(inici)} - ${fData(fi)} (${perLabel})`), 14, 22);
    doc.setFontSize(9);
    doc.setTextColor(liq ? 60 : 176, liq ? 60 : 0, liq ? 60 : 32);
    doc.text(pla(liq ? `Liquidació pagada el ${fData(liq.data)}` : 'EXTRACTE PROVISIONAL: període no liquidat, càlcul a data d\'avui'), 14, 27);
    doc.setTextColor(0, 0, 0);

    const condicions = [
      ['Prestadora', `${l.soci?.nom ?? ''}${l.soci?.nif ? ' · NIF ' + l.soci.nif : ''}`],
      ['Prestatària', `${NOM_EMPRESA}${NIF_EMPRESA ? ' · NIF ' + NIF_EMPRESA : ''}`],
      ['Límit de la línia', fImport(l.limit_import)],
      ['Formalització / venciment', `${fData(l.data_formalitzacio)} / ${fData(l.data_venciment)}`],
      ['Interès', `${fPctTxt(tipus)} nominal anual, simple sobre el saldo disposat de cada dia · base ${base} dies`],
      ['Retenció IRPF', `${fPctTxt(retPct)} sobre els interessos íntegres`],
    ];
    doc.autoTable({
      startY: 31,
      body: condicions.map(([k, v]) => [pla(k), pla(v)]),
      theme: 'plain',
      styles: { fontSize: 8.5, cellPadding: 1 },
      columnStyles: { 0: { fontStyle: 'bold', cellWidth: 48 } },
    });

    doc.setFontSize(10);
    doc.text(pla('Moviments del període'), 14, doc.lastAutoTable.finalY + 7);
    doc.autoTable({
      startY: doc.lastAutoTable.finalY + 9,
      head: [['Data valor', 'Concepte', 'Tipus', 'Import', 'Disposat']],
      body: (() => {
        let saldo = saldoInicial;
        const f = [[pla(fData(inici)), pla("Saldo disposat a l'inici del període"), '', '', pla(fNum(saldoInicial) + ' €')]];
        for (const m of movPeriode) {
          saldo = r2(saldo + Number(m.import));
          f.push([pla(fData(m.data_valor)), pla(m.concepte ?? ''), Number(m.import) > 0 ? 'Disposició' : 'Retorn', pla(fNum(m.import) + ' €'), pla(fNum(saldo) + ' €')]);
        }
        return f;
      })(),
      styles: { fontSize: 8, cellPadding: 1.5 },
      headStyles: { fillColor: granat },
      columnStyles: { 3: { halign: 'right' }, 4: { halign: 'right' } },
      didParseCell: (d) => {
        if (d.section === 'head' && d.column.index >= 3) d.cell.styles.halign = 'right';
      },
    });

    doc.text(pla('Càlcul per trams de saldo'), 14, doc.lastAutoTable.finalY + 7);
    doc.autoTable({
      startY: doc.lastAutoTable.finalY + 9,
      head: [['Des de', 'Fins a', 'Dies', 'Saldo disposat', 'Números (€ x dies)']],
      body: tr.map((t) => [pla(fData(t.des)), pla(fData(t.fins)), String(t.dies), pla(fNum(t.saldo) + ' €'), pla(fNum(t.numeros))]),
      foot: [['', 'Total', String(c.dies), '', pla(fNum(c.numeros))]],
      styles: { fontSize: 8, cellPadding: 1.5 },
      headStyles: { fillColor: granat },
      footStyles: { fillColor: [243, 223, 227], textColor: granat, fontStyle: 'bold' },
      columnStyles: { 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' } },
      didParseCell: (d) => {
        if (d.section !== 'body' && d.column.index >= 2) d.cell.styles.halign = 'right';
      },
    });

    doc.text(pla('Resum'), 14, doc.lastAutoTable.finalY + 7);
    const resum = [
      ['Càlcul', `${fNum(c.numeros)} x ${fPctTxt(tipus)} / ${base} = ${fNum(c.interessos)} €`],
      [liq ? 'Interessos liquidats (bruts)' : 'Interessos a data (bruts)', `${fNum(brut)} €`],
      [`Retenció IRPF (${fPctTxt(retPct)})`, `- ${fNum(ret)} €`],
      [liq ? 'Net pagat a la prestadora' : 'Net a pagar a la prestadora', `${fNum(net)} €`],
    ];
    if (liq && Math.abs(brut - c.interessos) >= 0.015) {
      resum.push(['Nota', `Els interessos liquidats difereixen del càlcul actual en ${fNum(r2(brut - c.interessos))} € (ajust en el pagament o moviments modificats després).`]);
    }
    doc.autoTable({
      startY: doc.lastAutoTable.finalY + 9,
      body: resum.map(([k, v]) => [pla(k), pla(v)]),
      theme: 'grid',
      styles: { fontSize: 8.5, cellPadding: 1.8 },
      columnStyles: { 0: { fontStyle: 'bold', cellWidth: 62 }, 1: { halign: 'right' } },
      didParseCell: (d) => {
        if (d.row.index === 3) d.cell.styles.fontStyle = 'bold';
      },
    });

    let y = doc.lastAutoTable.finalY + 7;
    doc.setFontSize(8);
    const notes = [
      "Interès simple: suma del saldo disposat de final de cada dia per dia, multiplicada pel tipus i dividida per la base de dies. El dia d'una disposició ja meriten interessos; el dia d'un retorn, no.",
    ];
    if (liq) {
      const detallPag = [];
      if (mov) {
        const compte = mov.gaco_comptes ? `${mov.gaco_comptes.gaco_entitats_bancaries?.nom ?? ''} ${mov.gaco_comptes.descripcio ?? mov.gaco_comptes.num_compte ?? ''}`.trim() : '';
        detallPag.push(`Pagament el ${fData(mov.data_valor)}${compte ? ' des de ' + compte : ''}: ${fNum(Math.abs(mov.import))} € (${mov.concepte ?? ''}).`);
      }
      if (fra) detallPag.push(`Registrat a Factures rebudes com a ${fra.num_factura ?? 's/n'} (${fData(fra.data_factura)}).`);
      detallPag.push(
        `La retenció s'ingressa amb el model 123 del T${trimestreDe(liq.data)} de ${liq.data.slice(0, 4)}${liq.data_ingres_123 ? ' (ingressada el ' + fData(liq.data_ingres_123) + ')' : ' (pendent d\'ingressar)'} i s'inclou al model 193.`
      );
      notes.push(...detallPag);
    }
    for (const n of notes) {
      const linies = doc.splitTextToSize(pla(n), 182);
      if (y + linies.length * 4 > 280) {
        doc.addPage();
        y = 20;
      }
      doc.text(linies, 14, y);
      y += linies.length * 4 + 2;
    }

    const pagines = doc.getNumberOfPages();
    for (let i = 1; i <= pagines; i++) {
      doc.setPage(i);
      doc.setFontSize(8);
      doc.text(pla(`Generat el ${new Date().toLocaleString('ca-ES')} · Pàgina ${i} de ${pagines}`), 196, 290, { align: 'right' });
    }
    doc.save(`extracte-liquidacio-${slug(l.soci?.nom)}-${fi}${liq ? '' : '-provisional'}.pdf`);
  } catch (err) {
    console.error('Error generant l\'extracte:', err);
    alert(`No s'ha pogut generar l'extracte: ${err.message ?? err}`);
  }
}
