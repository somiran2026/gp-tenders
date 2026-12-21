/* GP Tender Finder - reads tender data collected from tenders.wb.gov.in (data/ folder) */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const LS = {
    get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
  };
  const SOON_DAYS = 3;
  const DISTRICT_LEVEL = 'DISTRICT LEVEL';
  const state = { index: null, district: null, block: null, gp: 'ALL', rows: [], files: {} };

  // ---------- helpers ----------
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const pad = n => String(n).padStart(2, '0');
  const fmtStamp = d => `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()} ${pad(d.getHours() % 12 || 12)}:${pad(d.getMinutes())} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
  const isoDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const safe = s => String(s).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_|_$/g, '');
  const blockLabel = b => b === DISTRICT_LEVEL ? 'Zilla Parishad (district level)' : b;
  const gpLabel = g => g.replace(' (Block / Samiti)', ' (Block)');
  function status(msg, kind) { const s = $('status'); s.className = 'status' + (kind === 'err' ? ' err' : ''); s.innerHTML = kind === 'busy' ? `<span class="spin"></span>${esc(msg)}` : esc(msg); }

  const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  function parseDate(t) {   // "26-Dec-2026 10:00 AM"
    const m = String(t || '').match(/(\d{1,2})-([A-Za-z]{3})-(\d{4})(?:\s+(\d{1,2}):(\d{2})\s*(AM|PM)?)?/i);
    if (!m) return null;
    let h = +(m[4] || 0); const ap = (m[6] || '').toUpperCase();
    if (ap === 'PM' && h < 12) h += 12; if (ap === 'AM' && h === 12) h = 0;
    return new Date(+m[3], MON[m[2].toLowerCase()], +m[1], h, +(m[5] || 0)).getTime();
  }
  function daysLeft(ts) {
    if (ts == null) return null;
    const a = new Date(); a.setHours(0, 0, 0, 0); const b = new Date(ts); b.setHours(0, 0, 0, 0);
    return Math.round((b - a) / 864e5);
  }
  const isNew = r => r.pts != null && Date.now() - r.pts < 24 * 3600e3;
  const isSoon = r => { const d = daysLeft(r.cts); return d != null && d >= 0 && d <= SOON_DAYS; };

  async function getJson(url) {
    const r = await fetch(url, { cache: 'no-cache' });
    if (!r.ok) throw new Error(r.status === 404 ? 'NOT_COLLECTED' : 'Server answered ' + r.status);
    return r.json();
  }

  // ---------- selectors ----------
  async function start() {
    status('Loading tender data…', 'busy');
    try {
      state.index = await getJson('data/index.json');
    } catch (e) {
      if (e.message === 'NOT_COLLECTED') {
        status('Tender data has not been collected yet. In GitHub open Actions → "Update tender data" → Run workflow.', 'err');
      } else status('Could not load tender data (' + e.message + '). Check the internet and try again.', 'err');
      return;
    }
    const up = new Date(state.index.updated);
    $('note').innerHTML = `Data: tenders.wb.gov.in · public organisation-wise list (Zilla Parishad) · ${state.index.count.toLocaleString('en-IN')} active tenders.<br>Updated ${esc(fmtStamp(up))} (twice a day). Always verify on the portal before bidding.`;
    const ageH = (Date.now() - up) / 3600e3;
    $('demoNote').textContent = `The tender data is ${Math.floor(ageH)} hours old - the automatic update may have stopped.`;
    $('demoNote').classList.toggle('hidden', ageH < 12);
    const sel = $('district');
    sel.innerHTML = '<option value="">Select district</option>' +
      state.index.districts.map((d, i) => `<option value="${i}">${esc(d.name)} (${d.count})</option>`).join('');
    sel.disabled = false;
    status(`${state.index.count.toLocaleString('en-IN')} active Zilla Parishad tenders · updated ${fmtStamp(up)}`);
    const last = LS.get('sel', {});
    const i = state.index.districts.findIndex(d => d.name === last.district);
    if (i >= 0) { sel.value = String(i); await onDistrict(true); }
  }

  async function onDistrict(restore) {
    hideResults();
    const d = state.district = state.index.districts[+$('district').value] || null;
    const u = $('unit'), g = $('gp');
    g.innerHTML = '<option>Choose a block first</option>'; g.disabled = true; $('search').disabled = true;
    if (!d) { u.innerHTML = '<option>Choose a district first</option>'; u.disabled = true; return; }
    u.innerHTML = '<option value="">Select block</option>' +
      d.blocks.map((b, i) => `<option value="${i}">${esc(blockLabel(b.name))} (${b.count})</option>`).join('');
    u.disabled = false;
    if (!state.files[d.slug]) {
      status(`Loading ${d.name} tenders…`, 'busy');
      try {
        const f = await getJson(`data/d/${d.slug}.json?v=${encodeURIComponent(state.index.updated)}`);
        state.files[d.slug] = f.tenders.map(t => ({ id: t[0], title: t[1], ref: t[2], published: t[3], closing: t[4], opening: t[5],
          block: t[6], gp: t[7], pts: parseDate(t[3]), cts: parseDate(t[4]) }));
      } catch (e) { status('Could not load ' + d.name + ': ' + e.message, 'err'); return; }
    }
    status(`${d.name}: ${d.count} active tenders in ${d.blocks.length} blocks`);
    if (restore === true) {
      const last = LS.get('sel', {});
      const bi = d.blocks.findIndex(b => b.name === last.block);
      if (bi >= 0) { u.value = String(bi); onBlock(true); }
    }
  }

  function onBlock(restore) {
    hideResults();
    const b = state.block = state.district.blocks[+$('unit').value] || null;
    const g = $('gp');
    if (!b) { g.innerHTML = '<option>Choose a block first</option>'; g.disabled = true; $('search').disabled = true; return; }
    state.rows = state.files[state.district.slug].filter(r => r.block === b.name);
    const gps = Object.keys(b.gps).sort((x, y) => (x.includes('(') - y.includes('(')) || x.localeCompare(y));
    state.gps = gps;
    g.innerHTML = `<option value="ALL">All Gram Panchayats (${b.count})</option>` +
      gps.map(x => `<option value="${esc(x)}">${esc(gpLabel(x))} (${b.gps[x]})</option>`).join('');
    g.disabled = false; $('search').disabled = false;
    const last = LS.get('sel', {});
    if (restore === true && last.gp && (last.gp === 'ALL' || b.gps[last.gp])) g.value = last.gp;
    status(`${blockLabel(b.name)}: ${b.count} active tenders in ${gps.length} groups`);
    showResults();
  }

  // ---------- results ----------
  function hideResults() { ['result', 'gpCard', 'listCard'].forEach(id => $(id).classList.add('hidden')); }
  const selectedRows = gp => state.rows.filter(r => gp === 'ALL' || r.gp === gp)
    .sort((a, b) => (gp === 'ALL' ? a.gp.localeCompare(b.gp) : 0) || (a.cts ?? 9e15) - (b.cts ?? 9e15) || a.id.localeCompare(b.id));

  function showResults() {
    state.gp = $('gp').value || 'ALL';
    LS.set('sel', { district: state.district.name, block: state.block.name, gp: state.gp });
    const rows = selectedRows(state.gp);
    const isAll = state.gp === 'ALL';
    const next = rows.map(r => r.cts).filter(t => t != null && daysLeft(t) >= 0).sort((a, b) => a - b)[0];
    $('rCount').textContent = rows.length;
    let lbl = rows.length === 1 ? 'active tender' : 'active tenders';
    lbl += isAll ? ` in ${blockLabel(state.block.name)} (all GPs)` : state.gp.includes('(Block') ? ` of ${state.block.name} Block / Panchayat Samiti`
      : state.gp.includes('(District') ? ' of the Zilla Parishad itself' : ` of ${state.gp} GP`;
    $('rLabel').textContent = lbl;
    $('rWhere').textContent = `${blockLabel(state.block.name)} · ${state.district.name} · updated ${fmtStamp(new Date(state.index.updated))}`;
    $('kValue').textContent = rows.filter(isNew).length;
    $('kSoon').textContent = rows.filter(isSoon).length;
    $('kNext').textContent = next ? fmtStamp(new Date(next)).slice(0, 5) : '–';
    $('result').classList.remove('hidden');

    const counts = state.block.gps, max = Math.max(...Object.values(counts));
    $('gpCardTitle').textContent = `Tenders per Gram Panchayat · ${blockLabel(state.block.name)}`;
    $('gpBars').innerHTML = state.gps.map(g => `<div class="gpbar${g === state.gp ? ' on' : ''}" data-gp="${esc(g)}">
      <div class="nm">${esc(gpLabel(g))}</div><div class="tr"><div class="fl" style="width:${(counts[g] / max * 100).toFixed(1)}%"></div></div>
      <div class="ct">${counts[g]}</div></div>`).join('');
    document.querySelectorAll('.gpbar').forEach(el => el.onclick = () => { $('gp').value = el.dataset.gp; showResults(); window.scrollTo({ top: $('result').offsetTop - 70, behavior: 'smooth' }); });
    $('gpCard').classList.remove('hidden');
    $('listTitle').textContent = `Tender list · ${isAll ? 'all GPs' : gpLabel(state.gp)}`;
    renderList();
    $('listCard').classList.remove('hidden');
  }

  function renderList() {
    const q = $('q').value.trim().toLowerCase();
    const rows = selectedRows(state.gp).filter(r => !q || (r.title + ' ' + r.id + ' ' + r.ref + ' ' + r.gp).toLowerCase().includes(q));
    $('list').innerHTML = rows.length ? rows.map(r => {
      const d = daysLeft(r.cts);
      const tag = (isNew(r) ? '<span class="tag newt">NEW</span>' : '') + (d == null ? '' : d < 0 ? '<span class="tag gone">Closed</span>'
        : d <= SOON_DAYS ? `<span class="tag soon">${d === 0 ? 'Closes today' : d + ' day' + (d > 1 ? 's' : '') + ' left'}</span>` : '');
      return `<div class="t">${state.gp === 'ALL' ? `<span class="tag gpt">${esc(gpLabel(r.gp))}</span>` : ''}${tag}
        <div class="d">${esc(r.title)}</div>
        <div class="m"><span>Ref <b>${esc(r.ref)}</b></span></div>
        <div class="m"><span>Tender ID <b>${esc(r.id)}</b><button class="copy" data-id="${esc(r.id)}">Copy</button></span></div>
        <div class="m"><span>Published <b>${esc(r.published)}</b></span><span>Closing <b>${esc(r.closing)}</b></span><span>Opening <b>${esc(r.opening)}</b></span></div></div>`;
    }).join('') : '<p style="color:var(--muted)">No tenders match.</p>';
    document.querySelectorAll('.copy').forEach(b => b.onclick = async () => {
      try { await navigator.clipboard.writeText(b.dataset.id); b.textContent = 'Copied'; setTimeout(() => b.textContent = 'Copy', 1500); } catch { /* clipboard blocked */ }
    });
  }

  // ---------- PDF ----------
  const latin = s => String(s ?? '').replace(/₹/g, 'Rs.').replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '');
  function buildPdf(gp) {
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
    const rows = selectedRows(gp), now = new Date(), all = gp === 'ALL';
    const bname = blockLabel(state.block.name);
    const title = all ? `Active Tenders - ${bname} (all Gram Panchayats)` : gp.includes('(Block') ? `Active Tenders - ${state.block.name} Block / Panchayat Samiti`
      : gp.includes('(District') ? `Active Tenders - ${state.district.name} Zilla Parishad` : `Active Tenders - ${gp} Gram Panchayat`;
    const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight();
    doc.setFillColor(18, 60, 99); doc.rect(0, 0, W, 64, 'F');
    doc.setTextColor(255); doc.setFont('helvetica', 'bold'); doc.setFontSize(16); doc.text(latin(title), 30, 30);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
    doc.text(latin(`${bname} | ${state.district.name} district | ${rows.length} active tender${rows.length === 1 ? '' : 's'} | data of ${fmtStamp(new Date(state.index.updated))} from tenders.wb.gov.in`), 30, 49);
    doc.setTextColor(0);
    let y = 80;
    if (all) {
      doc.autoTable({ startY: y, head: [['Gram Panchayat', 'Active tenders']], body: state.gps.map(g => [latin(gpLabel(g)), state.block.gps[g]]),
        theme: 'grid', margin: { left: 30 }, tableWidth: 300, styles: { fontSize: 9, cellPadding: 4 },
        headStyles: { fillColor: [31, 111, 178] }, columnStyles: { 1: { halign: 'center' } } });
      y = doc.lastAutoTable.finalY + 16;
    }
    const head = ['Sl', ...(all ? ['Gram Panchayat'] : []), 'Tender ID', 'Title of Work', 'Reference No.', 'Published', 'Bid Closing', 'Bid Opening', 'Days left'];
    const body = rows.map((r, i) => { const d = daysLeft(r.cts); return [i + 1, ...(all ? [latin(gpLabel(r.gp))] : []), r.id, latin(r.title), latin(r.ref),
      r.published, r.closing, r.opening, d == null ? '' : d < 0 ? 'Closed' : String(d)]; });
    const o = all ? 1 : 0;
    const cs = { 0: { cellWidth: 24, halign: 'center' }, [1 + o]: { cellWidth: 104 }, [3 + o]: { cellWidth: 110 }, [4 + o]: { cellWidth: 66 },
      [5 + o]: { cellWidth: 66 }, [6 + o]: { cellWidth: 66 }, [7 + o]: { cellWidth: 36, halign: 'center' } };
    if (all) cs[1] = { cellWidth: 74 };
    doc.autoTable({ startY: y, head: [head], body, theme: 'grid', margin: { left: 30, right: 30, bottom: 34 },
      styles: { fontSize: 8, cellPadding: 4, overflow: 'linebreak', valign: 'top' }, headStyles: { fillColor: [18, 60, 99], fontSize: 8.5 },
      alternateRowStyles: { fillColor: [245, 248, 252] }, columnStyles: cs,
      didParseCell: c => { if (c.section === 'body' && isSoon(rows[c.row.index])) c.cell.styles.textColor = [194, 65, 12]; } });
    const pages = doc.getNumberOfPages();
    for (let i = 1; i <= pages; i++) {
      doc.setPage(i); doc.setFontSize(8); doc.setTextColor(110);
      doc.text(`Generated ${fmtStamp(now)} by GP Tender Finder from the public list on tenders.wb.gov.in. Verify every tender on the portal before bidding.`, 30, H - 16);
      doc.text(`Page ${i} of ${pages}`, W - 30, H - 16, { align: 'right' });
    }
    const name = `Tenders_${safe(all ? state.block.name + '_all_GPs' : gpLabel(gp))}_${isoDay(now)}.pdf`;
    return { blob: doc.output('blob'), name };
  }
  function download(blob, name) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  }

  // ---------- events ----------
  $('district').onchange = () => onDistrict(false);
  $('unit').onchange = () => onBlock(false);
  $('gp').onchange = showResults;
  $('search').onclick = showResults;
  $('refresh').onclick = () => { state.files = {}; start(); };
  $('q').oninput = renderList;
  $('dlPdf').onclick = () => { const p = buildPdf(state.gp); download(p.blob, p.name); };
  $('dlBlock').onclick = () => { const p = buildPdf('ALL'); download(p.blob, p.name); };
  $('share').onclick = async () => {
    const p = buildPdf(state.gp);
    const file = new File([p.blob], p.name, { type: 'application/pdf' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: p.name, text: `${$('rCount').textContent} ${$('rLabel').textContent}` }); } catch { /* closed */ }
    } else download(p.blob, p.name);
  };
  let deferred = null;
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; $('install').style.display = 'inline-block'; });
  $('install').onclick = async () => { if (!deferred) return; deferred.prompt(); await deferred.userChoice; deferred = null; $('install').style.display = 'none'; };
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
  start();
})();
