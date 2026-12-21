/* GP Tender Finder - app logic (runs fully in the browser) */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const LS = {
    get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } },
  };
  const SOON_DAYS = 3;
  const BLOCK_LEVEL = ' (Block / Samiti level)';
  const apiUrl = () => (LS.get('apiUrl', '') || (window.APP_CONFIG && APP_CONFIG.API_URL) || '').trim();
  const isDemo = () => !apiUrl();

  if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';

  const state = { catalog: null, district: null, unit: null, rows: [], gp: 'ALL', blockBytes: null, fetchedAt: null, cache: {} };

  // ---------- helpers ----------
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const inr = v => v == null ? '' : v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const inrShort = v => !v ? '–' : v >= 1e7 ? '₹' + (v / 1e7).toFixed(2) + ' Cr' : v >= 1e5 ? '₹' + (v / 1e5).toFixed(2) + ' L' : '₹' + inr(v);
  const pad = n => String(n).padStart(2, '0');
  const fmtStamp = d => `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()} ${pad(d.getHours() % 12 || 12)}:${pad(d.getMinutes())} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
  const isoDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const safe = s => String(s).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_|_$/g, '');
  function status(msg, kind) { const s = $('status'); s.className = 'status' + (kind === 'err' ? ' err' : ''); s.innerHTML = kind === 'busy' ? `<span class="spin"></span>${esc(msg)}` : esc(msg); }

  function parseClosing(t) {
    const m = String(t || '').match(/(\d{2})-(\d{2})-(\d{4})(?:\s+(\d{1,2}):(\d{2})\s*(AM|PM)?)?/i);
    if (!m) return null;
    let h = +(m[4] || 0); const ap = (m[6] || '').toUpperCase();
    if (ap === 'PM' && h < 12) h += 12; if (ap === 'AM' && h === 12) h = 0;
    return new Date(+m[3], +m[2] - 1, +m[1], h, +(m[5] || 0)).getTime();
  }
  function daysLeft(ts) {
    if (ts == null) return null;
    const a = new Date(); a.setHours(0, 0, 0, 0);
    const b = new Date(ts); b.setHours(0, 0, 0, 0);
    return Math.round((b - a) / 864e5);
  }
  function enrich(r) {
    let org = (r.org || '').replace(/\s+/g, ' ').replace(/(\w)-\s+(\w)/g, '$1-$2');
    const parts = org.split('||').map(s => s.trim()).filter(Boolean);
    let gp, level;
    if (parts.length >= 5) { gp = parts.slice(4).join(' / ').toUpperCase(); level = 'GP'; }
    else if (parts.length) { gp = parts[parts.length - 1].toUpperCase() + BLOCK_LEVEL; level = 'Block'; }
    else { gp = 'UNKNOWN'; level = 'Unknown'; }
    const vt = (r.value || '').trim(), vnum = vt.replace(/[^\d.]/g, '');
    const closing = (r.close || '').replace(/\s+/g, ' ').trim();
    return { sl: r.sl, id: (r.id || '').replace(/\s/g, ''), ref: r.ref || '', gp, level, desc: r.desc || '',
             valueText: vt, value: vnum ? parseFloat(vnum) : null, closing, ts: parseClosing(closing) };
  }

  // ---------- read the eTenderMitra block PDF ----------
  const COLS = [['sl', 0], ['id', 45], ['ref', 155], ['org', 238], ['state', 350], ['dist', 420], ['desc', 498], ['value', 700], ['close', 780]];
  const FOOTER = /e-Tender\s*Mitra|etendermitra\.in|Email Us|Facebook|YouTube/i;
  async function parsePdf(bytes) {
    const doc = await pdfjsLib.getDocument({ data: bytes }).promise;
    const rows = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const vp = page.getViewport({ scale: 1 }), sc = vp.width / 841.89, H = vp.height;
      const colOf = x => { let c = 'sl'; for (const [n, e] of COLS) if (x >= e * sc - 1) c = n; return c; };
      let items = (await page.getTextContent()).items.filter(i => i.str && i.str.trim())
        .map(i => ({ x: i.transform[4], y: H - i.transform[5], s: i.str.trim() }));
      const hdr = items.filter(i => i.s === 'Date' && i.x > 760 * sc);
      const hb = hdr.length ? Math.min(...hdr.map(i => i.y)) + 3 : 0;
      items = items.filter(i => i.y > hb);
      const lines = {};
      items.forEach(i => { (lines[Math.round(i.y)] = lines[Math.round(i.y)] || []).push(i.s); });
      const fy = Object.keys(lines).map(Number).filter(y => FOOTER.test(lines[y].join(' ')));
      if (fy.length) { const f = Math.min(...fy); items = items.filter(i => i.y < f - 1); }
      items.sort((a, b) => a.y - b.y || a.x - b.x);
      const starts = [...new Set(items.filter(i => i.x < 45 * sc && /^\d+$/.test(i.s)).map(i => i.y))].sort((a, b) => a - b);
      const add = (r, its) => its.forEach(i => { const c = colOf(i.x); r[c] = (r[c] ? r[c] + ' ' : '') + i.s; });
      if (rows.length && starts.length) add(rows[rows.length - 1], items.filter(i => i.y < starts[0] - 2));
      starts.forEach((y, k) => {
        const y2 = k + 1 < starts.length ? starts[k + 1] : 1e9, r = {};
        add(r, items.filter(i => i.y >= y - 2 && i.y < y2 - 2)); rows.push(r);
      });
    }
    return rows.filter(r => r.id).map(enrich);
  }

  // ---------- data access ----------
  async function api(params) {
    const url = apiUrl() + '?' + new URLSearchParams(params);
    const r = await fetch(url, { redirect: 'follow' });
    if (!r.ok) throw new Error('Data link answered ' + r.status);
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || 'Data link error');
    return j;
  }
  function b64ToBytes(b64) { const bin = atob(b64), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }

  async function loadCatalog() {
    $('demoNote').classList.toggle('hidden', !isDemo());
    if (isDemo()) return SAMPLE.catalog;
    status('Loading districts…', 'busy');
    try {
      const c = await api({ action: 'catalog' });
      LS.set('catalog', c);
      return c;
    } catch (e) {
      const old = LS.get('catalog', null);
      if (old) { status('Offline: using the saved district list.'); return old; }
      throw e;
    }
  }

  async function loadBlock(unit, force) {
    const key = unit.link || unit.name;
    if (!force && state.cache[key]) return state.cache[key];
    if (isDemo()) {
      const rows = SAMPLE.blocks[unit.name];
      if (!rows) throw new Error(`Demo has only the PINGLA list. Add the data link in ⚙ Settings for ${unit.name}.`);
      return (state.cache[key] = { rows: rows.map(enrich), bytes: null, fetchedAt: SAMPLE.fetchedAt });
    }
    const j = await api(force ? { action: 'pdf', link: unit.link, t: Date.now() } : { action: 'pdf', link: unit.link });
    const bytes = b64ToBytes(j.b64);
    const rows = await parsePdf(bytes.slice());
    const res = { rows, bytes, fetchedAt: j.fetchedAt };
    state.cache[key] = res;
    LS.set('last_' + key, { rows, fetchedAt: j.fetchedAt });
    return res;
  }

  // ---------- UI: selectors ----------
  function fillDistricts() {
    const sel = $('district');
    sel.innerHTML = '<option value="">Select district</option>' +
      state.catalog.districts.map((d, i) => `<option value="${i}">${esc(d.name)}</option>`).join('');
    sel.disabled = false;
    const last = LS.get('sel', {});
    const i = state.catalog.districts.findIndex(d => d.name === last.district);
    if (i >= 0) { sel.value = String(i); onDistrict(true); }
  }
  function onDistrict(restore) {
    const d = state.catalog.districts[+$('district').value];
    state.district = d || null;
    const u = $('unit'), g = $('gp');
    g.innerHTML = '<option>Choose a block first</option>'; g.disabled = true; $('search').disabled = true;
    hideResults();
    if (!d) { u.innerHTML = '<option>Choose a district first</option>'; u.disabled = true; return; }
    u.innerHTML = '<option value="">Select block / office</option>' + d.groups.map((grp, gi) =>
      `<optgroup label="${esc(grp.label)}">` + grp.units.map((x, ui) => `<option value="${gi}:${ui}">${esc(x.name)}</option>`).join('') + '</optgroup>').join('');
    u.disabled = false;
    if (restore === true) {
      const last = LS.get('sel', {});
      for (const [gi, grp] of d.groups.entries()) {
        const ui = grp.units.findIndex(x => x.name === last.unit);
        if (ui >= 0) { u.value = `${gi}:${ui}`; onUnit(false, true); break; }
      }
    }
  }
  async function onUnit(force, restore) {
    const v = $('unit').value;
    hideResults();
    const g = $('gp');
    g.disabled = true; $('search').disabled = true;
    if (!v) { g.innerHTML = '<option>Choose a block first</option>'; return; }
    const [gi, ui] = v.split(':').map(Number);
    const unit = state.unit = state.district.groups[gi].units[ui];
    g.innerHTML = '<option>Loading…</option>';
    status(`Fetching today's tender list for ${unit.name}…`, 'busy');
    try {
      const res = await loadBlock(unit, force === true);
      state.rows = res.rows; state.blockBytes = res.bytes; state.fetchedAt = res.fetchedAt;
    } catch (e) {
      const old = !isDemo() && LS.get('last_' + unit.link, null);
      if (old) {
        state.rows = old.rows; state.blockBytes = null; state.fetchedAt = old.fetchedAt;
        status(`Could not fetch now (${e.message}). Showing the list saved ${fmtStamp(new Date(old.fetchedAt))}.`, 'err');
      } else {
        g.innerHTML = '<option>No data</option>';
        status(e.message, 'err');
        return;
      }
    }
    const counts = {};
    state.rows.forEach(r => counts[r.gp] = (counts[r.gp] || 0) + 1);
    const gps = Object.keys(counts).sort((a, b) => (a.endsWith(BLOCK_LEVEL) - b.endsWith(BLOCK_LEVEL)) || a.localeCompare(b));
    state.gps = gps; state.counts = counts;
    g.innerHTML = `<option value="ALL">All Gram Panchayats (${state.rows.length})</option>` +
      gps.map(x => `<option value="${esc(x)}">${esc(x)} (${counts[x]})</option>`).join('');
    g.disabled = false; $('search').disabled = false;
    if (!state.rows.length) { status(`No active tenders in today's ${unit.name} list.`); return; }
    const when = state.fetchedAt ? fmtStamp(new Date(state.fetchedAt)) : '';
    if (!$('status').classList.contains('err')) status(`${state.rows.length} tenders in ${unit.name} · ${gps.length} groups · list of ${when}`);
    const last = LS.get('sel', {});
    if (restore && last.gp && (last.gp === 'ALL' || counts[last.gp])) g.value = last.gp;
    LS.set('sel', { district: state.district.name, unit: unit.name, gp: g.value });
    showResults();
  }

  // ---------- UI: results ----------
  function hideResults() { ['result', 'gpCard', 'listCard'].forEach(id => $(id).classList.add('hidden')); }
  const selectedRows = () => state.rows.filter(r => state.gp === 'ALL' || r.gp === state.gp)
    .sort((a, b) => (a.ts ?? 9e15) - (b.ts ?? 9e15) || a.id.localeCompare(b.id));

  function showResults() {
    state.gp = $('gp').value || 'ALL';
    LS.set('sel', { district: state.district.name, unit: state.unit.name, gp: state.gp });
    const rows = selectedRows();
    const total = rows.reduce((s, r) => s + (r.value || 0), 0);
    const soon = rows.filter(r => { const d = daysLeft(r.ts); return d != null && d >= 0 && d <= SOON_DAYS; }).length;
    const next = rows.map(r => r.ts).filter(t => t != null && daysLeft(t) >= 0).sort((a, b) => a - b)[0];
    $('rCount').textContent = rows.length;
    const isAll = state.gp === 'ALL', isBlk = state.gp.endsWith(BLOCK_LEVEL);
    $('rLabel').textContent = rows.length === 1 ? 'tender published' : 'tenders published';
    $('rLabel').textContent += isAll ? ` in ${state.unit.name} (all GPs)` : isBlk ? ` by ${state.unit.name} Block / Panchayat Samiti` : ` from ${state.gp} GP`;
    $('rWhere').textContent = `${state.unit.name} · ${state.district.name} district · list of ${state.fetchedAt ? fmtStamp(new Date(state.fetchedAt)) : ''}`;
    $('kValue').textContent = inrShort(total);
    $('kSoon').textContent = soon;
    $('kNext').textContent = next ? fmtStamp(new Date(next)).slice(0, 5) : '–';
    $('dlBlock').textContent = state.blockBytes ? 'Full block PDF' : 'All-GP PDF';
    $('result').classList.remove('hidden');

    const max = Math.max(...state.gps.map(g => state.counts[g]));
    $('gpCardTitle').textContent = `Tenders per Gram Panchayat · ${state.unit.name}`;
    $('gpBars').innerHTML = state.gps.map(g => `<div class="gpbar${g === state.gp ? ' on' : ''}" data-gp="${esc(g)}">
      <div class="nm">${esc(g.replace(BLOCK_LEVEL, ' (Block)'))}</div><div class="tr"><div class="fl" style="width:${(state.counts[g] / max * 100).toFixed(1)}%"></div></div>
      <div class="ct">${state.counts[g]}</div></div>`).join('');
    document.querySelectorAll('.gpbar').forEach(el => el.onclick = () => { $('gp').value = el.dataset.gp; showResults(); window.scrollTo({ top: $('result').offsetTop - 70, behavior: 'smooth' }); });
    $('gpCard').classList.remove('hidden');
    $('listTitle').textContent = `Tender list · ${isAll ? 'all GPs' : state.gp.replace(BLOCK_LEVEL, ' (Block)')}`;
    renderList();
    $('listCard').classList.remove('hidden');
  }

  function renderList() {
    const q = $('q').value.trim().toLowerCase();
    const rows = selectedRows().filter(r => !q || (r.desc + ' ' + r.id + ' ' + r.ref + ' ' + r.gp).toLowerCase().includes(q));
    $('list').innerHTML = rows.length ? rows.map(r => {
      const d = daysLeft(r.ts);
      const tag = d == null ? '' : d < 0 ? '<span class="tag gone">Closed</span>' : d <= SOON_DAYS ? `<span class="tag soon">${d === 0 ? 'Closes today' : d + ' day' + (d > 1 ? 's' : '') + ' left'}</span>` : '';
      return `<div class="t">${state.gp === 'ALL' ? `<span class="tag gpt">${esc(r.gp.replace(BLOCK_LEVEL, ' (Block)'))}</span>` : ''}${tag}
        <div class="d">${esc(r.desc)}</div>
        <div class="m"><span>Value <b>${r.value != null ? '₹' + inr(r.value) : esc(r.valueText || 'NA')}</b></span><span>Closing <b>${esc(r.closing)}</b></span>
        <span>ID <b>${esc(r.id)}</b></span><span>Ref ${esc(r.ref)}</span></div></div>`;
    }).join('') : '<p style="color:var(--muted)">No tenders match.</p>';
  }

  // ---------- PDF output ----------
  const latin = s => String(s ?? '').replace(/₹/g, 'Rs.').replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '');
  function buildPdf(gp) {
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
    const rows = state.rows.filter(r => gp === 'ALL' || r.gp === gp)
      .sort((a, b) => (gp === 'ALL' ? a.gp.localeCompare(b.gp) : 0) || (a.ts ?? 9e15) - (b.ts ?? 9e15));
    const total = rows.reduce((s, r) => s + (r.value || 0), 0);
    const now = new Date();
    const title = gp === 'ALL' ? `Tender List - ${state.unit.name} (all Gram Panchayats)`
      : gp.endsWith(BLOCK_LEVEL) ? `Tender List - ${state.unit.name} Block / Panchayat Samiti` : `Tender List - ${gp} Gram Panchayat`;
    const W = doc.internal.pageSize.getWidth();
    doc.setFillColor(18, 60, 99); doc.rect(0, 0, W, 64, 'F');
    doc.setTextColor(255); doc.setFont('helvetica', 'bold'); doc.setFontSize(16); doc.text(latin(title), 30, 30);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
    doc.text(latin(`${state.unit.name} | ${state.district.name} district | ${rows.length} tender${rows.length === 1 ? '' : 's'} | Total value Rs. ${inr(total)} | list of ${state.fetchedAt ? fmtStamp(new Date(state.fetchedAt)) : ''}`), 30, 49);
    doc.setTextColor(0);
    let y = 80;
    if (gp === 'ALL') {
      const sum = state.gps.map(g => { const rs = state.rows.filter(r => r.gp === g); return [latin(g), rs.length, inr(rs.reduce((s, r) => s + (r.value || 0), 0))]; });
      doc.autoTable({ startY: y, head: [['Gram Panchayat', 'Tenders', 'Total value (Rs.)']], body: sum, theme: 'grid', margin: { left: 30 }, tableWidth: 380,
        styles: { fontSize: 9, cellPadding: 4 }, headStyles: { fillColor: [31, 111, 178] }, columnStyles: { 1: { halign: 'center' }, 2: { halign: 'right' } } });
      y = doc.lastAutoTable.finalY + 16;
    }
    const head = ['Sl', ...(gp === 'ALL' ? ['Gram Panchayat'] : []), 'Tender ID', 'Reference No.', 'Description of Work', 'Value (Rs.)', 'Closing Date', 'Days left'];
    const body = rows.map((r, i) => { const d = daysLeft(r.ts); return [i + 1, ...(gp === 'ALL' ? [latin(r.gp.replace(BLOCK_LEVEL, ' (Block)'))] : []), r.id, latin(r.ref), latin(r.desc),
      r.value != null ? inr(r.value) : latin(r.valueText || 'NA'), r.closing, d == null ? '' : d < 0 ? 'Closed' : String(d)]; });
    const off = gp === 'ALL' ? 1 : 0;
    const cs = { 0: { cellWidth: 24, halign: 'center' }, [1 + off]: { cellWidth: 118 }, [2 + off]: { cellWidth: 100 }, [4 + off]: { cellWidth: 72, halign: 'right' }, [5 + off]: { cellWidth: 84 }, [6 + off]: { cellWidth: 40, halign: 'center' } };
    if (off) cs[1] = { cellWidth: 78 };
    doc.autoTable({ startY: y, head: [head], body, theme: 'grid', margin: { left: 30, right: 30, bottom: 34 },
      styles: { fontSize: 8, cellPadding: 4, overflow: 'linebreak', valign: 'top' }, headStyles: { fillColor: [18, 60, 99], fontSize: 8.5 },
      alternateRowStyles: { fillColor: [245, 248, 252] }, columnStyles: cs,
      didParseCell: data => { if (data.section === 'body') { const d = daysLeft(rows[data.row.index].ts); if (d != null && d >= 0 && d <= SOON_DAYS) data.cell.styles.textColor = [194, 65, 12]; } } });
    const pages = doc.getNumberOfPages();
    for (let i = 1; i <= pages; i++) {
      doc.setPage(i); doc.setFontSize(8); doc.setTextColor(110);
      doc.text(`Generated ${fmtStamp(now)} by GP Tender Finder. Source: eTenderMitra free block list. Verify every tender on wbtenders.gov.in before bidding.`, 30, doc.internal.pageSize.getHeight() - 16);
      doc.text(`Page ${i} of ${pages}`, W - 30, doc.internal.pageSize.getHeight() - 16, { align: 'right' });
    }
    const name = `Tenders_${safe(gp === 'ALL' ? state.unit.name + '_all_GPs' : gp.replace(BLOCK_LEVEL, '_Block'))}_${isoDay(now)}.pdf`;
    return { blob: doc.output('blob'), name };
  }
  function download(blob, name) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  }

  // ---------- events ----------
  $('district').onchange = onDistrict;
  $('unit').onchange = () => onUnit(false);
  $('gp').onchange = showResults;
  $('search').onclick = showResults;
  $('refresh').onclick = () => { if (state.unit) onUnit(true); };
  $('q').oninput = renderList;
  $('dlPdf').onclick = () => { const p = buildPdf(state.gp); download(p.blob, p.name); };
  $('dlBlock').onclick = () => {
    if (state.blockBytes) download(new Blob([state.blockBytes], { type: 'application/pdf' }), `Tenders_${safe(state.unit.name)}_block_${isoDay(new Date())}.pdf`);
    else { const p = buildPdf('ALL'); download(p.blob, p.name); }
  };
  $('share').onclick = async () => {
    const p = buildPdf(state.gp);
    const file = new File([p.blob], p.name, { type: 'application/pdf' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: p.name, text: `${$('rCount').textContent} ${$('rLabel').textContent}` }); } catch { /* user closed share sheet */ }
    } else download(p.blob, p.name);
  };
  $('openSettings').onclick = () => { $('apiUrl').value = LS.get('apiUrl', '') || (window.APP_CONFIG && APP_CONFIG.API_URL) || ''; $('settings').showModal(); };
  $('cancelSettings').onclick = () => $('settings').close();
  $('saveSettings').onclick = () => { LS.set('apiUrl', $('apiUrl').value.trim()); $('settings').close(); state.cache = {}; start(); };

  let deferred = null;
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; $('install').style.display = 'inline-block'; });
  $('install').onclick = async () => { if (!deferred) return; deferred.prompt(); await deferred.userChoice; deferred = null; $('install').style.display = 'none'; };
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});

  async function start() {
    hideResults();
    try {
      state.catalog = await loadCatalog();
      status(isDemo() ? 'Demo data loaded.' : `${state.catalog.districts.length} districts loaded.`);
      fillDistricts();
    } catch (e) { status('Could not load districts: ' + e.message, 'err'); }
  }
  window.GPTF = { parsePdf, state };   // for testing
  start();
})();
