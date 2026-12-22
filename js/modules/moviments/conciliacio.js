import { supabase } from '../../lib/supabaseClient.js';
import { openModal, closeModal } from '../../lib/modal.js';
import { calcularLiquidacio, tipusVigent, diesEntre as diesPeriode } from '../financament/polisses.js';
import { calcularInteressos, calcularRetencio, dispostLinia, dataSuma, trimestreDe, ultimDiaPeriodeAnterior, etiquetaPeriode } from '../financament/linies-socis.js';

/**
 * Conciliació bancària.
 *  1. Llista gaco_moviments_n43 amb estat='pendent', amb etiqueta de banc/compte.
 *  2. Detecció automàtica de traspàs pòlissa↔compte corrent (validada al document
 *     conceptual amb dades reals: mateixa data_valor, import exacte de signe
 *     oposat, entre un compte i el seu compte_polissa_vinculat_id — el text del
 *     concepte NO és fiable com a criteri, no s'utilitza).
 *  3. Vincular a factura real → crea fila a gaco_pagaments_factures_rebudes o
 *     gaco_cobraments_factures_emeses amb moviment_n43_id, i marca el moviment
 *     com a 'conciliat'. PENDENT: cerca de factura candidata (falta confirmar
 *     l'esquema exacte de gaco_factures_rebudes/gaco_factures_emeses).
 */

function formatImport(n) {
  if (n === null || n === undefined) return '—';
  return n.toLocaleString('ca-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
}

function formatData(dataStr) {
  if (!dataStr) return '';
  const [y, m, d] = dataStr.split('-');
  return `${d.padStart(2, '0')}/${m.padStart(2, '0')}/${y}`;
}

function etiquetaCompte(compte) {
  if (!compte) return '(compte desconegut)';
  const banc = compte.gaco_entitats_bancaries?.nom ?? '?';
  const detall = compte.descripcio || compte.tipus;
  return `${banc} · ${detall}`;
}

const ETIQUETES_TIPUS = {
  fra_rebuda: 'Factura rebuda',
  fra_emesa: 'Factura emesa',
  traspas: 'Traspàs',
  rebut: 'Rebut',
  reintegrament_soci: 'Reintegrament soci',
  altres: 'Altres',
};

export async function render() {
  const contenidor = document.getElementById('app-content');
  contenidor.innerHTML = '<p>Carregant moviments pendents...</p>';

  const { data: moviments, error } = await supabase
    .from('gaco_moviments_n43')
    .select(`
      id, data_valor, import, concepte, referencia, tipus_moviment, estat, compte_id, origen,
      gaco_comptes ( descripcio, tipus, compte_polissa_vinculat_id,
        gaco_entitats_bancaries ( nom ) )
    `)
    .eq('estat', 'pendent')
    .order('data_valor', { ascending: false });

  if (error) {
    contenidor.innerHTML = `<p class="error">Error carregant moviments: ${error.message}</p>`;
    return;
  }

  if (!moviments.length) {
    contenidor.innerHTML = '<div class="card"><p>No hi ha moviments pendents de conciliar.</p></div>';
    return;
  }

  // --- Detecció de traspassos pòlissa↔compte ---
  const usats = new Set();
  const parells = [];
  for (const m of moviments) {
    if (usats.has(m.id)) continue;
    const vinculatId = m.gaco_comptes?.compte_polissa_vinculat_id;
    if (!vinculatId) continue;
    const candidat = moviments.find(
      (x) =>
        !usats.has(x.id) &&
        x.id !== m.id &&
        x.compte_id === vinculatId &&
        x.data_valor === m.data_valor &&
        Math.abs(x.import + m.import) < 0.005 // import exacte, signe oposat
    );
    if (candidat) {
      usats.add(m.id);
      usats.add(candidat.id);
      parells.push([m, candidat]);
    }
  }

  const solts = moviments.filter((m) => !usats.has(m.id));

  // --- Possibles traspassos entre comptes propis (bancs diferents) ---
  // Import exacte i signe oposat, comptes diferents, data de valor a ≤3 dies.
  // Menys fiable que el vincle explícit de pòlissa: es mostren a part i només
  // si la parella és única (si hi ha ambigüitat, es deixa per al botó manual).
  const possibles = [];
  const usatsPossibles = new Set();
  const compatibles = (a, b) =>
    a.compte_id !== b.compte_id && Math.abs(a.import + b.import) < 0.005 && diesEntre(a.data_valor, b.data_valor) <= 3;
  for (const m of solts) {
    if (m.import >= 0 || usatsPossibles.has(m.id)) continue; // es parteix del càrrec
    const opcions = solts.filter((x) => x.import > 0 && !usatsPossibles.has(x.id) && compatibles(m, x));
    if (opcions.length !== 1) continue;
    const rival = solts.filter((x) => x.import < 0 && !usatsPossibles.has(x.id) && compatibles(x, opcions[0]));
    if (rival.length !== 1) continue;
    usatsPossibles.add(m.id);
    usatsPossibles.add(opcions[0].id);
    possibles.push([m, opcions[0]]);
  }
  const soltsFinals = solts.filter((m) => !usatsPossibles.has(m.id));
  const duplicatsManuals = await cercarDuplicatsManuals(moviments);

  contenidor.innerHTML = `
    ${parells.length ? '<h3>Traspassos detectats (comptes vinculats)</h3>' : ''}
    ${parells.map((p) => htmlParellTraspas(p)).join('')}
    ${
      possibles.length
        ? `<h3>Possibles traspassos entre comptes propis</h3>
           <p style="font-size:13px; color: var(--gaco-text-secondary);">Coincideixen import i data (±3 dies), però els comptes no estan vinculats: reviseu-ho abans de confirmar.</p>`
        : ''
    }
    ${possibles.map((p) => htmlParellTraspas(p, true)).join('')}
    <h3>Moviments pendents</h3>
    <div id="llista-solts">${soltsFinals.map((m) => htmlMoviment(m, duplicatsManuals.get(m.id))).join('')}</div>
  `;

  contenidor.querySelectorAll('[data-confirmar-traspas]').forEach((btn) => {
    btn.addEventListener('click', () => confirmarTraspas(btn.dataset.confirmarTraspas.split(',')));
  });
  contenidor.querySelectorAll('[data-ignorar]').forEach((btn) => {
    btn.addEventListener('click', () => ignorarMoviment(btn.dataset.ignorar));
  });
  contenidor.querySelectorAll('[data-quees]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = moviments.find((x) => x.id === btn.dataset.quees);
      obrirModalQueEs(m);
    });
  });
}

function htmlParellTraspas([a, b], dubtos = false) {
  return `
    <div class="card">
      <p><strong>${dubtos ? 'Possible traspàs' : 'Traspàs intern'}</strong>${dubtos ? '' : ' — ' + formatData(a.data_valor)}</p>
      <p>${etiquetaCompte(a.gaco_comptes)}: ${formatImport(a.import)}${dubtos ? ' · ' + formatData(a.data_valor) : ''}</p>
      <p>${etiquetaCompte(b.gaco_comptes)}: ${formatImport(b.import)}${dubtos ? ' · ' + formatData(b.data_valor) : ''}</p>
      <button type="button" data-confirmar-traspas="${a.id},${b.id}">Confirmar traspàs</button>
    </div>
  `;
}

// --- Possibles duplicats entre un moviment manual i un del banc (N43) ---
// Quan un moviment s'ha introduït a mà i després arriba el N43, tots dos coexisteixen.
// Aquesta funció només AVISA (no toca res): serveix perquè no es concilïn dos cops.

function podenSerElMateix(a, b) {
  if (a.compte_id !== b.compte_id) return false;
  const difImport = Math.abs(a.import - b.import);
  // Import exacte; o, a partir de 10 €, fins a 1 € de diferència (errors de tecleig tipus 2.486,57 / 2.486,37).
  if (!(difImport < 0.005 || (Math.abs(a.import) >= 10 && difImport <= 1))) return false;
  const dies = diesEntre(a.data_valor, b.data_valor);
  // Mateix dia i mes amb any diferent: error de tecleig de l'any (p. ex. 2029 en lloc de 2026).
  const mateixDiaMes = a.data_valor.slice(5) === b.data_valor.slice(5);
  return dies <= 3 || (difImport < 0.005 && mateixDiaMes);
}

async function cercarDuplicatsManuals(moviments) {
  const resultat = new Map(); // id del moviment pendent -> [moviment equivalent a l'altre origen]
  const afegir = (id, altre) => resultat.set(id, [...(resultat.get(id) ?? []), altre]);
  try {
    const { data: manuals } = await supabase
      .from('gaco_moviments_n43')
      .select('id, compte_id, data_valor, import, concepte, estat, origen')
      .eq('origen', 'manual');
    if (!manuals?.length) return resultat;

    // Pendents del banc davant de qualsevol manual (pendent o ja conciliat).
    for (const m of moviments) {
      if (m.origen === 'manual') continue;
      for (const man of manuals) if (man.id !== m.id && podenSerElMateix(m, man)) afegir(m.id, man);
    }

    // Manuals pendents davant dels del banc (també els ja conciliats), amb finestra de ±3 dies.
    const pendentsManuals = moviments.filter((m) => m.origen === 'manual');
    await Promise.all(
      pendentsManuals.map(async (man) => {
        const { data: banc } = await supabase
          .from('gaco_moviments_n43')
          .select('id, compte_id, data_valor, import, concepte, estat, origen')
          .eq('origen', 'n43')
          .eq('compte_id', man.compte_id)
          .gte('data_valor', dataMesDies(man.data_valor, -3))
          .lte('data_valor', dataMesDies(man.data_valor, 3));
        for (const b of banc ?? []) if (podenSerElMateix(man, b)) afegir(man.id, b);
      })
    );
  } catch (err) {
    console.warn('No s\'ha pogut comprovar els possibles duplicats manuals:', err);
  }
  return resultat;
}

function htmlAvisDuplicats(duplicats) {
  if (!duplicats?.length) return '';
  return duplicats
    .map((d) => {
      const esManual = d.origen === 'manual';
      const detall = `${formatData(d.data_valor)} · ${formatImport(d.import)} · ${d.concepte ?? ''}`;
      const consell = esManual
        ? d.estat === 'conciliat'
          ? 'ja està conciliat i porta vincles: no el concilïs de nou, cal passar-los a aquest moviment i esborrar el manual'
          : 'pendent: un cop confirmat que és el mateix, es pot esborrar'
        : d.estat === 'conciliat'
          ? 'el del banc ja està conciliat'
          : 'el del banc està pendent: concilia aquest i esborra el manual';
      return `<p style="font-size:13px; color:#b00020;">⚠ Possible duplicat d'un moviment ${esManual ? 'manual' : 'del banc'} (${d.estat}): ${detall} — ${consell}.</p>`;
    })
    .join('');
}

function htmlMoviment(m, duplicats = []) {
  return `
    <div class="card">
      <p class="modal-section-title">${etiquetaCompte(m.gaco_comptes)} · ${ETIQUETES_TIPUS[m.tipus_moviment] ?? 'Sense classificar'}${m.origen === 'manual' ? ' · manual' : ''}</p>
      <p>${m.concepte ?? '(sense concepte)'}</p>
      ${m.referencia ? `<p style="color: var(--gaco-text-secondary); font-size: 13px;">${m.referencia}</p>` : ''}
      <p>${formatData(m.data_valor)} · <strong>${formatImport(m.import)}</strong></p>
      ${htmlAvisDuplicats(duplicats)}
      <button type="button" data-quees="${m.id}">Què és?</button>
      <button type="button" data-ignorar="${m.id}">Ignorar</button>
    </div>
  `;
}

async function confirmarTraspas([id1, id2]) {
  const { error } = await supabase
    .from('gaco_moviments_n43')
    .update({ estat: 'traspas_intern', tipus_moviment: 'traspas' })
    .in('id', [id1, id2]);
  if (error) {
    alert('Error confirmant el traspàs: ' + error.message);
    return;
  }
  render();
}

async function ignorarMoviment(id) {
  const { error } = await supabase.from('gaco_moviments_n43').update({ estat: 'ignorat' }).eq('id', id);
  if (error) {
    alert('Error ignorant el moviment: ' + error.message);
    return;
  }
  render();
}

const ESTATS_OBERTS_REBUDES = ['pendent', 'pagada_parcial', 'pendent_liquidar_soci'];
const ESTATS_OBERTS_EMESES = ['emesa', 'cobrada_parcial', 'impagada'];

async function cercarFacturesCandidates(moviment) {
  const esRebuda = moviment.import < 0;
  if (esRebuda) {
    const { data, error } = await supabase
      .from('gaco_factures_rebudes')
      .select('id, num_factura, data_factura, total, import_pendent, estat, contrapart_nom, gaco_proveidors ( nom )')
      .in('estat', ESTATS_OBERTS_REBUDES)
      .order('data_factura', { ascending: false })
      .limit(200);
    if (error) throw error;
    return data.map((f) => ({
      id: f.id,
      nom: f.gaco_proveidors?.nom || f.contrapart_nom || '(sense nom)',
      num: f.num_factura,
      data: f.data_factura,
      pendent: f.import_pendent,
      estat: f.estat,
    }));
  }
  const { data, error } = await supabase
    .from('gaco_factures_emeses')
    .select('id, num_document, data_document, total, import_pendent, estat, contrapart_nom, gaco_clients ( nom )')
    .in('estat', ESTATS_OBERTS_EMESES)
    .order('data_document', { ascending: false })
    .limit(200);
  if (error) throw error;
  return data.map((f) => ({
    id: f.id,
    nom: f.gaco_clients?.nom || f.contrapart_nom || '(sense nom)',
    num: f.num_document,
    data: f.data_document,
    pendent: f.import_pendent,
    estat: f.estat,
  }));
}

function htmlCandidata(c, importObjectiu) {
  const coincideix = Math.abs((c.pendent ?? 0) - importObjectiu) < 0.005;
  return `
    <label class="modal-section" style="display:block; cursor:pointer;">
      <input type="radio" name="factura-candidata" value="${c.id}" />
      <strong>${c.nom}</strong>${c.num ? ' · ' + c.num : ''} — ${formatData(c.data)}
      · Pendent: ${formatImport(c.pendent ?? 0)} ${coincideix ? ' ✅ import exacte' : ''}
    </label>
  `;
}

// --- Pagaments/cobraments ja registrats a mà (sense moviment) ---
// Quan s'han introduït factures amb el pagament manual abans d'importar el N43,
// el moviment no s'ha de crear com a pagament nou (duplicaria l'import): només
// cal enllaçar-lo al pagament existent. Coincidència: import exacte, sense
// moviment_n43_id, i data a ±20 dies de la data valor.

async function cercarPagamentsManuals(moviment) {
  const esRebuda = moviment.import < 0;
  const taula = esRebuda ? 'gaco_pagaments_factures_rebudes' : 'gaco_cobraments_factures_emeses';
  const campData = esRebuda ? 'data_pagament' : 'data_cobrament';
  const des = dataMesDies(moviment.data_valor, -20);
  const fins = dataMesDies(moviment.data_valor, 20);

  let consulta = supabase
    .from(taula)
    .select(`id, factura_id, ${campData}, import`)
    .is('moviment_n43_id', null)
    .eq('import', Math.abs(moviment.import))
    .gte(campData, des)
    .lte(campData, fins);
  // Els pagaments d'un soci (compensacions amb el compte corrent) no han passat pel banc.
  if (esRebuda) consulta = consulta.is('soci_id', null).is('factura_compensada_amb_id', null);
  const { data: pagaments, error } = await consulta;
  if (error) throw error;
  if (!pagaments?.length) return [];

  // Les factures es consulten a part: encastar-les des de la taula de pagaments
  // dóna "more than one relationship" (hi ha més d'una relació entre les dues taules).
  const ids = [...new Set(pagaments.map((p) => p.factura_id))];
  const { data: factures, error: errF } = esRebuda
    ? await supabase.from('gaco_factures_rebudes').select('id, num_factura, contrapart_nom, gaco_proveidors ( nom )').in('id', ids)
    : await supabase.from('gaco_factures_emeses').select('id, num_document, contrapart_nom, gaco_clients ( nom )').in('id', ids);
  if (errF) throw errF;
  const perId = new Map((factures ?? []).map((f) => [f.id, f]));

  return pagaments
    .map((p) => {
      const f = perId.get(p.factura_id);
      return {
        id: p.id,
        data: p[campData],
        import: p.import,
        nom: (esRebuda ? f?.gaco_proveidors?.nom : f?.gaco_clients?.nom) || f?.contrapart_nom || '(sense nom)',
        num: esRebuda ? f?.num_factura : f?.num_document,
      };
    })
    .sort((a, b) => diesEntre(a.data, moviment.data_valor) - diesEntre(b.data, moviment.data_valor));
}

async function enllacarPagamentExistent(moviment, pagamentId) {
  const esRebuda = moviment.import < 0;
  const taula = esRebuda ? 'gaco_pagaments_factures_rebudes' : 'gaco_cobraments_factures_emeses';
  const campData = esRebuda ? 'data_pagament' : 'data_cobrament';

  const { error } = await supabase
    .from(taula)
    .update({ moviment_n43_id: moviment.id, compte_bancari_id: moviment.compte_id, [campData]: moviment.data_valor })
    .eq('id', pagamentId)
    .is('moviment_n43_id', null); // no trepitjar un enllaç fet entremig
  if (error) {
    alert('Error enllaçant el pagament: ' + error.message);
    return;
  }

  // L'import no canvia, per tant l'estat de la factura tampoc: no cal recalcular.
  const { error: errMov } = await supabase
    .from('gaco_moviments_n43')
    .update({ estat: 'conciliat', tipus_moviment: esRebuda ? 'fra_rebuda' : 'fra_emesa' })
    .eq('id', moviment.id);
  if (errMov) alert('Enllaçat, però hi ha hagut un error marcant el moviment com a conciliat: ' + errMov.message);

  closeModal();
  render();
}

async function obrirModalVincular(moviment) {
  let candidates;
  let manuals = [];
  try {
    [candidates, manuals] = await Promise.all([cercarFacturesCandidates(moviment), cercarPagamentsManuals(moviment)]);
  } catch (err) {
    alert('Error cercant factures: ' + err.message);
    return;
  }

  const importObjectiu = Math.abs(moviment.import);
  candidates.sort((a, b) => Math.abs((a.pendent ?? 0) - importObjectiu) - Math.abs((b.pendent ?? 0) - importObjectiu));

  openModal({
    title: `Vincular moviment de ${formatImport(moviment.import)}`,
    wide: true,
    bodyHtml: `
      <p>${formatData(moviment.data_valor)} · ${etiquetaCompte(moviment.gaco_comptes)}</p>
      <p>${moviment.concepte ?? ''}</p>
      ${
        manuals.length
          ? `<div class="modal-section">
              <p class="modal-section-title">Ja el tens registrat a mà (import exacte, sense moviment)</p>
              ${manuals
                .map(
                  (p) => `<label style="display:block; cursor:pointer; margin-bottom:4px;">
                    <input type="radio" name="pagament-manual" value="${p.id}" />
                    <strong>${p.nom}</strong>${p.num ? ' · ' + p.num : ''} — pagament del ${formatData(p.data)} · ${formatImport(p.import)}
                  </label>`
                )
                .join('')}
              <button type="button" id="btn-enllacar-manual" disabled>Enllaçar a aquest pagament</button>
              <p style="font-size:12px; color: var(--gaco-text-secondary);">No crea cap pagament nou: només hi enllaça el moviment bancari.</p>
            </div>
            <p class="modal-section-title">O bé, una factura oberta:</p>`
          : ''
      }
      <div class="modal-section">
        <input type="text" id="cerca-factura" placeholder="Filtrar per nom o número..." style="width:100%; padding:8px;" />
      </div>
      <div id="llista-candidates">
        ${candidates.length ? candidates.map((c) => htmlCandidata(c, importObjectiu)).join('') : '<p>No hi ha factures obertes d\'aquest tipus.</p>'}
      </div>
      <button type="button" id="btn-confirmar-vincle" disabled>Vincular</button>
    `,
    onMount: (bodyEl) => {
      const inputCerca = bodyEl.querySelector('#cerca-factura');
      const llista = bodyEl.querySelector('#llista-candidates');
      const btnConfirmar = bodyEl.querySelector('#btn-confirmar-vincle');

      inputCerca.addEventListener('input', () => {
        const text = inputCerca.value.trim().toLowerCase();
        const filtrades = candidates.filter(
          (c) => c.nom.toLowerCase().includes(text) || (c.num ?? '').toLowerCase().includes(text)
        );
        llista.innerHTML = filtrades.length
          ? filtrades.map((c) => htmlCandidata(c, importObjectiu)).join('')
          : '<p>Cap resultat.</p>';
      });

      bodyEl.addEventListener('change', (e) => {
        if (e.target.name === 'factura-candidata') btnConfirmar.disabled = false;
        if (e.target.name === 'pagament-manual') bodyEl.querySelector('#btn-enllacar-manual').disabled = false;
      });

      const btnManual = bodyEl.querySelector('#btn-enllacar-manual');
      if (btnManual) {
        btnManual.addEventListener('click', async () => {
          const sel = bodyEl.querySelector('input[name="pagament-manual"]:checked');
          if (!sel) return;
          btnManual.disabled = true;
          btnManual.textContent = 'Enllaçant...';
          await enllacarPagamentExistent(moviment, sel.value);
        });
      }

      btnConfirmar.addEventListener('click', async () => {
        const seleccionada = bodyEl.querySelector('input[name="factura-candidata"]:checked');
        if (!seleccionada) return;
        const factura = candidates.find((c) => c.id === seleccionada.value);
        btnConfirmar.disabled = true;
        btnConfirmar.textContent = 'Vinculant...';
        await vincular(moviment, factura.id);
      });
    },
  });
}

// --- Repartir un moviment entre diverses factures ---
// Càrrec: una transferència que paga diverses factures o despeses (p. ex. nòmines).
// Ingrés: un client que paga a terminis i amb un sol ingrés salda una factura i en cobra una altra en part.
// Crea un pagament (o cobrament) per factura, tots amb el mateix moviment_n43_id i l'import repartit
// (pot ser parcial). El moviment només es dóna per conciliat si la suma repartida quadra al cèntim.

async function obrirModalRepartir(moviment) {
  const esRebuda = moviment.import < 0;
  const taula = esRebuda ? 'gaco_pagaments_factures_rebudes' : 'gaco_cobraments_factures_emeses';
  const campData = esRebuda ? 'data_pagament' : 'data_cobrament';
  const recalcular = esRebuda ? recalcularFacturaRebuda : recalcularFacturaEmesa;
  const paraulaFet = esRebuda ? 'pagades' : 'cobrades';
  const paraulaAccio = esRebuda ? 'pagament' : 'cobrament';
  let candidates;
  try {
    candidates = await cercarFacturesCandidates(moviment);
  } catch (err) {
    alert('Error cercant factures: ' + err.message);
    return;
  }
  const total = Math.abs(moviment.import);
  const triades = new Map(); // id de factura -> import repartit (text del camp)

  openModal({
    title: `Repartir ${formatImport(moviment.import)} entre diverses factures`,
    wide: true,
    bodyHtml: `
      <p>${formatData(moviment.data_valor)} · ${etiquetaCompte(moviment.gaco_comptes)}</p>
      <p>${moviment.concepte ?? ''}</p>
      <p style="font-size:13px; color: var(--gaco-text-secondary);">
        ${
          esRebuda
            ? "Marca cada factura o despesa i indica quants euros en paga aquest moviment (pot ser un pagament parcial, o fins i tot més del pendent si s'havia pagat una quantitat fixa)."
            : 'Marca cada factura emesa i indica quants euros en cobra aquest ingrés (pot ser un cobrament parcial).'
        }
        La suma ha de coincidir amb ${formatImport(total)}.
      </p>
      <div class="modal-section">
        <input type="text" id="rp-cerca" placeholder="Filtrar per nom o número..." style="width:100%; padding:8px;" />
      </div>
      <div id="rp-llista"></div>
      <p id="rp-resum" style="font-weight:bold;"></p>
      <button type="button" id="rp-confirmar" disabled>Registrar el repartiment</button>
    `,
    onMount: (body) => {
      const llista = body.querySelector('#rp-llista');
      const resum = body.querySelector('#rp-resum');
      const btn = body.querySelector('#rp-confirmar');
      const cerca = body.querySelector('#rp-cerca');
      const arrodonir = (n) => Math.round(n * 100) / 100;
      const repartit = () => arrodonir([...triades.values()].reduce((s, v) => s + (parseFloat(v) || 0), 0));

      const actualitzarResum = () => {
        const suma = repartit();
        const falta = arrodonir(total - suma);
        const quadra = Math.abs(falta) < 0.005;
        // Un import pot ser negatiu (p. ex. una rectificativa que es liquida al mateix document); només no pot ser 0 ni buit.
        const imports_ok = [...triades.values()].every((v) => Number.isFinite(parseFloat(v)) && parseFloat(v) !== 0);
        // Pagar més del pendent és vàlid (p. ex. nòmines pagades amb quantitats fixes que es compensen
        // en una nòmina posterior): queda com a pendent negatiu. Només s'avisa.
        let excessos = 0;
        let importExces = 0;
        for (const [id, v] of triades) {
          const c = candidates.find((x) => x.id === id);
          const dif = arrodonir((parseFloat(v) || 0) - (c?.pendent ?? 0));
          if (dif > 0.005) {
            excessos++;
            importExces += dif;
          }
        }
        resum.innerHTML = `Repartit: ${formatImport(suma)} · ${
          quadra ? '✔ quadra' : `<span style="color:#b00020;">${falta > 0 ? 'falta ' + formatImport(falta) : 'sobren ' + formatImport(-falta)}</span>`
        }${imports_ok ? '' : ' · <span style="color:#b00020;">cada import ha de ser diferent de zero</span>'}${
          excessos
            ? `<br><span style="font-weight:normal; font-size:13px;">⚠ ${excessos} factura(es) quedaran ${paraulaFet} de més (${formatImport(arrodonir(importExces))} en total): el pendent serà negatiu fins que es compensi.</span>`
            : ''
        }`;
        btn.disabled = !(triades.size > 0 && quadra && imports_ok);
      };

      const pintar = () => {
        const text = cerca.value.trim().toLowerCase();
        const visibles = candidates.filter(
          (c) => triades.has(c.id) || c.nom.toLowerCase().includes(text) || (c.num ?? '').toLowerCase().includes(text)
        );
        llista.innerHTML =
          visibles
            .map(
              (c) => `
          <div class="modal-section" style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
            <label style="flex:1; min-width:260px; cursor:pointer;">
              <input type="checkbox" data-rp-check="${c.id}" ${triades.has(c.id) ? 'checked' : ''} />
              <strong>${c.nom}</strong>${c.num ? ' · ' + c.num : ''} — ${formatData(c.data)} · Pendent: ${formatImport(c.pendent ?? 0)}
            </label>
            <input type="number" step="0.01" data-rp-import="${c.id}" value="${triades.get(c.id) ?? ''}"
                   placeholder="Import" style="width:110px;" ${triades.has(c.id) ? '' : 'disabled'} />
          </div>`
            )
            .join('') || '<p>Cap resultat.</p>';
      };

      cerca.addEventListener('input', pintar);

      llista.addEventListener('change', (e) => {
        const id = e.target.dataset.rpCheck;
        if (!id) return;
        const camp = llista.querySelector(`[data-rp-import="${id}"]`);
        if (e.target.checked) {
          // Proposa el que falta per repartir, sense passar del pendent de la factura (es pot canviar).
          const c = candidates.find((x) => x.id === id);
          // Si la factura té pendent negatiu (rectificativa), es proposa aquest pendent en negatiu.
          const pend = c?.pendent ?? 0;
          const proposta = pend < 0 ? pend : Math.min(Math.max(0, arrodonir(total - repartit())), pend);
          triades.set(id, proposta !== 0 ? String(proposta) : '');
          camp.disabled = false;
          camp.value = triades.get(id);
          camp.focus();
          camp.select();
        } else {
          triades.delete(id);
          camp.disabled = true;
          camp.value = '';
        }
        actualitzarResum();
      });

      llista.addEventListener('input', (e) => {
        const id = e.target.dataset.rpImport;
        if (!id) return;
        triades.set(id, e.target.value);
        actualitzarResum();
      });

      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Registrant...';
        const creats = []; // pagaments/cobraments ja inserits, per poder-los desfer si falla un pas
        const desfer = async () => {
          for (const c of creats) await supabase.from(taula).delete().eq('id', c.pagamentId);
          for (const c of creats) await recalcular(c.facturaId);
        };

        for (const [facturaId, valor] of triades) {
          const { data: pag, error } = await supabase
            .from(taula)
            .insert({
              factura_id: facturaId,
              [campData]: moviment.data_valor,
              import: arrodonir(parseFloat(valor)),
              compte_bancari_id: moviment.compte_id,
              moviment_n43_id: moviment.id,
            })
            .select('id')
            .single();
          if (error) {
            await desfer();
            alert(
              `Error registrant el ${paraulaAccio}: ` + error.message +
                (error.code === '23505' ? `\n\nLa base de dades només admet un ${paraulaAccio} per moviment (índex únic). Cal treure aquest índex per poder repartir.` : '') +
                `\n\nS'han desfet els ${paraulaAccio}s ja creats; no s'ha canviat res.`
            );
            btn.disabled = false;
            btn.textContent = 'Registrar el repartiment';
            return;
          }
          creats.push({ pagamentId: pag.id, facturaId });
          await recalcular(facturaId);
        }

        const { error: errMoviment } = await supabase
          .from('gaco_moviments_n43')
          .update({ estat: 'conciliat', tipus_moviment: esRebuda ? 'fra_rebuda' : 'fra_emesa' })
          .eq('id', moviment.id);
        if (errMoviment) alert('Repartit, però hi ha hagut un error marcant el moviment com a conciliat: ' + errMoviment.message);

        closeModal();
        render();
      });

      pintar();
      actualitzarResum();
    },
  });
}

async function vincular(moviment, facturaId) {
  const esRebuda = moviment.import < 0;
  const taula = esRebuda ? 'gaco_pagaments_factures_rebudes' : 'gaco_cobraments_factures_emeses';
  const campData = esRebuda ? 'data_pagament' : 'data_cobrament';

  const { error: errInsert } = await supabase.from(taula).insert({
    factura_id: facturaId,
    [campData]: moviment.data_valor,
    import: Math.abs(moviment.import),
    compte_bancari_id: moviment.compte_id,
    moviment_n43_id: moviment.id,
  });
  if (errInsert) {
    alert('Error vinculant: ' + errInsert.message);
    return;
  }

  if (esRebuda) await recalcularFacturaRebuda(facturaId);
  else await recalcularFacturaEmesa(facturaId);

  const { error: errMoviment } = await supabase
    .from('gaco_moviments_n43')
    .update({ estat: 'conciliat', tipus_moviment: esRebuda ? 'fra_rebuda' : 'fra_emesa' })
    .eq('id', moviment.id);
  if (errMoviment) {
    alert('Vinculat, però hi ha hagut un error marcant el moviment com a conciliat: ' + errMoviment.message);
  }

  closeModal();
  render();
}

// --- Vincle a quota de préstec (rebuts d'ICF i similars) ---

async function obrirModalVincularPrestec(moviment) {
  const { data: quotes, error } = await supabase
    .from('gaco_quotes_prestec')
    .select('id, num_quota, data_prevista, import_quota, prestec_id, estat, gaco_prestecs ( descripcio, gaco_entitats_bancaries ( nom ) )')
    .is('moviment_n43_id', null)
    .in('estat', ['pendent', 'pagada'])
    .gte('data_prevista', dataMesDies(moviment.data_valor, -45))
    .lte('data_prevista', dataMesDies(moviment.data_valor, 45))
    .order('data_prevista', { ascending: true })
    .limit(200);

  if (error) {
    alert('Error cercant quotes: ' + error.message);
    return;
  }

  const importObjectiu = Math.abs(moviment.import);
  quotes.sort((a, b) => Math.abs((a.import_quota ?? 0) - importObjectiu) - Math.abs((b.import_quota ?? 0) - importObjectiu));

  openModal({
    title: `Vincular moviment de ${formatImport(moviment.import)} a una quota`,
    wide: true,
    bodyHtml: `
      <p>${formatData(moviment.data_valor)} · ${etiquetaCompte(moviment.gaco_comptes)}</p>
      <p>${moviment.concepte ?? ''}</p>
      <label style="display:block; font-size:13px; margin-bottom:6px;">
        <input type="checkbox" id="mostrar-quotes-pagades" /> Mostrar també les quotes ja marcades com a pagades (per lligar un pagament antic)
      </label>
      <div id="llista-quotes-candidates">${htmlLlistaQuotes(quotes, false, importObjectiu)}</div>
      <button type="button" id="btn-confirmar-vincle-prestec" disabled>Vincular</button>
    `,
    onMount: (bodyEl) => {
      const btnConfirmar = bodyEl.querySelector('#btn-confirmar-vincle-prestec');
      bodyEl.addEventListener('change', (e) => {
        if (e.target.name === 'quota-candidata') btnConfirmar.disabled = false;
        if (e.target.id === 'mostrar-quotes-pagades') {
          bodyEl.querySelector('#llista-quotes-candidates').innerHTML = htmlLlistaQuotes(quotes, e.target.checked, importObjectiu);
          btnConfirmar.disabled = true; // la selecció anterior desapareix amb la llista
        }
      });
      btnConfirmar.addEventListener('click', async () => {
        const seleccionada = bodyEl.querySelector('input[name="quota-candidata"]:checked');
        if (!seleccionada) return;
        btnConfirmar.disabled = true;
        btnConfirmar.textContent = 'Vinculant...';
        await vincularPrestec(moviment, seleccionada.value);
      });
    },
  });
}

function htmlLlistaQuotes(quotes, mostrarPagades, importObjectiu) {
  const visibles = mostrarPagades ? quotes : quotes.filter((q) => q.estat === 'pendent');
  if (visibles.length) return visibles.map((q) => htmlQuotaCandidata(q, importObjectiu)).join('');
  const hiHaPagades = quotes.some((q) => q.estat === 'pagada');
  return mostrarPagades || !hiHaPagades
    ? "<p>No hi ha cap quota sense moviment a ±45 dies d'aquesta data.</p>"
    : "<p>Cap quota pendent a ±45 dies. Marca la casella per veure les ja pagades.</p>";
}

function htmlQuotaCandidata(q, importObjectiu) {
  const coincideix = Math.abs((q.import_quota ?? 0) - importObjectiu) < 0.005;
  return `
    <label class="modal-section" style="display:block; cursor:pointer;">
      <input type="radio" name="quota-candidata" value="${q.id}" />
      <strong>${q.gaco_prestecs?.gaco_entitats_bancaries?.nom ?? '?'} · ${q.gaco_prestecs?.descripcio ?? ''}</strong>
      — Quota #${q.num_quota} · ${formatData(q.data_prevista)} · ${formatImport(q.import_quota)} ${coincideix ? ' ✅ import exacte' : ''}
      ${q.estat === 'pagada' ? ' · <em>ja marcada com a pagada — vincle retroactiu</em>' : ''}
    </label>
  `;
}

async function vincularPrestec(moviment, quotaId) {
  const { data: quotaAbans, error: errLectura } = await supabase
    .from('gaco_quotes_prestec')
    .select('estat')
    .eq('id', quotaId)
    .single();
  if (errLectura) {
    alert('Error llegint la quota: ' + errLectura.message);
    return;
  }
  const jaEstavaPagada = quotaAbans.estat === 'pagada';

  const { data: quota, error: errQuota } = await supabase
    .from('gaco_quotes_prestec')
    .update({
      data_pagament: moviment.data_valor,
      moviment_n43_id: moviment.id,
      estat: 'pagada',
    })
    .eq('id', quotaId)
    .select('prestec_id, import_capital, import_quota')
    .single();

  if (errQuota) {
    alert('Error vinculant la quota: ' + errQuota.message);
    return;
  }

  // Descompta capital de la quota del capital pendent del préstec, si es
  // coneix el desglossament — però NOMÉS si la quota passa ara de pendent a
  // pagada per primera vegada. Si ja era 'pagada' (vincle retroactiu d'una
  // quota marcada com a históric), el capital ja es va descomptar en el seu
  // moment i tornar-ho a fer el duplicaria.
  if (!jaEstavaPagada && quota.import_capital !== null) {
    const { data: prestec } = await supabase
      .from('gaco_prestecs')
      .select('capital_pendent')
      .eq('id', quota.prestec_id)
      .single();
    if (prestec) {
      await supabase
        .from('gaco_prestecs')
        .update({ capital_pendent: +(prestec.capital_pendent - quota.import_capital).toFixed(2) })
        .eq('id', quota.prestec_id);
    }
  }

  // Quota sense desglossament (p. ex. préstec a curt termini amb un sol venciment):
  // no s'ha pogut descomptar capital. Cal avisar, perquè no es veuria enlloc.
  if (!jaEstavaPagada && quota.import_capital === null) {
    alert(
      'Vinculat, però aquesta quota no té desglossament de capital: el capital pendent del préstec NO s\'ha actualitzat. ' +
        'Ajusta el capital que amortitza a Finançament → Préstecs → Veure quotes → Ajustar detall, i el capital pendent del préstec a Editar.'
    );
  }

  const { error: errMoviment } = await supabase
    .from('gaco_moviments_n43')
    .update({ estat: 'conciliat', tipus_moviment: 'rebut' })
    .eq('id', moviment.id);
  if (errMoviment) {
    alert('Vinculat, però hi ha hagut un error marcant el moviment com a conciliat: ' + errMoviment.message);
  }

  // Quadre: l'import del moviment hauria de coincidir amb el teòric de la
  // quota. Si no coincideix, avisem — no bloquegem, ja està vinculat.
  if (quota.import_quota !== null && Math.abs(Math.abs(moviment.import) - quota.import_quota) > 0.01) {
    alert(
      `Vinculat, però l'import no quadra exactament: moviment ${formatImport(moviment.import)}, ` +
        `quota teòrica ${formatImport(quota.import_quota)}. Reviseu "Ajustar detall" d'aquesta quota a Finançament.`
    );
  }

  closeModal();
  render();
}

// --- Disposició d'un préstec (entrada de capital) ---
// Lliga un ingrés al préstec corresponent. NO toca el capital del préstec: el capital inicial i
// el pendent ja són els de la fitxa; això només deixa constància de quan i quant s'ha rebut
// (a la fitxa del préstec es veu "rebut X de Y"). El moviment no passa per cap concepte d'ingrés.

async function obrirModalDisposicioPrestec(m) {
  const [{ data: prestecs, error }, { data: rebuts }] = await Promise.all([
    supabase
      .from('gaco_prestecs')
      .select('id, descripcio, capital_inicial, gaco_entitats_bancaries ( nom )')
      .eq('estat', 'actiu')
      .order('descripcio'),
    supabase.from('gaco_moviments_n43').select('prestec_id, import').not('prestec_id', 'is', null),
  ]);
  if (error) {
    alert('Error carregant préstecs: ' + error.message);
    return;
  }
  if (!prestecs?.length) {
    alert("No hi ha cap préstec actiu. Dona'l d'alta a Finançament → Préstecs.");
    return;
  }
  const rebutPer = new Map();
  for (const r of rebuts ?? []) rebutPer.set(r.prestec_id, (rebutPer.get(r.prestec_id) ?? 0) + Number(r.import));

  openModal({
    title: `Disposició de préstec de ${formatImport(m.import)}`,
    bodyHtml: `
      <p>${formatData(m.data_valor)} · ${etiquetaCompte(m.gaco_comptes)}</p>
      <p>${m.concepte ?? ''}</p>
      <div class="modal-section">
        <label>Préstec
          <select id="dp-prestec">
            <option value="">Selecciona...</option>
            ${prestecs
              .map((p) => {
                const rebut = rebutPer.get(p.id) ?? 0;
                return `<option value="${p.id}">${p.gaco_entitats_bancaries?.nom ?? '?'} · ${p.descripcio ?? ''} (rebut ${formatImport(rebut)} de ${formatImport(p.capital_inicial)})</option>`;
              })
              .join('')}
          </select>
        </label>
        <p id="dp-avis" style="font-size:13px; color:#b00020;"></p>
      </div>
      <p style="font-size:13px; color: var(--gaco-text-secondary);">
        Només lliga l'ingrés al préstec: no canvia el capital ni el pendent de la fitxa.
      </p>
      <button type="button" id="btn-dp-confirmar">Lligar i conciliar</button>
    `,
    onMount: (body) => {
      const sel = body.querySelector('#dp-prestec');
      sel.addEventListener('change', () => {
        const p = prestecs.find((x) => x.id === sel.value);
        const avis = body.querySelector('#dp-avis');
        if (!p || p.capital_inicial === null) {
          avis.textContent = '';
          return;
        }
        const total = (rebutPer.get(p.id) ?? 0) + Number(m.import);
        avis.textContent =
          total > Number(p.capital_inicial) + 0.005
            ? `Amb aquest ingrés es rebria ${formatImport(total)}, més que el capital del préstec (${formatImport(p.capital_inicial)}).`
            : '';
      });
      body.querySelector('#btn-dp-confirmar').addEventListener('click', async () => {
        if (!sel.value) return alert('Cal triar un préstec.');
        body.querySelector('#btn-dp-confirmar').disabled = true;
        const { error: errM } = await supabase
          .from('gaco_moviments_n43')
          .update({ estat: 'conciliat', tipus_moviment: 'altres', prestec_id: sel.value })
          .eq('id', m.id);
        if (errM) {
          alert("Error lligant la disposició (has executat l'ALTER TABLE de prestec_id?): " + errM.message);
          body.querySelector('#btn-dp-confirmar').disabled = false;
          return;
        }
        closeModal();
        render();
      });
    },
  });
}

// --- Amortització extraordinària (cobrament d'ajuts, Secció de Crèdit) ---

async function obrirModalAmortitzacioExtra(moviment) {
  const { data: prestecs, error } = await supabase
    .from('gaco_prestecs')
    .select('id, descripcio, gaco_entitats_bancaries ( nom )')
    .eq('estat', 'actiu')
    .order('descripcio');

  if (error) {
    alert('Error carregant préstecs: ' + error.message);
    return;
  }

  openModal({
    title: `Amortització extraordinària de ${formatImport(moviment.import)}`,
    bodyHtml: `
      <p>${formatData(moviment.data_valor)} · ${etiquetaCompte(moviment.gaco_comptes)}</p>
      <label>Préstec
        <select id="ax-prestec">
          ${prestecs.map((p) => `<option value="${p.id}">${p.gaco_entitats_bancaries?.nom ?? '?'} · ${p.descripcio ?? ''}</option>`).join('')}
        </select>
      </label>
      <label>Import amortitzat (€) <input type="number" id="ax-import" step="0.01" value="${Math.abs(moviment.import)}" /></label>
      <label>Efecte sobre les quotes futures
        <select id="ax-mode">
          <option value="escurcar">Escurçar el termini (la quota es manté)</option>
          <option value="reduir">Reduir la quota (el termini es manté)</option>
        </select>
      </label>
      <button type="button" id="btn-confirmar-ax">Confirmar</button>
    `,
    onMount: (bodyEl) => {
      bodyEl.querySelector('#btn-confirmar-ax').addEventListener('click', async () => {
        const prestecId = bodyEl.querySelector('#ax-prestec').value;
        const import_ = parseFloat(bodyEl.querySelector('#ax-import').value);
        const mode = bodyEl.querySelector('#ax-mode').value;
        await confirmarAmortitzacioExtra(moviment, prestecId, import_, mode);
      });
    },
  });
}

async function confirmarAmortitzacioExtra(moviment, prestecId, import_, mode) {
  const { error: errIns } = await supabase.from('gaco_amortitzacions_extraordinaries').insert({
    prestec_id: prestecId,
    data: moviment.data_valor,
    import: import_,
    moviment_n43_id: moviment.id,
  });
  if (errIns) {
    alert('Error registrant l\'amortització: ' + errIns.message);
    return;
  }

  const { data: prestec } = await supabase
    .from('gaco_prestecs')
    .select('capital_pendent, tipus_interes, periodicitat, data_fi_prevista')
    .eq('id', prestecId)
    .single();

  let missatgeRecalcul = '';
  if (prestec) {
    const nouCapital = +(prestec.capital_pendent - import_).toFixed(2);
    const canvis = { capital_pendent: nouCapital };

    // "Reduir quota": mateix termini, nova quota fixa (fórmula d'anualitat).
    if (mode === 'reduir' && prestec.tipus_interes && prestec.data_fi_prevista && prestec.periodicitat !== 'altres') {
      const pasMesos = prestec.periodicitat === 'trimestral' ? 3 : 1;
      const periodesAny = prestec.periodicitat === 'trimestral' ? 4 : 12;
      const i = prestec.tipus_interes / 100 / periodesAny;

      let n = 0;
      const d = new Date(moviment.data_valor); // UTC mitjanit
      const dataFi = new Date(prestec.data_fi_prevista);
      d.setUTCMonth(d.getUTCMonth() + pasMesos);
      while (d <= dataFi) {
        n++;
        d.setUTCMonth(d.getUTCMonth() + pasMesos);
      }

      if (n > 0) {
        const novaQuota = i === 0 ? nouCapital / n : (nouCapital * i) / (1 - Math.pow(1 + i, -n));
        canvis.quota_periodica = +novaQuota.toFixed(2);
        missatgeRecalcul = `Nova quota calculada: ${formatImport(canvis.quota_periodica)} (${n} quotes restants).`;
      }
    }

    await supabase.from('gaco_prestecs').update(canvis).eq('id', prestecId);
  }

  const { error: errMoviment } = await supabase
    .from('gaco_moviments_n43')
    .update({ estat: 'conciliat', tipus_moviment: 'rebut' })
    .eq('id', moviment.id);
  if (errMoviment) {
    alert('Registrat, però hi ha hagut un error marcant el moviment com a conciliat: ' + errMoviment.message);
  }

  alert(
    `Amortització registrada. ${missatgeRecalcul}\n\n` +
      `Ara aneu a Finançament → Préstecs → Veure quotes i premeu "Generar / recalcular" perquè el quadre de quotes pendents reflecteixi el nou capital.`
  );

  closeModal();
  render();
}

// No es toca l'estat si ja és 'pendent_liquidar_soci'/'liquidada_soci' — flux propi de socis.
// --- Retrocessió d'una despesa ja pagada (opció A: resta de la despesa, no ingrés a part) ---

async function obrirModalRetrocessio(m) {
  const { data: candidates, error } = await supabase
    .from('gaco_factures_rebudes')
    .select('id, num_factura, data_factura, total, contrapart_nom, gaco_proveidors ( nom )')
    .in('estat', ['pagada', 'pagada_parcial'])
    .order('data_factura', { ascending: false })
    .limit(200);
  if (error) {
    alert('Error cercant despeses: ' + error.message);
    return;
  }

  const importObjectiu = Math.abs(m.import);
  const candidatesAmbNom = candidates.map((f) => ({
    ...f,
    nom: f.gaco_proveidors?.nom || f.contrapart_nom || '?',
  }));
  candidatesAmbNom.sort((a, b) => Math.abs(a.total - importObjectiu) - Math.abs(b.total - importObjectiu));

  openModal({
    title: `Retrocessió de ${formatImport(m.import)}`,
    wide: true,
    bodyHtml: `
      <p>${formatData(m.data_valor)} · ${etiquetaCompte(m.gaco_comptes)}</p>
      <p>${m.concepte ?? ''}</p>
      <div class="modal-section">
        <input type="text" id="rc-cerca" placeholder="Filtrar per proveïdor o número..." style="width:100%; padding:8px;" />
      </div>
      <div id="rc-llista">${candidatesAmbNom.map((f) => htmlCandidataRetrocessio(f)).join('') || '<p>No hi ha cap despesa pagada.</p>'}</div>
      <button type="button" id="btn-confirmar-retrocessio" disabled>Vincular com a devolució</button>
    `,
    onMount: (body) => {
      const inputCerca = body.querySelector('#rc-cerca');
      const llista = body.querySelector('#rc-llista');
      const btn = body.querySelector('#btn-confirmar-retrocessio');

      inputCerca.addEventListener('input', () => {
        const text = inputCerca.value.trim().toLowerCase();
        const filtrades = candidatesAmbNom.filter(
          (f) => f.nom.toLowerCase().includes(text) || (f.num_factura ?? '').toLowerCase().includes(text)
        );
        llista.innerHTML = filtrades.map((f) => htmlCandidataRetrocessio(f)).join('') || '<p>Cap resultat.</p>';
      });

      body.addEventListener('change', (e) => {
        if (e.target.name === 'despesa-candidata') btn.disabled = false;
      });

      btn.addEventListener('click', async () => {
        const triada = body.querySelector('input[name="despesa-candidata"]:checked');
        if (!triada) return;
        btn.disabled = true;
        btn.textContent = 'Vinculant...';
        await vincularRetrocessio(m, triada.value);
      });
    },
  });
}

function htmlCandidataRetrocessio(f) {
  return `
    <label class="modal-section" style="display:block; cursor:pointer;">
      <input type="radio" name="despesa-candidata" value="${f.id}" />
      <strong>${f.nom}</strong>${f.num_factura ? ' · ' + f.num_factura : ''} — ${formatData(f.data_factura)} · Total: ${formatImport(f.total)}
    </label>
  `;
}

async function vincularRetrocessio(m, facturaId) {
  const { error: errIns } = await supabase.from('gaco_pagaments_factures_rebudes').insert({
    factura_id: facturaId,
    tipus_moviment: 'devolucio',
    data_pagament: m.data_valor,
    import: Math.abs(m.import),
    compte_bancari_id: m.compte_id,
    moviment_n43_id: m.id,
  });
  if (errIns) {
    alert('Error vinculant la retrocessió: ' + errIns.message);
    return;
  }

  await recalcularFacturaRebuda(facturaId);

  const { error: errMoviment } = await supabase
    .from('gaco_moviments_n43')
    .update({ estat: 'conciliat', tipus_moviment: 'fra_rebuda' })
    .eq('id', m.id);
  if (errMoviment) {
    alert('Vinculat, però hi ha hagut un error marcant el moviment com a conciliat: ' + errMoviment.message);
  }

  closeModal();
  render();
}

async function recalcularFacturaRebuda(facturaId) {
  const { data: factura } = await supabase
    .from('gaco_factures_rebudes')
    .select('total, estat, tipus_factura')
    .eq('id', facturaId)
    .single();
  if (!factura || ['pendent_liquidar_soci', 'liquidada_soci'].includes(factura.estat)) return;

  const { data: pagaments } = await supabase
    .from('gaco_pagaments_factures_rebudes')
    .select('import, tipus_moviment')
    .eq('factura_id', facturaId);

  const pagatBrut = (pagaments ?? [])
    .filter((p) => p.tipus_moviment !== 'devolucio')
    .reduce((s, p) => s + p.import, 0);
  const devolucions = (pagaments ?? [])
    .filter((p) => p.tipus_moviment === 'devolucio')
    .reduce((s, p) => s + Math.abs(p.import), 0);
  const pagatNet = +(pagatBrut - devolucions).toFixed(2);
  const total = factura.total ?? 0;

  // 'despesa' (comissions, nòmines...): una devolució sol ser una retrocessió/
  // bonificació — no reobre el deute, es basa en el pagat brut (import_pagat
  // mostra el net perquè es vegi la retrocessió).
  // 'factura' (proveïdor amb número real): una devolució sol ser un retorn
  // comercial — sí reobre pendent, es basa en el pagat net, com abans.
  const esDespesa = factura.tipus_factura === 'despesa';
  const pagatPerEstat = esDespesa ? pagatBrut : pagatNet;
  const pendent = +(total - pagatPerEstat).toFixed(2);
  const nouEstat = pendent <= 0.005 ? 'pagada' : pagatPerEstat > 0 ? 'pagada_parcial' : 'pendent';

  await supabase
    .from('gaco_factures_rebudes')
    .update({ import_pagat: pagatNet, import_pendent: pendent, estat: nouEstat })
    .eq('id', facturaId);
}

// Només es toca l'estat si ja estava emesa (no en fase d'esborrany/pressupost).
async function recalcularFacturaEmesa(facturaId) {
  const { data: factura } = await supabase
    .from('gaco_factures_emeses')
    .select('total, estat')
    .eq('id', facturaId)
    .single();
  if (!factura || ['esborrany', 'pressupost_enviat', 'pressupost_acceptat'].includes(factura.estat)) return;

  const { data: cobraments } = await supabase
    .from('gaco_cobraments_factures_emeses')
    .select('import, tipus_moviment')
    .eq('factura_id', facturaId);

  const cobrat = (cobraments ?? []).reduce(
    (s, c) => s + (c.tipus_moviment === 'devolucio' ? -Math.abs(c.import) : c.import),
    0
  );
  const total = factura.total ?? 0;
  const pendent = +(total - cobrat).toFixed(2);
  const nouEstat = pendent <= 0.005 ? 'cobrada' : cobrat > 0 ? 'cobrada_parcial' : 'emesa';

  await supabase
    .from('gaco_factures_emeses')
    .update({ import_cobrat: cobrat, import_pendent: pendent, estat: nouEstat })
    .eq('id', facturaId);
}

// ============================================================================
// Menú "Què és?" — les opcions depenen del signe del moviment
// ============================================================================

function diesEntre(dataA, dataB) {
  return Math.abs(Date.parse(dataA + 'T00:00:00Z') - Date.parse(dataB + 'T00:00:00Z')) / 86400000;
}

function obrirModalQueEs(m) {
  const esCarrec = m.import < 0;
  const opcions = esCarrec
    ? [
        ...(m.gaco_comptes?.tipus === 'credit' ? [['liquidacio-polissa', 'Liquidació trimestral de la pòlissa (interessos + comissions)']] : []),
        ['factura', "Pagament d'una factura o despesa ja registrada"],
        ['repartir', 'Repartir entre diverses factures o despeses (p. ex. nòmines)'],
        ['nova-despesa', 'Nova despesa (comissió bancària, taxa...)'],
        ['prestec', 'Quota de préstec'],
        ['amortitzacio', 'Amortització extraordinària de préstec'],
        ['traspas', 'Traspàs a un altre compte propi'],
        ['retorn-linia', "Retorn de capital d'una línia de crèdit d'una persona"],
        ['interessos-linia', "Pagament d'interessos d'una línia de crèdit d'una persona (amb retenció)"],
        ['soci', 'Moviment amb un soci o RNA (compte 555)'],
		['bestreta', m.import < 0 ? 'Bestreta a un treballador' : "Devolució de bestreta d'un treballador"],
        ['sense-factura', 'Sense factura (altres)'],
      ]
    : [
        ['factura', "Cobrament d'una factura emesa"],
        ['repartir', 'Repartir entre diverses factures emeses (cobrament de més d\'una factura o parcial)'],
        ['disposicio-prestec', "Disposició d'un préstec (entrada de capital)"],
        ['disposicio-linia', "Disposició d'una línia de crèdit d'una persona (entrada de capital)"],
        ['retrocessio', "Retrocessió d'una despesa ja pagada (comissió, etc.)"],
        ['traspas', "Traspàs des d'un altre compte propi"],
        ['soci', 'Moviment amb un soci o RNA (compte 555)'],
		['bestreta', m.import < 0 ? 'Bestreta a un treballador' : "Devolució de bestreta d'un treballador"],
        ['sense-factura', 'Ingrés sense despesa relacionada (ajut o subvenció, altres)'],
      ];

  openModal({
    title: `Què és aquest moviment de ${formatImport(m.import)}?`,
    bodyHtml: `
      <p>${formatData(m.data_valor)} · ${etiquetaCompte(m.gaco_comptes)}</p>
      <p>${m.concepte ?? ''}</p>
      ${m.referencia ? `<p style="color: var(--gaco-text-secondary); font-size: 13px;">${m.referencia}</p>` : ''}
      <div>
        ${opcions
          .map(
            ([clau, text]) =>
              `<button type="button" data-opcio="${clau}" style="display:block; width:100%; text-align:left; margin-bottom:6px; padding:10px;">${text}</button>`
          )
          .join('')}
      </div>
    `,
    onMount: (body) => {
      body.querySelectorAll('[data-opcio]').forEach((btn) => {
        btn.addEventListener('click', () => {
          switch (btn.dataset.opcio) {
            case 'factura':
              return obrirModalVincular(m);
            case 'repartir':
              return obrirModalRepartir(m);
            case 'retrocessio':
              return obrirModalRetrocessio(m);
            case 'disposicio-prestec':
              return obrirModalDisposicioPrestec(m);
            case 'nova-despesa':
              return obrirModalNovaDespesa(m);
            case 'prestec':
              return obrirModalVincularPrestec(m);
            case 'amortitzacio':
              return obrirModalAmortitzacioExtra(m);
            case 'traspas':
              return obrirModalTraspasManual(m);
			case 'bestreta':
			  return obrirModalBestreta(m);  
            case 'sense-factura':
              return obrirModalClassificar(m);
            case 'liquidacio-polissa':
              return obrirModalLiquidacioPolissa(m);
            case 'soci':
              return obrirModalMovimentSoci(m);
            case 'disposicio-linia':
            case 'retorn-linia':
              return obrirModalMovimentLinia(m);
            case 'interessos-linia':
              return obrirModalInteressosLinia(m);
          }
        });
      });
    },
  });
}

// --- Nova despesa creada des del propi moviment (comissions, taxes...) ---

async function obrirModalNovaDespesa(m) {
  const [{ data: proveidors }, { data: conceptes }] = await Promise.all([
    supabase.from('gaco_proveidors').select('id, nom').eq('actiu', true).order('nom'),
    supabase.from('gaco_conceptes_comptables').select('id, grup, nom').eq('actiu', true).eq('tipus', 'despesa').order('grup').order('nom'),
  ]);

  openModal({
    title: `Nova despesa de ${formatImport(Math.abs(m.import))}`,
    wide: true,
    bodyHtml: `
      <p>${formatData(m.data_valor)} · ${etiquetaCompte(m.gaco_comptes)}</p>
      <p>${m.concepte ?? ''}</p>
      <div class="modal-section">
        <label>Proveïdor (o nom lliure)
          <input type="text" id="nd-proveidor" list="dl-nd-proveidors" placeholder="p. ex. IBERCAJA" />
          <datalist id="dl-nd-proveidors">${(proveidors ?? []).map((p) => `<option value="${p.nom}"></option>`).join('')}</datalist>
        </label>
        <label>Concepte
          <select id="nd-concepte">
            <option value="">Selecciona...</option>
            ${(conceptes ?? []).map((c) => `<option value="${c.id}">${c.grup} — ${c.nom}</option>`).join('')}
          </select>
        </label>
        <label>Descripció <input type="text" id="nd-descripcio" value="${(m.concepte ?? '').replace(/"/g, '&quot;')}" /></label>
        <label>IVA (%) — les comissions bancàries solen ser exemptes
          <input type="number" id="nd-iva" value="0" step="0.01" style="width:80px;" /></label>
        <label>Activitat
          <select id="nd-activitat">
            <option value="comuna">Comuna</option>
            <option value="fruita_cereal">Fruita/cereal</option>
            <option value="serveis">Serveis</option>
          </select>
        </label>
        <label>Núm. factura (opcional) <input type="text" id="nd-num" /></label>
      </div>
      <p style="font-size:13px; color: var(--gaco-text-secondary);">
        Es crea la despesa a Documents → Factures rebudes com a "Despesa", ja pagada amb aquest moviment.
      </p>
      <button type="button" id="btn-crear-despesa">Crear i conciliar</button>
    `,
    onMount: (body) => {
      body.querySelector('#btn-crear-despesa').addEventListener('click', async () => {
        const nom = body.querySelector('#nd-proveidor').value.trim();
        const concepteId = body.querySelector('#nd-concepte').value;
        if (!nom) return alert('Cal indicar un proveïdor o un nom.');
        if (!concepteId) return alert('Cal triar un concepte.');
        const prov = (proveidors ?? []).find((p) => p.nom.toLowerCase() === nom.toLowerCase());
        body.querySelector('#btn-crear-despesa').disabled = true;
        await crearDespesaDesDeMoviment(m, {
          proveidorId: prov?.id ?? null,
          proveidorNom: nom,
          concepteId,
          descripcio: body.querySelector('#nd-descripcio').value.trim() || null,
          ivaPct: Number(body.querySelector('#nd-iva').value) || 0,
          activitat: body.querySelector('#nd-activitat').value,
          numFactura: body.querySelector('#nd-num').value.trim() || null,
        });
      });
    },
  });
}

async function crearDespesaDesDeMoviment(m, d) {
  const total = Math.abs(m.import);
  const base = Math.round((total / (1 + d.ivaPct / 100)) * 100) / 100;
  const iva = Math.round((total - base) * 100) / 100;

  const { data: factura, error } = await supabase
    .from('gaco_factures_rebudes')
    .insert({
      tipus_factura: 'despesa',
      proveidor_id: d.proveidorId,
      contrapart_nom: d.proveidorId ? null : d.proveidorNom,
      num_factura: d.numFactura,
      data_factura: m.data_valor,
      data_recepcio: m.data_valor,
      activitat: d.activitat,
      exercici: Number(m.data_valor.slice(0, 4)),
      imprevist: false,
      confirming_id: null,
      base_imposable: base,
      iva,
      suplits: 0,
      total,
      import_pagat: 0,
      import_pendent: total,
      estat: 'pendent',
      forma_pagament: 'compte_bancari',
      compte_bancari_id: m.compte_id,
    })
    .select('id')
    .single();
  if (error) {
    alert('Error creant la despesa: ' + error.message);
    return;
  }

  const { error: errLinia } = await supabase.from('gaco_detall_factures_rebudes').insert({
    factura_id: factura.id,
    categoria_id: d.concepteId,
    descripcio: d.descripcio,
    quantitat: 1,
    preu_unitari: base,
    descompte_pct: null,
    import_base: base,
    import_descompte: null,
    total_linia: base,
    iva_pct: d.ivaPct,
    iva,
    proveidor_suplit_id: null,
    immobilitzat_id: null,
  });
  if (errLinia) {
    await supabase.from('gaco_factures_rebudes').delete().eq('id', factura.id); // no deixar una despesa sense línia
    alert('Error creant la línia de la despesa: ' + errLinia.message);
    return;
  }

  // Reaprofita el flux normal: pagament amb moviment_n43_id, recàlcul d'estat i moviment conciliat.
  await vincular(m, factura.id);
}

// --- Liquidació trimestral d'una pòlissa de crèdit ---
// Crea gaco_liquidacions_polissa (amb el detall del càlcul) + una despesa a
// gaco_factures_rebudes (proveïdor = banc, IVA 0, una línia per concepte) i
// concilia el moviment. Si ja hi havia la liquidació del mateix final de
// període registrada a mà (sense moviment), la completa en lloc de duplicar-la.

function dataMesDies(dataStr, dies) {
  const d = new Date(dataStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + dies);
  return d.toISOString().slice(0, 10);
}

async function obrirModalLiquidacioPolissa(m) {
  const [{ data: condData }, { data: revisions }, { data: ultimes }, { data: proveidors }, { data: conceptes }] = await Promise.all([
    supabase.from('gaco_polisses_condicions').select('*').eq('compte_id', m.compte_id).order('data_formalitzacio', { ascending: false }).limit(1),
    supabase.from('gaco_polisses_revisions_interes').select('*').eq('compte_id', m.compte_id),
    supabase.from('gaco_liquidacions_polissa').select('periode_fi').eq('compte_polissa_id', m.compte_id).not('periode_fi', 'is', null).lt('periode_fi', dataMesDies(m.data_valor, -1)).order('periode_fi', { ascending: false }).limit(1),
    supabase.from('gaco_proveidors').select('id, nom').eq('actiu', true).order('nom'),
    supabase.from('gaco_conceptes_comptables').select('id, grup, nom').eq('actiu', true).eq('tipus', 'despesa').order('grup').order('nom'),
  ]);
  const cond = condData?.[0];
  if (!cond) {
    alert('Aquesta pòlissa no té condicions registrades. Afegeix-les a Finançament → Pòlisses → Condicions.');
    return;
  }

  const totalMov = Math.abs(m.import);
  const fiDef = dataMesDies(m.data_valor, -1);
  const iniciDef = ultimes?.[0]?.periode_fi ? dataMesDies(ultimes[0].periode_fi, 1) : '';
  const nomBanc = m.gaco_comptes?.gaco_entitats_bancaries?.nom ?? '';
  const opcionsConcepte = (conceptes ?? []).map((c) => `<option value="${c.id}">${c.grup} — ${c.nom}</option>`).join('');

  openModal({
    title: `Liquidació de pòlissa de ${formatImport(totalMov)}`,
    wide: true,
    bodyHtml: `
      <p>${formatData(m.data_valor)} · ${etiquetaCompte(m.gaco_comptes)}</p>
      <div class="modal-section">
        <label>Inici del període <input type="date" id="lp-inici" value="${iniciDef}" /></label>
        <label>Fi del període <input type="date" id="lp-fi" value="${fiDef}" /></label>
        <label>Números deure (de l'extracte) <input type="number" step="0.01" id="lp-numeros" /></label>
        <label>Tipus nominal (%) <input type="number" step="0.001" id="lp-tipus" /></label>
        <label>TAE (informatiu) <input type="number" step="0.001" id="lp-tae" /></label>
        <button type="button" id="btn-lp-precalcular">Precalcular imports</button>
      </div>
      <div class="modal-section">
        <label>Interessos <input type="number" step="0.01" id="lp-interessos" /></label>
        <label>Excedits <input type="number" step="0.01" id="lp-excedits" value="0" /></label>
        <label>Comissió de no disposat <input type="number" step="0.01" id="lp-comissio" /></label>
        <p id="lp-quadre" style="font-size:13px;"></p>
      </div>
      <div class="modal-section">
        <label>Proveïdor (o nom lliure)
          <input type="text" id="lp-proveidor" list="dl-lp-proveidors" value="${nomBanc.replace(/"/g, '&quot;')}" />
          <datalist id="dl-lp-proveidors">${(proveidors ?? []).map((p) => `<option value="${p.nom}"></option>`).join('')}</datalist>
        </label>
        <label>Concepte dels interessos (i excedits)
          <select id="lp-concepte-int"><option value="">Selecciona...</option>${opcionsConcepte}</select></label>
        <label>Concepte de les comissions
          <select id="lp-concepte-com"><option value="">Selecciona...</option>${opcionsConcepte}</select></label>
        <label>Activitat
          <select id="lp-activitat">
            <option value="comuna">Comuna</option>
            <option value="fruita_cereal">Fruita/cereal</option>
            <option value="serveis">Serveis</option>
          </select></label>
      </div>
      <p style="font-size:13px; color: var(--gaco-text-secondary);">
        Es crea la liquidació, una despesa a Factures rebudes amb una línia per concepte (IVA 0%) i es concilia aquest moviment.
      </p>
      <button type="button" id="btn-lp-crear">Crear i conciliar</button>
    `,
    onMount: (body) => {
      const g = (id) => body.querySelector(id).value;
      const num = (id) => (g(id) === '' ? null : parseFloat(g(id)));

      const pintar = () => {
        const suma = Math.round(((num('#lp-interessos') ?? 0) + (num('#lp-excedits') ?? 0) + (num('#lp-comissio') ?? 0)) * 100) / 100;
        const ok = Math.abs(suma - totalMov) < 0.005;
        body.querySelector('#lp-quadre').innerHTML = `Suma de components: ${formatImport(suma)} · Moviment: ${formatImport(totalMov)} ${
          ok ? '✔' : `<strong style="color:#b00020;">⚠ diferència ${formatImport(Math.round((suma - totalMov) * 100) / 100)}</strong>`
        }`;
      };
      ['#lp-interessos', '#lp-excedits', '#lp-comissio'].forEach((id) => body.querySelector(id).addEventListener('input', pintar));

      body.querySelector('#btn-lp-precalcular').addEventListener('click', () => {
        const inici = g('#lp-inici');
        const fi = g('#lp-fi');
        const numeros = num('#lp-numeros');
        if (!inici || !fi || numeros === null) return alert('Cal indicar inici, fi i números deure.');
        if (g('#lp-tipus') === '') {
          const tv = tipusVigent(revisions ?? [], inici);
          if (tv !== null) body.querySelector('#lp-tipus').value = tv;
        }
        const tipus = num('#lp-tipus');
        if (tipus === null) return alert('No hi ha tipus vigent: indica el tipus nominal.');
        const t = calcularLiquidacio({
          numeros,
          dies: diesPeriode(inici, fi),
          tipusPct: tipus,
          limit: Number(cond.limit_import),
          comissioPct: Number(cond.comissio_disponibilitat_pct),
        });
        body.querySelector('#lp-interessos').value = t.interessos;
        body.querySelector('#lp-comissio').value = t.comissio;
        pintar();
      });
      pintar();

      body.querySelector('#btn-lp-crear').addEventListener('click', async () => {
        const inici = g('#lp-inici');
        const fi = g('#lp-fi');
        const interessos = num('#lp-interessos') ?? 0;
        const excedits = num('#lp-excedits') ?? 0;
        const comissio = num('#lp-comissio') ?? 0;
        const nom = g('#lp-proveidor').trim();
        const concepteInt = g('#lp-concepte-int');
        const concepteCom = g('#lp-concepte-com');
        if (!inici || !fi || fi < inici) return alert('Cal indicar un període vàlid.');
        if (Math.abs(interessos + excedits + comissio - totalMov) >= 0.005) return alert('La suma de components ha de coincidir amb el moviment.');
        if (!nom) return alert('Cal indicar un proveïdor o un nom.');
        if ((interessos + excedits > 0 && !concepteInt) || (comissio > 0 && !concepteCom)) return alert('Cal triar el concepte de cada import.');
        const prov = (proveidors ?? []).find((p) => p.nom.toLowerCase() === nom.toLowerCase());
        body.querySelector('#btn-lp-crear').disabled = true;
        const numeros = num('#lp-numeros');
        const dies = diesPeriode(inici, fi);
        await confirmarLiquidacioPolissa(m, {
          inici, fi, dies, numeros,
          saldoMitja: numeros !== null ? Math.round(((numeros * 100) / dies) * 100) / 100 : null,
          tipus: num('#lp-tipus'), tae: num('#lp-tae'),
          interessos, excedits, comissio,
          proveidorId: prov?.id ?? null, proveidorNom: nom,
          concepteInt, concepteCom, activitat: g('#lp-activitat'),
        });
      });
    },
  });
}

async function confirmarLiquidacioPolissa(m, d) {
  const total = Math.abs(m.import);

  // Liquidació ja registrada a mà amb el mateix final de període?
  const { data: existents } = await supabase
    .from('gaco_liquidacions_polissa')
    .select('id, moviment_n43_id')
    .eq('compte_polissa_id', m.compte_id)
    .eq('periode_fi', d.fi);
  const existent = existents?.[0] ?? null;
  if (existent?.moviment_n43_id) {
    alert('Aquesta liquidació (mateix final de període) ja està conciliada amb un altre moviment.');
    closeModal();
    return;
  }

  const descripcioPeriode = `${formatData(d.inici)} - ${formatData(d.fi)}`;
  const { data: factura, error } = await supabase
    .from('gaco_factures_rebudes')
    .insert({
      tipus_factura: 'despesa',
      proveidor_id: d.proveidorId,
      contrapart_nom: d.proveidorId ? null : d.proveidorNom,
      num_factura: null,
      data_factura: m.data_valor,
      data_recepcio: m.data_valor,
      activitat: d.activitat,
      exercici: Number(m.data_valor.slice(0, 4)),
      imprevist: false,
      confirming_id: null,
      base_imposable: total,
      iva: 0,
      suplits: 0,
      total,
      import_pagat: 0,
      import_pendent: total,
      estat: 'pendent',
      forma_pagament: 'compte_bancari',
      compte_bancari_id: m.compte_id,
    })
    .select('id')
    .single();
  if (error) {
    alert('Error creant la despesa: ' + error.message);
    return;
  }

  const linia = (concepteId, descripcio, import_) => ({
    factura_id: factura.id,
    categoria_id: concepteId,
    descripcio,
    quantitat: 1,
    preu_unitari: import_,
    descompte_pct: null,
    import_base: import_,
    import_descompte: null,
    total_linia: import_,
    iva_pct: 0,
    iva: 0,
    proveidor_suplit_id: null,
    immobilitzat_id: null,
  });
  const linies = [];
  if (d.interessos > 0) linies.push(linia(d.concepteInt, `Interessos pòlissa ${descripcioPeriode}`, d.interessos));
  if (d.excedits > 0) linies.push(linia(d.concepteInt, `Interessos d'excedits pòlissa ${descripcioPeriode}`, d.excedits));
  if (d.comissio > 0) linies.push(linia(d.concepteCom, `Comissió de no disponibilitat ${descripcioPeriode}`, d.comissio));

  const desfer = async () => {
    await supabase.from('gaco_detall_factures_rebudes').delete().eq('factura_id', factura.id);
    await supabase.from('gaco_factures_rebudes').delete().eq('id', factura.id);
  };

  const { error: errLinies } = await supabase.from('gaco_detall_factures_rebudes').insert(linies);
  if (errLinies) {
    await desfer();
    alert('Error creant les línies de la despesa: ' + errLinies.message);
    return;
  }

  const registre = {
    compte_polissa_id: m.compte_id,
    moviment_n43_id: m.id,
    factura_rebuda_id: factura.id,
    data: m.data_valor,
    periode_inici: d.inici,
    periode_fi: d.fi,
    dies: d.dies,
    numeros_deure: d.numeros,
    saldo_mitja: d.saldoMitja,
    tipus_nominal_pct: d.tipus,
    tae_pct: d.tae,
    import_interessos: d.interessos,
    import_excedits: d.excedits,
    import_comissio_no_disposat: d.comissio,
    import_total: total,
  };
  const { error: errLiq } = existent
    ? await supabase.from('gaco_liquidacions_polissa').update(registre).eq('id', existent.id)
    : await supabase.from('gaco_liquidacions_polissa').insert(registre);
  if (errLiq) {
    await desfer();
    alert('Error desant la liquidació: ' + errLiq.message);
    return;
  }

  // Flux normal: pagament amb moviment_n43_id, recàlcul d'estat i moviment conciliat.
  await vincular(m, factura.id);
}

// --- Moviment amb un soci o amb RNA (compte corrent, 555) ---
// L'apunt té el mateix signe que el moviment bancari: una sortida de diners cap a la
// persona fa que ella deu més a la SL (apunt negatiu) i una entrada, que en deu menys
// (apunt positiu). Les factures i arrendaments no passen per aquí: són a Factures rebudes.

async function obrirModalMovimentSoci(m) {
  const { data: persones, error } = await supabase
    .from('gaco_socis')
    .select('id, nom, tipus')
    .eq('actiu', true)
    .order('tipus')
    .order('nom');
  if (error) {
    alert('Error carregant les persones: ' + error.message);
    return;
  }
  if (!persones?.length) {
    alert('Cap soci donat d\'alta. Afegeix-lo a Finançament → Compte corrent socis.');
    return;
  }

  const esCarrec = m.import < 0;
  openModal({
    title: `Moviment amb un soci o RNA de ${formatImport(m.import)}`,
    bodyHtml: `
      <p>${formatData(m.data_valor)} · ${etiquetaCompte(m.gaco_comptes)}</p>
      <p>${m.concepte ?? ''}</p>
      <p style="font-size:13px;">${
        esCarrec
          ? 'Sortida de diners de la SL: la persona en deu més a la SL (apunt negatiu al seu compte).'
          : 'Entrada de diners a la SL: la persona en deu menys a la SL (apunt positiu al seu compte).'
      }</p>
      <div class="modal-section">
        <label>Persona
          <select id="ms-persona">
            <option value="">Selecciona...</option>
            ${persones.map((p) => `<option value="${p.id}">${p.nom}${p.tipus === 'vinculat' ? ' (préstecs a RNA)' : ''}</option>`).join('')}
          </select>
        </label>
        <label>Concepte (el del banc) <input type="text" id="ms-concepte" value="${(m.referencia || m.concepte || '').replace(/"/g, '&quot;')}" /></label>
        <label>Motiu (opcional) — per a què és
          <textarea id="ms-motiu" maxlength="500" style="width:100%; min-height:60px;" placeholder="p. ex. IBI Vinatesa · autònom i préstec X · assegurança..."></textarea>
        </label>
      </div>
      <button type="button" id="btn-ms-confirmar">Registrar i conciliar</button>
    `,
    onMount: (body) => {
      body.querySelector('#btn-ms-confirmar').addEventListener('click', async () => {
        const sociId = body.querySelector('#ms-persona').value;
        if (!sociId) return alert('Cal triar una persona.');
        body.querySelector('#btn-ms-confirmar').disabled = true;

        const { error: errA } = await supabase.from('gaco_socis_compte_corrent').insert({
          soci_id: sociId,
          data: m.data_valor,
          concepte: body.querySelector('#ms-concepte').value.trim() || 'Moviment bancari',
          motiu: body.querySelector('#ms-motiu').value.trim() || null,
          tipus_moviment: esCarrec ? 'transferencia_a_soci' : 'transferencia_de_soci',
          import: m.import,
          moviment_n43_id: m.id,
        });
        if (errA) {
          alert('Error registrant l\'apunt (has executat schema_socis.sql?): ' + errA.message);
          body.querySelector('#btn-ms-confirmar').disabled = false;
          return;
        }

        const { error: errM } = await supabase
          .from('gaco_moviments_n43')
          .update({ estat: 'conciliat', tipus_moviment: 'reintegrament_soci' })
          .eq('id', m.id);
        if (errM) {
          await supabase.from('gaco_socis_compte_corrent').delete().eq('moviment_n43_id', m.id);
          alert('Error conciliant el moviment: ' + errM.message);
          body.querySelector('#btn-ms-confirmar').disabled = false;
          return;
        }
        closeModal();
        render();
      });
    },
  });
}

// --- Classificar sense factura (retrocessió, ajut, subvenció...) ---

async function obrirModalClassificar(m) {
  const { data: conceptes } = await supabase
    .from('gaco_conceptes_comptables')
    .select('id, grup, nom, tipus')
    .eq('actiu', true)
    .order('grup')
    .order('nom');

  openModal({
    title: `Classificar ${formatImport(m.import)} sense factura`,
    wide: true,
    bodyHtml: `
      <p>${formatData(m.data_valor)} · ${etiquetaCompte(m.gaco_comptes)}</p>
      <p>${m.concepte ?? ''}</p>
      <p style="font-size:13px; color: var(--gaco-text-secondary);">
        Per a retrocessions, ajuts, subvencions i altres moviments sense factura. Els moviments amb un soci o RNA
        es registren amb l'opció "Moviment amb un soci o RNA", que els apunta al compte corrent.
      </p>
      <label>Concepte
        <select id="cl-concepte">
          <option value="">Selecciona...</option>
          ${(conceptes ?? []).map((c) => `<option value="${c.id}">${c.grup} — ${c.nom} (${c.tipus})</option>`).join('')}
        </select>
      </label>
      <p style="font-size:13px; color: var(--gaco-text-secondary);">
        Si és la retrocessió d'una comissió, trieu el mateix concepte que la despesa: als informes per concepte
        quedaran compensades.
      </p>
      <button type="button" id="btn-classificar">Confirmar</button>
    `,
    onMount: (body) => {
      body.querySelector('#btn-classificar').addEventListener('click', async () => {
        const concepteId = body.querySelector('#cl-concepte').value || null;
        if (!concepteId) return alert('Cal triar un concepte.');
        const { error } = await supabase
          .from('gaco_moviments_n43')
          .update({ estat: 'conciliat', tipus_moviment: 'altres', categoria_id: concepteId })
          .eq('id', m.id);
        if (error) return alert('Error classificant el moviment: ' + error.message);
        closeModal();
        render();
      });
    },
  });
}

// --- Traspàs manual: triar la parella entre els moviments pendents d'altres comptes ---

async function obrirModalTraspasManual(m) {
  const dia = 86400000;
  const centre = Date.parse(m.data_valor + 'T00:00:00Z');
  const des = new Date(centre - 5 * dia).toISOString().slice(0, 10);
  const fins = new Date(centre + 5 * dia).toISOString().slice(0, 10);

  const { data: candidats, error } = await supabase
    .from('gaco_moviments_n43')
    .select('id, data_valor, import, concepte, gaco_comptes ( descripcio, tipus, gaco_entitats_bancaries ( nom ) )')
    .eq('estat', 'pendent')
    .neq('compte_id', m.compte_id)
    .eq('import', -m.import)
    .gte('data_valor', des)
    .lte('data_valor', fins)
    .order('data_valor');
  if (error) {
    alert('Error cercant la parella del traspàs: ' + error.message);
    return;
  }

  openModal({
    title: `Traspàs de ${formatImport(m.import)}`,
    wide: true,
    bodyHtml: `
      <p>${formatData(m.data_valor)} · ${etiquetaCompte(m.gaco_comptes)}</p>
      <p style="font-size:13px; color: var(--gaco-text-secondary);">
        Moviments pendents d'altres comptes amb l'import exacte contrari, a ±5 dies.
      </p>
      ${(candidats ?? [])
        .map(
          (c) => `
        <label class="modal-section" style="display:block; cursor:pointer;">
          <input type="radio" name="parella" value="${c.id}" />
          <strong>${etiquetaCompte(c.gaco_comptes)}</strong> — ${formatData(c.data_valor)} · ${formatImport(c.import)}
          <span style="color: var(--gaco-text-secondary);"> ${c.concepte ?? ''}</span>
        </label>`
        )
        .join('')}
      <label class="modal-section" style="display:block; cursor:pointer;">
        <input type="radio" name="parella" value="sense" ${(candidats ?? []).length ? '' : 'checked'} />
        L'altre moviment encara no està importat (marcar només aquest com a traspàs)
      </label>
      <button type="button" id="btn-confirmar-traspas-manual">Confirmar traspàs</button>
    `,
    onMount: (body) => {
      body.querySelector('#btn-confirmar-traspas-manual').addEventListener('click', async () => {
        const triat = body.querySelector('input[name="parella"]:checked');
        if (!triat) return alert('Trieu una opció.');
        const ids = triat.value === 'sense' ? [m.id] : [m.id, triat.value];
        const { error: errUpd } = await supabase
          .from('gaco_moviments_n43')
          .update({ estat: 'traspas_intern', tipus_moviment: 'traspas' })
          .in('id', ids);
        if (errUpd) return alert('Error confirmant el traspàs: ' + errUpd.message);
        closeModal();
        render();
      });
    },
  });
}
// --- Bestreta a un treballador (o devolució) ---
// L'apunt té el mateix signe que el moviment bancari: una sortida (bestreta) és negativa,
// una entrada (devolució) és positiva. El sou normal es concilia com a pagament de la despesa.

async function obrirModalBestreta(m) {
  const { data: persones, error } = await supabase
    .from('gaco_treballadors')
    .select('id, nom')
    .eq('actiu', true)
    .order('nom');
  if (error) {
    alert('Error carregant els treballadors: ' + error.message);
    return;
  }
  if (!persones?.length) {
    alert('Cap treballador donat d\'alta.');
    return;
  }

  openModal({
    title: `${m.import < 0 ? 'Bestreta' : 'Devolució de bestreta'} de ${formatImport(m.import)}`,
    bodyHtml: `
      <p>${formatData(m.data_valor)} · ${etiquetaCompte(m.gaco_comptes)}</p>
      <p>${m.concepte ?? ''}</p>
      <div class="modal-section">
        <label>Treballador
          <select id="bt-persona">
            <option value="">Selecciona...</option>
            ${persones.map((p) => `<option value="${p.id}">${p.nom}</option>`).join('')}
          </select>
        </label>
        <label>Motiu <input type="text" id="bt-motiu" /></label>
      </div>
      <button type="button" id="btn-bt-confirmar">Registrar i conciliar</button>
    `,
    onMount: (body) => {
      body.querySelector('#btn-bt-confirmar').addEventListener('click', async () => {
        const id = body.querySelector('#bt-persona').value;
        if (!id) return alert('Cal triar un treballador.');
        body.querySelector('#btn-bt-confirmar').disabled = true;

        const { error: errA } = await supabase.from('gaco_treballadors_apunts').insert({
          treballador_id: id,
          data: m.data_valor,
          concepte: m.import < 0 ? 'Bestreta' : 'Devolució de bestreta',
          tipus_moviment: 'bestreta',
          import: m.import,
          motiu: body.querySelector('#bt-motiu').value.trim() || null,
          moviment_n43_id: m.id,
        });
        if (errA) {
          alert("Error registrant l'apunt: " + errA.message);
          body.querySelector('#btn-bt-confirmar').disabled = false;
          return;
        }

        const { error: errM } = await supabase
          .from('gaco_moviments_n43')
          .update({ estat: 'conciliat', tipus_moviment: 'altres' })
          .eq('id', m.id);
        if (errM) {
          await supabase.from('gaco_treballadors_apunts').delete().eq('moviment_n43_id', m.id);
          alert('Error conciliant el moviment: ' + errM.message);
          body.querySelector('#btn-bt-confirmar').disabled = false;
          return;
        }
        closeModal();
        render();
      });
    },
  });
}

// --- Línies de crèdit concedides per una persona (Finançament → Línies de crèdit socis) ---
// Disposició (entrada) i retorn (sortida): només lliga el moviment a la línia (linia_credit_id).
// No passa pel compte corrent del soci. Disposat = suma dels moviments lligats.

async function carregarLiniesActives() {
  const [{ data: linies, error }, { data: movs, error: errM }] = await Promise.all([
    supabase
      .from('gaco_linies_credit_socis')
      .select('id, descripcio, limit_import, tipus_interes_pct, base_dies, retencio_pct, periodicitat, soci:gaco_socis(id, nom, nif, proveidor_id)')
      .eq('actiu', true)
      .order('data_formalitzacio'),
    supabase.from('gaco_moviments_n43').select('linia_credit_id, data_valor, import').not('linia_credit_id', 'is', null),
  ]);
  if (error || errM) {
    alert("Error carregant les línies de crèdit (has executat schema_linies_credit_socis.sql?): " + (error ?? errM).message);
    return null;
  }
  if (!linies?.length) {
    alert("No hi ha cap línia de crèdit activa. Dona-la d'alta a Finançament → Línies de crèdit socis.");
    return null;
  }
  const movsPer = {};
  for (const x of movs ?? []) (movsPer[x.linia_credit_id] ??= []).push(x);
  return { linies, movsPer };
}

async function obrirModalMovimentLinia(m) {
  const r = await carregarLiniesActives();
  if (!r) return;
  const { linies, movsPer } = r;
  const entra = m.import > 0;

  openModal({
    title: `${entra ? 'Disposició' : 'Retorn'} de línia de crèdit de ${formatImport(Math.abs(m.import))}`,
    bodyHtml: `
      <p>${formatData(m.data_valor)} · ${etiquetaCompte(m.gaco_comptes)}</p>
      <p>${m.concepte ?? ''}</p>
      <div class="modal-section">
        <label>Línia
          <select id="ml-linia">
            <option value="">Selecciona...</option>
            ${linies
              .map((l) => `<option value="${l.id}">${l.soci?.nom ?? '?'}${l.descripcio ? ' · ' + l.descripcio : ''} (disposat ${formatImport(Math.max(0, dispostLinia(movsPer[l.id] ?? [])))} de ${formatImport(Number(l.limit_import))})</option>`)
              .join('')}
          </select>
        </label>
        <p id="ml-avis" style="font-size:13px; color:#b00020;"></p>
      </div>
      <p style="font-size:13px; color: var(--gaco-text-secondary);">
        Només lliga el moviment a la línia: no toca el compte corrent del soci ni genera cap despesa.
        ${entra ? '' : 'Si el pagament és d\'interessos (amb retenció), fes servir l\'opció "Pagament d\'interessos". Un mateix moviment no pot barrejar capital i interessos.'}
      </p>
      <button type="button" id="btn-ml-confirmar">Lligar i conciliar</button>
    `,
    onMount: (body) => {
      const sel = body.querySelector('#ml-linia');
      sel.addEventListener('change', () => {
        const l = linies.find((x) => x.id === sel.value);
        const avis = body.querySelector('#ml-avis');
        if (!l) return (avis.textContent = '');
        const nou = dispostLinia(movsPer[l.id] ?? []) + Number(m.import);
        avis.textContent =
          nou > Number(l.limit_import) + 0.005
            ? `Amb aquesta disposició el disposat seria ${formatImport(nou)}, per sobre del límit (${formatImport(Number(l.limit_import))}).`
            : nou < -0.005
              ? `Aquest retorn deixaria el disposat en ${formatImport(nou)} (negatiu): és més del que s'havia disposat.`
              : '';
      });
      body.querySelector('#btn-ml-confirmar').addEventListener('click', async () => {
        if (!sel.value) return alert('Cal triar una línia.');
        const avis = body.querySelector('#ml-avis').textContent;
        if (avis && !confirm(avis + '\n\nLligar-lo igualment?')) return;
        body.querySelector('#btn-ml-confirmar').disabled = true;
        const { error } = await supabase
          .from('gaco_moviments_n43')
          .update({ estat: 'conciliat', tipus_moviment: 'altres', linia_credit_id: sel.value })
          .eq('id', m.id);
        if (error) {
          alert("Error lligant el moviment (has executat l'ALTER TABLE de linia_credit_id?): " + error.message);
          body.querySelector('#btn-ml-confirmar').disabled = false;
          return;
        }
        closeModal();
        render();
      });
    },
  });
}

// Pagament d'interessos: crea la liquidació + una despesa (proveïdor = la persona; base = interessos
// bruts, IRPF = retenció, total = net pagat) i concilia el moviment pel flux normal (vincular).

function ultimDiaTrimestreAnterior(dataStr) {
  const any = Number(dataStr.slice(0, 4));
  const t = trimestreDe(dataStr);
  if (t === 1) return `${any - 1}-12-31`;
  return [`${any}-03-31`, `${any}-06-30`, `${any}-09-30`][t - 2];
}

async function obrirModalInteressosLinia(m) {
  const r = await carregarLiniesActives();
  if (!r) return;
  const { linies, movsPer } = r;
  const [{ data: ultimes }, { data: conceptes }] = await Promise.all([
    supabase.from('gaco_linies_credit_liquidacions').select('linia_id, periode_fi'),
    supabase.from('gaco_conceptes_comptables').select('id, grup, nom').eq('actiu', true).eq('tipus', 'despesa').order('grup').order('nom'),
  ]);
  const opcionsConcepte = (conceptes ?? []).map((c) => `<option value="${c.id}" ${/interess/i.test(c.nom) && /soci|l[ií]nia|cr[eè]dit/i.test(c.nom + ' ' + c.grup) ? 'selected' : ''}>${c.grup} — ${c.nom}</option>`).join('');
  const total = Math.abs(m.import);
  const fiDef = ultimDiaTrimestreAnterior(m.data_valor);

  openModal({
    title: `Pagament d'interessos de ${formatImport(total)}`,
    wide: true,
    bodyHtml: `
      <p>${formatData(m.data_valor)} · ${etiquetaCompte(m.gaco_comptes)}</p>
      <p>${m.concepte ?? ''}</p>
      <div class="modal-section">
        <label>Línia
          <select id="il-linia">
            <option value="">Selecciona...</option>
            ${linies.map((l) => `<option value="${l.id}">${l.soci?.nom ?? '?'}${l.descripcio ? ' · ' + l.descripcio : ''} (${Number(l.tipus_interes_pct)}%, retenció ${Number(l.retencio_pct)}%)</option>`).join('')}
          </select>
        </label>
        <label>Inici del període <input type="date" id="il-inici" /></label>
        <label>Fi del període <input type="date" id="il-fi" value="${fiDef}" /></label>
        <p id="il-calc" style="font-size:13px;"></p>
      </div>
      <div class="modal-section">
        <label>Interessos bruts (€) <input type="number" step="0.01" id="il-interessos" /></label>
        <p id="il-quadre" style="font-size:13px;"></p>
      </div>
      <div class="modal-section">
        <label>Concepte de la despesa
          <select id="il-concepte"><option value="">Selecciona...</option>${opcionsConcepte}</select></label>
        <label>Núm. de document <input type="text" id="il-num" /></label>
        <label>Activitat
          <select id="il-activitat">
            <option value="comuna">Comuna</option>
            <option value="fruita_cereal">Fruita/cereal</option>
            <option value="serveis">Serveis</option>
          </select></label>
      </div>
      <p style="font-size:13px; color: var(--gaco-text-secondary);">
        Es crea la liquidació, una despesa a Factures rebudes (interessos bruts, IRPF = retenció, total = net pagat) i es concilia aquest moviment.
        El pagament de la retenció (123) es controla a Línies de crèdit socis.
      </p>
      <button type="button" id="btn-il-crear">Crear i conciliar</button>
    `,
    onMount: (body) => {
      const g = (id) => body.querySelector(id).value;
      const sel = body.querySelector('#il-linia');
      let calc = null;
      let autoNum = '';

      const liniaTriada = () => linies.find((x) => x.id === sel.value) ?? null;

      function pintarQuadre() {
        const l = liniaTriada();
        const el = body.querySelector('#il-quadre');
        const brut = g('#il-interessos') === '' ? null : parseFloat(g('#il-interessos'));
        if (!l || brut === null) return (el.innerHTML = '');
        const ret = calcularRetencio(brut, Number(l.retencio_pct));
        const net = Math.round((brut - ret) * 100) / 100;
        const dif = Math.round((total - net) * 100) / 100;
        el.innerHTML = `Retenció ${formatImport(ret)} · net a pagar <strong>${formatImport(net)}</strong> · moviment ${formatImport(total)} ${
          Math.abs(dif) < 0.015 ? '✔' : `<strong style="color:#b00020;">⚠ diferència ${formatImport(dif)}</strong>`
        }`;
        return { ret, net, dif };
      }

      function recalcular() {
        const l = liniaTriada();
        const elCalc = body.querySelector('#il-calc');
        calc = null;
        if (!l || !g('#il-inici') || !g('#il-fi') || g('#il-fi') < g('#il-inici')) return (elCalc.textContent = '');
        calc = calcularInteressos(movsPer[l.id] ?? [], g('#il-inici'), g('#il-fi'), Number(l.tipus_interes_pct), l.base_dies);
        elCalc.innerHTML = `${calc.dies} dies · números ${formatImport(calc.numeros)} · màxim disposat ${formatImport(calc.maxDispost)} → interessos calculats <strong>${formatImport(calc.interessos)}</strong>`;
        body.querySelector('#il-interessos').value = calc.interessos;
        if (!g('#il-num') || g('#il-num') === autoNum) {
          autoNum = `INT ${etiquetaPeriode(g('#il-fi'), l.periodicitat ?? 'trimestral')}`;
          body.querySelector('#il-num').value = autoNum;
        }
        pintarQuadre();
      }

      sel.addEventListener('change', () => {
        const l = liniaTriada();
        if (l) {
          const ultimaFi = (ultimes ?? []).filter((x) => x.linia_id === l.id).reduce((mx, x) => (x.periode_fi > mx ? x.periode_fi : mx), '');
          const primer = (movsPer[l.id] ?? []).map((x) => x.data_valor).sort()[0] ?? '';
          body.querySelector('#il-inici').value = ultimaFi ? dataSuma(ultimaFi, 1) : primer;
          body.querySelector('#il-fi').value = ultimDiaPeriodeAnterior(m.data_valor, l.periodicitat ?? 'trimestral');
        }
        recalcular();
      });
      ['#il-inici', '#il-fi'].forEach((id) => body.querySelector(id).addEventListener('change', recalcular));
      body.querySelector('#il-interessos').addEventListener('input', pintarQuadre);

      body.querySelector('#btn-il-crear').addEventListener('click', async () => {
        const l = liniaTriada();
        const brut = g('#il-interessos') === '' ? null : parseFloat(g('#il-interessos'));
        if (!l) return alert('Cal triar una línia.');
        if (!g('#il-inici') || !g('#il-fi') || g('#il-fi') < g('#il-inici')) return alert('Cal indicar un període vàlid.');
        if (brut === null || !(brut > 0)) return alert('Cal indicar els interessos bruts.');
        if (!g('#il-concepte')) return alert('Cal triar el concepte de la despesa.');
        const q = pintarQuadre();
        if (Math.abs(q.dif) >= 0.015 && !confirm(`El net calculat (${formatImport(q.net)}) no coincideix amb el moviment (${formatImport(total)}). Continuar igualment?`)) return;
        body.querySelector('#btn-il-crear').disabled = true;
        await confirmarInteressosLinia(m, l, {
          inici: g('#il-inici'),
          fi: g('#il-fi'),
          dies: calc?.dies ?? Math.round((Date.parse(g('#il-fi')) - Date.parse(g('#il-inici'))) / 86400000) + 1,
          numeros: calc?.numeros ?? null,
          brut,
          retencio: q.ret,
          net: q.net,
          concepteId: g('#il-concepte'),
          num: g('#il-num').trim() || null,
          activitat: g('#il-activitat'),
        });
      });
    },
  });
}

async function confirmarInteressosLinia(m, l, d) {
  const { data: existents } = await supabase
    .from('gaco_linies_credit_liquidacions')
    .select('id')
    .eq('linia_id', l.id)
    .eq('periode_fi', d.fi);
  if (existents?.length) {
    alert('Ja hi ha una liquidació d\'aquesta línia amb el mateix final de període.');
    closeModal();
    return;
  }

  const persona = l.soci;
  const { data: factura, error } = await supabase
    .from('gaco_factures_rebudes')
    .insert({
      tipus_factura: 'despesa',
      proveidor_id: persona?.proveidor_id ?? null,
      contrapart_nom: persona?.proveidor_id ? null : persona?.nom ?? null,
      num_factura: d.num,
      data_factura: m.data_valor,
      data_recepcio: m.data_valor,
      activitat: d.activitat,
      exercici: Number(m.data_valor.slice(0, 4)),
      imprevist: false,
      confirming_id: null,
      base_imposable: d.brut,
      iva: 0,
      suplits: 0,
      irpf_pct: Number(l.retencio_pct),
      irpf: d.retencio,
      total: d.net,
      import_pagat: 0,
      import_pendent: d.net,
      estat: 'pendent',
      forma_pagament: 'compte_bancari',
      compte_bancari_id: m.compte_id,
    })
    .select('id')
    .single();
  if (error) {
    alert('Error creant la despesa: ' + error.message);
    return;
  }

  const desfer = async () => {
    await supabase.from('gaco_detall_factures_rebudes').delete().eq('factura_id', factura.id);
    await supabase.from('gaco_factures_rebudes').delete().eq('id', factura.id);
  };

  const { error: errLinia } = await supabase.from('gaco_detall_factures_rebudes').insert({
    factura_id: factura.id,
    categoria_id: d.concepteId,
    descripcio: `Interessos línia de crèdit ${formatData(d.inici)} - ${formatData(d.fi)}`,
    quantitat: 1,
    preu_unitari: d.brut,
    descompte_pct: null,
    import_base: d.brut,
    import_descompte: null,
    total_linia: d.brut,
    iva_pct: 0,
    iva: 0,
    proveidor_suplit_id: null,
    immobilitzat_id: null,
  });
  if (errLinia) {
    await desfer();
    alert('Error creant la línia de la despesa: ' + errLinia.message);
    return;
  }

  const { error: errLiq } = await supabase.from('gaco_linies_credit_liquidacions').insert({
    linia_id: l.id,
    moviment_n43_id: m.id,
    factura_rebuda_id: factura.id,
    data: m.data_valor,
    periode_inici: d.inici,
    periode_fi: d.fi,
    dies: d.dies,
    numeros: d.numeros,
    tipus_pct: Number(l.tipus_interes_pct),
    base_dies: l.base_dies,
    interessos_bruts: d.brut,
    retencio_pct: Number(l.retencio_pct),
    retencio: d.retencio,
    net: d.net,
  });
  if (errLiq) {
    await desfer();
    alert('Error desant la liquidació: ' + errLiq.message);
    return;
  }

  // Flux normal: pagament amb moviment_n43_id, recàlcul d'estat i moviment conciliat.
  await vincular(m, factura.id);
}
// ============================================================================
// AFEGIR AL FINAL DE js/modules/moviments/conciliacio.js
// Pagament d'interessos d'un préstec concedit per una persona (amb retenció).
// Reutilitza calcularInteressos i calcularRetencio, que ja s'importen de linies-socis.js.
// Crea una despesa a Factures rebudes (base = interessos bruts, IRPF = retenció,
// total = net pagat) i concilia el moviment pel flux normal (vincular).
// No crea cap liquidació: això és només per a línies de crèdit.
// ============================================================================

async function obrirModalInteressosPrestec(m) {
  const [{ data: prestecs, error }, { data: conceptes }, { data: proveidors }] = await Promise.all([
    supabase
      .from('gaco_prestecs')
      .select('id, descripcio, tipus_interes, activitat, data_inici, gaco_entitats_bancaries ( nom )')
      .eq('estat', 'actiu')
      .order('descripcio'),
    supabase.from('gaco_conceptes_comptables').select('id, grup, nom').eq('actiu', true).eq('tipus', 'despesa').order('grup').order('nom'),
    supabase.from('gaco_proveidors').select('id, nom').eq('actiu', true).order('nom'),
  ]);
  if (error) {
    alert('Error carregant els préstecs: ' + error.message);
    return;
  }
  if (!prestecs?.length) {
    alert("No hi ha cap préstec actiu. Dona'l d'alta a Finançament → Préstecs.");
    return;
  }

  const total = Math.abs(m.import);
  const opcionsConcepte = (conceptes ?? [])
    .map((c) => `<option value="${c.id}" ${/altres pr/i.test(c.nom) ? 'selected' : ''}>${c.grup} — ${c.nom}</option>`)
    .join('');

  openModal({
    title: `Pagament d'interessos de préstec de ${formatImport(total)}`,
    wide: true,
    bodyHtml: `
      <p>${formatData(m.data_valor)} · ${etiquetaCompte(m.gaco_comptes)}</p>
      <p>${m.concepte ?? ''}</p>
      <div class="modal-section">
        <label>Préstec
          <select id="ip-prestec">
            <option value="">Selecciona...</option>
            ${prestecs.map((p) => `<option value="${p.id}">${p.gaco_entitats_bancaries?.nom ?? '?'} · ${p.descripcio ?? ''} (${p.tipus_interes ?? '?'} %)</option>`).join('')}
          </select>
        </label>
        <label>Inici del període <input type="date" id="ip-inici" /></label>
        <label>Fi del període <input type="date" id="ip-fi" value="${m.data_valor}" /></label>
        <label>Retenció IRPF (%) <input type="number" step="0.01" id="ip-ret-pct" value="19" style="width:80px;" /></label>
        <p id="ip-calc" style="font-size:13px;"></p>
      </div>
      <div class="modal-section">
        <label>Interessos bruts (€) <input type="number" step="0.01" id="ip-interessos" /></label>
        <p id="ip-quadre" style="font-size:13px;"></p>
      </div>
      <div class="modal-section">
        <label>Persona o proveïdor (nom)
          <input type="text" id="ip-nom" list="dl-ip-proveidors" placeholder="p. ex. JVN" />
          <datalist id="dl-ip-proveidors">${(proveidors ?? []).map((p) => `<option value="${p.nom}"></option>`).join('')}</datalist>
        </label>
        <label>Concepte de la despesa
          <select id="ip-concepte"><option value="">Selecciona...</option>${opcionsConcepte}</select></label>
        <label>Núm. de document <input type="text" id="ip-num" /></label>
        <label>Activitat
          <select id="ip-activitat">
            <option value="comuna">Comuna</option>
            <option value="fruita_cereal">Fruita/cereal</option>
            <option value="serveis">Serveis</option>
          </select></label>
      </div>
      <p style="font-size:13px; color: var(--gaco-text-secondary);">
        Es crea una despesa a Factures rebudes (interessos bruts, IRPF = retenció, total = net pagat) i es concilia aquest moviment.
        No toca el capital ni les quotes del préstec. La retenció es paga a Hisenda (model 123) amb un moviment a part.
      </p>
      <button type="button" id="btn-ip-crear">Crear i conciliar</button>
    `,
    onMount: (body) => {
      const g = (id) => body.querySelector(id).value;
      const sel = body.querySelector('#ip-prestec');
      let autoNum = '';

      const prestecTriat = () => prestecs.find((x) => x.id === sel.value) ?? null;

      function pintarQuadre() {
        const el = body.querySelector('#ip-quadre');
        const brut = g('#ip-interessos') === '' ? null : parseFloat(g('#ip-interessos'));
        const pct = parseFloat(g('#ip-ret-pct')) || 0;
        if (brut === null) {
          el.innerHTML = '';
          return null;
        }
        const ret = calcularRetencio(brut, pct);
        const net = Math.round((brut - ret) * 100) / 100;
        const dif = Math.round((total - net) * 100) / 100;
        el.innerHTML = `Retenció ${formatImport(ret)} · net a pagar <strong>${formatImport(net)}</strong> · moviment ${formatImport(total)} ${
          Math.abs(dif) < 0.015 ? '✔' : `<strong style="color:#b00020;">⚠ diferència ${formatImport(dif)}</strong>`
        }`;
        return { ret, net, dif, pct };
      }

      async function recalcular() {
        const p = prestecTriat();
        const elCalc = body.querySelector('#ip-calc');
        if (!p || !g('#ip-inici') || !g('#ip-fi') || g('#ip-fi') < g('#ip-inici')) {
          elCalc.textContent = '';
          return;
        }
        const { data: movs } = await supabase.from('gaco_moviments_n43').select('data_valor, import').eq('prestec_id', p.id);
        const calc = calcularInteressos(movs ?? [], g('#ip-inici'), g('#ip-fi'), Number(p.tipus_interes), 365);
        elCalc.innerHTML = `${calc.dies} dies · números ${formatImport(calc.numeros)} · màxim disposat ${formatImport(calc.maxDispost)} → interessos calculats <strong>${formatImport(calc.interessos)}</strong> (orientatiu: canvia'ls si el banc o el document en diu un altre)`;
        body.querySelector('#ip-interessos').value = calc.interessos;
        if (!g('#ip-num') || g('#ip-num') === autoNum) {
          autoNum = `INT ${p.descripcio ?? 'PRESTEC'} ${g('#ip-fi').slice(0, 4)}`;
          body.querySelector('#ip-num').value = autoNum;
        }
        pintarQuadre();
      }

      sel.addEventListener('change', async () => {
        const p = prestecTriat();
        if (p) {
          if (p.activitat) body.querySelector('#ip-activitat').value = p.activitat;
          const { data: movs } = await supabase.from('gaco_moviments_n43').select('data_valor').eq('prestec_id', p.id);
          const primer = (movs ?? []).map((x) => x.data_valor).sort()[0] ?? p.data_inici ?? '';
          body.querySelector('#ip-inici').value = primer;
        }
        await recalcular();
      });
      ['#ip-inici', '#ip-fi'].forEach((id) => body.querySelector(id).addEventListener('change', recalcular));
      body.querySelector('#ip-interessos').addEventListener('input', pintarQuadre);
      body.querySelector('#ip-ret-pct').addEventListener('input', pintarQuadre);

      body.querySelector('#btn-ip-crear').addEventListener('click', async () => {
        const p = prestecTriat();
        const brut = g('#ip-interessos') === '' ? null : parseFloat(g('#ip-interessos'));
        const nom = g('#ip-nom').trim();
        if (!p) return alert('Cal triar un préstec.');
        if (!g('#ip-inici') || !g('#ip-fi') || g('#ip-fi') < g('#ip-inici')) return alert('Cal indicar un període vàlid.');
        if (brut === null || !(brut > 0)) return alert('Cal indicar els interessos bruts.');
        if (!nom) return alert('Cal indicar la persona o el proveïdor.');
        if (!g('#ip-concepte')) return alert('Cal triar el concepte de la despesa.');
        const q = pintarQuadre();
        if (Math.abs(q.dif) >= 0.015 && !confirm(`El net calculat (${formatImport(q.net)}) no coincideix amb el moviment (${formatImport(total)}). Continuar igualment?`)) return;
        body.querySelector('#btn-ip-crear').disabled = true;
        const prov = (proveidors ?? []).find((x) => x.nom.toLowerCase() === nom.toLowerCase());
        await confirmarInteressosPrestec(m, p, {
          inici: g('#ip-inici'),
          fi: g('#ip-fi'),
          brut,
          pct: q.pct,
          retencio: q.ret,
          net: q.net,
          proveidorId: prov?.id ?? null,
          proveidorNom: nom,
          concepteId: g('#ip-concepte'),
          num: g('#ip-num').trim() || null,
          activitat: g('#ip-activitat'),
        });
      });
    },
  });
}

async function confirmarInteressosPrestec(m, p, d) {
  const { data: factura, error } = await supabase
    .from('gaco_factures_rebudes')
    .insert({
      tipus_factura: 'despesa',
      proveidor_id: d.proveidorId,
      contrapart_nom: d.proveidorId ? null : d.proveidorNom,
      num_factura: d.num,
      data_factura: m.data_valor,
      data_recepcio: m.data_valor,
      activitat: d.activitat,
      exercici: Number(m.data_valor.slice(0, 4)),
      imprevist: false,
      confirming_id: null,
      base_imposable: d.brut,
      iva: 0,
      suplits: 0,
      irpf_pct: d.pct,
      irpf: d.retencio,
      total: d.net,
      import_pagat: 0,
      import_pendent: d.net,
      estat: 'pendent',
      forma_pagament: 'compte_bancari',
      compte_bancari_id: m.compte_id,
    })
    .select('id')
    .single();
  if (error) {
    alert('Error creant la despesa: ' + error.message);
    return;
  }

  const { error: errLinia } = await supabase.from('gaco_detall_factures_rebudes').insert({
    factura_id: factura.id,
    categoria_id: d.concepteId,
    descripcio: `Interessos préstec ${p.descripcio ?? ''} ${formatData(d.inici)} - ${formatData(d.fi)}`,
    quantitat: 1,
    preu_unitari: d.brut,
    descompte_pct: null,
    import_base: d.brut,
    import_descompte: null,
    total_linia: d.brut,
    iva_pct: 0,
    iva: 0,
    proveidor_suplit_id: null,
    immobilitzat_id: null,
  });
  if (errLinia) {
    await supabase.from('gaco_factures_rebudes').delete().eq('id', factura.id); // no deixar una despesa sense línia
    alert('Error creant la línia de la despesa: ' + errLinia.message);
    return;
  }

  // Flux normal: pagament amb moviment_n43_id, recàlcul d'estat i moviment conciliat.
  await vincular(m, factura.id);
}