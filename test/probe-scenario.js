// probe-scenario.js — 只读探针：扫描各会话表格的真实几何，定位文字重叠根因
(async () => {
  const out = [];
  const scan = (tag) => {
    document.querySelectorAll('.md table').forEach((t, i) => {
      const cs = getComputedStyle(t);
      const rows = [...t.rows].map((r) => {
        const b = r.getBoundingClientRect();
        return { top: Math.round(b.top), bottom: Math.round(b.bottom), h: Math.round(b.height) };
      });
      let overlap = false;
      for (let k = 1; k < rows.length; k++) if (rows[k].top < rows[k - 1].bottom - 1) overlap = true;
      let cellOverflow = null;
      t.querySelectorAll('td, th').forEach((td) => {
        if (td.scrollHeight > td.clientHeight + 2) {
          cellOverflow = cellOverflow || { sh: td.scrollHeight, ch: td.clientHeight, text: td.textContent.slice(0, 20) };
        }
      });
      const wrapCs = t.parentElement ? getComputedStyle(t.parentElement) : null;
      out.push({
        tag, i,
        tableDisplay: cs.display,
        tableWidth: Math.round(t.getBoundingClientRect().width),
        parentClass: t.parentElement ? t.parentElement.className : null,
        parentOverflowX: wrapCs ? wrapCs.overflowX : null,
        rowCount: rows.length,
        rows: rows.slice(0, 8),
        overlap,
        cellOverflow,
      });
    });
  };
  scan('boot');
  const items = [...document.querySelectorAll('.session-item')];
  for (const it of items.slice(0, 8)) {
    it.click();
    await new Promise((r) => setTimeout(r, 200));
    scan(it.textContent.slice(0, 12));
  }
  return out;
})()
