const sheetJsUrl = "https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs";
const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const normalize = value => String(value ?? "").trim().toLowerCase().replace(/&/g, " and ")
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const aliases = {
  AP: ["Apple", "Apples"], BA: ["Banana", "Bananas"], PE: ["Pear", "Pears"],
  CA: ["Carrot", "Carrots"], CU: ["Cucumber", "Cucumbers"], MI: ["Milk", "Milk UHT", "UHT Milk"],
  PN: ["Peanut", "Peanuts"], AC: ["Apple Chips"],
  MN: ["Mixed Nuts", "Mixed Nuts and Dried Fruits", "Mixed Nuts and Dried Fruit"],
  GP: ["Green Sour Plums", "Janerik"], NE: ["Nectarine", "Nectarines"], PL: ["Plum", "Plums"],
  AR: ["Apricot", "Apricots"], KK: ["Kaak bi Halib", "Kaak"],
  BC: ["Brioche Coco Raisin", "Brioche Coco Raisins"], BD: ["Brioche Date", "Brioche Dates", "Date Brioche"]
};
const codes = new Map(Object.entries(aliases).flatMap(([code, names]) =>
  [code, ...names].map(name => [normalize(name), code])));

function quantity(value, label) {
  const text = String(value ?? "").trim().replace(/[\s,]/g, "");
  if (!text) return 0;
  const number = Number(text);
  if (!/^\d+(?:\.0+)?$/.test(text) || !Number.isSafeInteger(number) || number > 10000000) {
    throw new Error(`${label} must be a nonnegative whole number.`);
  }
  return number;
}

function deliveryDate(title) {
  const match = /\b(\d{1,2})\s+([a-z]{3,9})\s+(20\d{2})\b/i.exec(title);
  if (!match) throw new Error("Row 2 must contain a date such as Saturday 21 Nov 2026.");
  const [, date, month, year] = match;
  const index = months.indexOf(month.slice(0, 3).toLowerCase());
  const value = new Date(Date.UTC(Number(year), index, Number(date)));
  if (index < 0 || value.getUTCDate() !== Number(date) || value.getUTCMonth() !== index) {
    throw new Error("Row 2 contains an invalid delivery date.");
  }
  return value.toISOString().slice(0, 10);
}

function addItems(target, source) {
  for (const [code, amount] of Object.entries(source)) target[code] = (target[code] || 0) + amount;
}

function packing(comment, parcels, items, label) {
  const mainItems = Object.keys(items).filter(code => items[code] === parcels);
  if (!/^\s*\d[\d,\s]*[×x]\s*/i.test(comment)) {
    if (Object.keys(items).some(code => items[code] !== parcels)) {
      throw new Error(`${label}: the packing text must identify the allergy substitutions.`);
    }
    return { n: parcels, main: parcels, mi: mainItems, alg: [] };
  }
  const groups = comment.split(/[·•]/).map(text => {
    const match = /^\s*([\d,\s]+)[×x]\s*(.*?)\s*$/i.exec(text);
    if (!match) throw new Error(`${label}: a packing group has no parcel count.`);
    const it = [...new Set(match[2].split(/\s*\+\s*/).map(name => codes.get(normalize(name))))];
    if (!it.length || it.some(code => !code)) throw new Error(`${label}: unknown item in packing text.`);
    return { n: quantity(match[1], `${label} packing group`), it };
  });
  const packedItems = {};
  for (const group of groups) for (const code of group.it) {
    if (group.n) packedItems[code] = (packedItems[code] || 0) + group.n;
  }
  if (groups.reduce((sum, group) => sum + group.n, 0) !== parcels ||
      [...new Set([...Object.keys(items), ...Object.keys(packedItems)])].some(code => items[code] !== packedItems[code])) {
    throw new Error(`${label}: packing text does not match its parcel or item quantities.`);
  }
  const [main, ...allergy] = groups;
  return { n: parcels, main: main.n, mi: main.it, alg: allergy.filter(group => group.n > 0) };
}

/* One sheet can hold several distribution days: the "Menu day" column says "D1" (the sheet's own date)
   or "D2 · Tue 15 Dec" (another day). Rows are split by that day; comments lose their "D1: " prefix. */
function menuDay(text, base) {
  const match = /\b(\d{1,2})\s+([a-z]{3,9})\b/i.exec(String(text ?? ""));
  if (!match) return base;
  const index = months.indexOf(match[2].slice(0, 3).toLowerCase());
  if (index < 0) return base;
  const baseDate = new Date(base + "T00:00:00Z");
  let year = baseDate.getUTCFullYear();
  if (index - baseDate.getUTCMonth() > 6) year -= 1;
  if (baseDate.getUTCMonth() - index > 6) year += 1;
  const value = new Date(Date.UTC(year, index, Number(match[1])));
  if (value.getUTCDate() !== Number(match[1])) return base;
  return value.toISOString().slice(0, 10);
}

function parseOrderSheet(xlsx, sheet, sheetName) {
  if (!sheet["!ref"] || xlsx.utils.decode_range(sheet["!ref"]).e.c >= 128) {
    throw new Error(`Sheet “${sheetName}” is empty or has too many columns.`);
  }
  const grid = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: "", raw: false, blankrows: true, range: 0 });
  const base = deliveryDate((grid[1] || []).join(" "));
  const heading = (row, col) => normalize(grid[row]?.[col]);
  if (![3, 4].some(row => ["parcels", "required quantity"].includes(heading(row, 12)))) {
    throw new Error(`Sheet “${sheetName}”: column M must be Required Quantity or Parcels.`);
  }
  const width = Math.max(grid[3]?.length || 0, grid[4]?.length || 0);
  let last = -1;
  for (let column = width - 1; column >= 14; column--) {
    if ([3, 4].some(row => heading(row, column).startsWith("parcels to pack"))) { last = column; break; }
  }
  if (last < 14) throw new Error(`Sheet “${sheetName}”: the last column must be Parcels to pack.`);
  let menuColumn = -1;
  for (let column = 0; column < 13; column++) if ([3, 4].some(row => heading(row, column) === "menu day")) menuColumn = column;
  const columns = [];
  for (let column = 13; column < last; column++) {
    const headers = [heading(4, column), heading(3, column)];
    columns.push({ column, code: headers.map(name => codes.get(name)).find(Boolean), header: headers.find(Boolean) });
  }
  const entries = [];
  const totals = { AM: 0, PM: 0, items: {} };
  let totalRow;
  for (let index = 5; index < grid.length; index++) {
    const cells = grid[index];
    if (cells.slice(0, 13).some(value => normalize(value) === "total")) { totalRow = cells; break; }
    if (cells.every(value => !String(value).trim())) continue;
    const label = `Sheet “${sheetName}” row ${index + 1}`;
    const cerd = String(cells[6]).trim();
    const shift = String(cells[8]).trim().toUpperCase();
    if (!cerd || !["AM", "PM"].includes(shift)) throw new Error(`${label} needs a CERD code and an AM or PM shift.`);
    const parcels = quantity(cells[12], `${label} parcels`);
    const items = {};
    for (const { column, code, header } of columns) {
      const amount = quantity(cells[column], `${label} ${header || "item"}`);
      if (!amount) continue;
      if (!code) throw new Error(`${label}: unsupported item column “${header || "(blank)"}”.`);
      items[code] = (items[code] || 0) + amount;
    }
    if (parcels && !Object.keys(items).length) throw new Error(`${label} has parcels but no item quantities.`);
    const comment = String(cells[last] || "").trim().replace(/^D\d+\s*:\s*/i, "");
    const day = menuColumn < 0 ? base : menuDay(cells[menuColumn], base);
    entries.push({ day, cerd, shift, items, comment, packing: packing(comment, parcels, items, label) });
    totals[shift] += parcels;
    addItems(totals.items, items);
  }
  const warnings = [];
  if (!totalRow) {
    warnings.push(`Sheet “${sheetName}”: no TOTAL row found; totals could not be verified.`);
  } else {
    const compare = (name, actual, expected) => {
      if (actual !== expected) warnings.push(`Sheet “${sheetName}” ${name}: data rows ${actual}, TOTAL row ${expected}.`);
    };
    compare("Parcels", totals.AM + totals.PM, quantity(totalRow[12], "TOTAL parcels"));
    const declared = {};
    for (const { column, code, header } of columns) {
      if (code) declared[code] = (declared[code] || 0) + quantity(totalRow[column], `TOTAL ${header}`);
    }
    for (const code of Object.keys(declared)) compare(aliases[code][0], totals.items[code] || 0, declared[code]);
  }
  return { sheet: sheetName, base, entries, totals, warnings };
}

/* Returns one order per distribution day found in the chosen sheets (all sheets by default). */
export function parseOrderWorkbook(xlsx, bytes, pick) {
  const workbook = xlsx.read(bytes, { type: "array", sheetRows: 5001 });
  const names = workbook.SheetNames.filter(name => !pick || pick.includes(name));
  if (!names.length) throw new Error("Choose at least one sheet.");
  const sheets = names.map(name => parseOrderSheet(xlsx, workbook.Sheets[name], name));
  const byDay = new Map();
  for (const sheet of sheets) for (const entry of sheet.entries) {
    const order = byDay.get(entry.day) || { day: entry.day, sheets: new Set(), entries: [], totals: { AM: 0, PM: 0, items: {} } };
    order.sheets.add(sheet.sheet);
    order.entries.push(entry);
    order.totals[entry.shift] += entry.packing.n;
    addItems(order.totals.items, entry.items);
    byDay.set(entry.day, order);
  }
  const days = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  for (const order of days) if (order.sheets.size > 1) {
    throw new Error(`${order.day} is in more than one sheet (${[...order.sheets].join(", ")}). Choose only one of them.`);
  }
  if (!days.length) throw new Error("No delivery rows found in the order sheet.");
  return { sheetNames: workbook.SheetNames, days: days.map(order => ({ ...order, sheets: [...order.sheets] })),
    warnings: sheets.flatMap(sheet => sheet.warnings) };
}

export function matchOrder(order, schools) {
  const byCerd = new Map();
  for (const { id, cerd } of schools) {
    const key = String(cerd ?? "").trim();
    if (!key) continue;
    byCerd.set(key, byCerd.has(key) ? null : id);
  }
  const matched = new Map();
  const unmatched = new Set();
  const comments = new Map();
  for (const entry of order.entries) {
    const school = byCerd.get(entry.cerd);
    if (!school) { unmatched.add(entry.cerd); continue; }
    const row = matched.get(school) || { id: school, am: 0, pm: 0, main: 0, alg: 0, ai: {}, it: {}, sh: {}, c: "" };
    const shift = row.sh[entry.shift] || { n: 0, main: 0, mi: [], alg: [] };
    const group = entry.packing;
    shift.n += group.n;
    shift.main += group.main;
    shift.mi = [...new Set([...shift.mi, ...group.mi])];
    shift.alg.push(...group.alg);
    row.sh[entry.shift] = shift;
    row[entry.shift.toLowerCase()] += group.n;
    row.main += group.main;
    row.alg += group.n - group.main;
    addItems(row.it, entry.items);
    for (const { n, it } of group.alg) for (const code of it) row.ai[code] = (row.ai[code] || 0) + n;
    if (entry.comment) {
      if (!comments.has(school)) comments.set(school, []);
      comments.get(school).push(entry);
    }
    matched.set(school, row);
  }
  for (const [id, notes] of comments) {
    matched.get(id).c = notes.length === 1 ? notes[0].comment :
      notes.map(note => `${note.shift}: ${note.comment}`).join("\n");
  }
  return { rows: [...matched.values()], unmatched: [...unmatched].sort() };
}

export function mountOrderExcel(account, client) {
  const open = document.createElement("button");
  open.type = "button";
  open.className = "btn ghost";
  open.textContent = "Upload order Excel";
  account.append(open);

  open.onclick = () => {
    const dialog = document.createElement("dialog");
    dialog.className = "card";
    dialog.style.cssText = "width:min(92vw,38rem);max-height:85dvh;overflow:auto";
    dialog.innerHTML = `
      <h2>Upload order Excel</h2>
      <label class="fl">Order workbook<input type="file" accept=".xlsx"></label>
      <div data-preview></div>
      <button type="button" class="btn" data-save disabled>Save delivery day</button>
      <button type="button" class="btn ghost" data-close>Close</button>
      <p role="status"></p>
    `;
    const input = dialog.querySelector("input");
    const preview = dialog.querySelector("[data-preview]");
    const save = dialog.querySelector("[data-save]");
    const close = dialog.querySelector("[data-close]");
    const status = dialog.querySelector("[role=status]");
    let pending;
    let busy = false;
    const display = (text, warning = false) => {
      const element = document.createElement("p");
      element.textContent = text;
      if (warning) element.className = "flag";
      preview.append(element);
    };
    close.onclick = () => dialog.close();
    dialog.addEventListener("close", () => dialog.remove());
    dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });

    let bytes;
    let xlsx;
    const sheetBox = document.createElement("div");
    preview.before(sheetBox);
    const picked = () => {
      const boxes = [...sheetBox.querySelectorAll("input[type=checkbox]")];
      return boxes.length ? boxes.filter(box => box.checked).map(box => box.value) : undefined;
    };
    const run = async () => {
      pending = undefined;
      preview.replaceChildren();
      status.textContent = "";
      busy = input.disabled = close.disabled = true;
      save.disabled = true;
      try {
        status.textContent = "Reading order workbook…";
        const order = parseOrderWorkbook(xlsx, bytes, picked());
        const list = [];
        for (const one of order.days) {
          const { data: context, error } = await client.rpc("td_order_import_context", { day: one.day });
          if (error) throw error;
          const { rows, unmatched } = matchOrder(one, context.schools);
          const am = rows.reduce((sum, row) => sum + row.am, 0);
          const pm = rows.reduce((sum, row) => sum + row.pm, 0);
          display(`${one.day} · ${rows.length} matched schools · AM ${am} · PM ${pm}` +
            (order.sheetNames.length > 1 ? ` · sheet ${one.sheets.join(", ")}` : ""));
          display(`Workbook totals including unmatched rows: AM ${one.totals.AM} · PM ${one.totals.PM}`);
          display("Workbook item totals: " + Object.entries(one.totals.items)
            .map(([code, total]) => `${aliases[code][0]} ${total}`).join(" · "));
          if (unmatched.length) display(`Unmatched CERD codes (excluded from save): ${unmatched.join(", ")}`, true);
          const ids = new Set(rows.map(row => row.id));
          const others = (Array.isArray(context.rows) ? context.rows : []).filter(row => row && row.id && !ids.has(row.id));
          if (context.revision) {
            const have = Array.isArray(context.rows) ? context.rows.length : 0;
            display(`${one.day} is already on the site with ${have} schools` +
              (others.length ? ` (${others.length} of them are not in this file).` : ".") +
              " When you save you choose Add, Replace or Cancel.");
          }
          if (!rows.length) display(`${one.day}: no matched schools to save.`, true);
          else list.push({ day: one.day, rows, others, expected_revision: context.revision });
        }
        if (order.warnings.length) display("TOTAL warning: " + order.warnings.join(" "), true);
        if (list.length) pending = list;
        save.textContent = list.length > 1 ? `Save ${list.length} delivery days` : "Save delivery day";
        status.textContent = "Review the preview before saving.";
      } catch (error) {
        status.textContent = error.message || "Unable to open the order workbook.";
      } finally {
        busy = input.disabled = close.disabled = false;
        save.disabled = !pending;
      }
    };

    input.onchange = async () => {
      pending = bytes = undefined;
      preview.replaceChildren();
      sheetBox.replaceChildren();
      status.textContent = "";
      const file = input.files[0];
      if (!file) return;
      try {
        if (!/\.xlsx$/i.test(file.name) || file.size > 5 * 1024 * 1024) {
          throw new Error("Choose an .xlsx file up to 5 MiB.");
        }
        xlsx = await import(sheetJsUrl);
        bytes = await file.arrayBuffer();
        const names = xlsx.read(bytes, { type: "array", bookSheets: true }).SheetNames;
        if (names.length > 1) {
          const title = document.createElement("p");
          title.textContent = "Sheets to read (each day is saved on its own):";
          sheetBox.append(title);
          for (const name of names) {
            const label = document.createElement("label");
            label.className = "chip";
            const box = document.createElement("input");
            box.type = "checkbox";
            box.value = name;
            box.checked = true;
            box.onchange = run;
            label.append(box, " " + name);
            sheetBox.append(label);
          }
        }
      } catch (error) {
        status.textContent = error.message || "Unable to open the order workbook.";
        return;
      }
      await run();
    };

    const choose = text => new Promise(resolve => {
      const box = document.createElement("div");
      box.className = "card";
      box.setAttribute("role", "group");
      const p = document.createElement("p");
      p.textContent = text;
      box.append(p);
      for (const [label, value, cls] of [["Add", "add", "btn"], ["Replace", "replace", "btn ghost"], ["Cancel", "", "btn ghost"]]) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = cls;
        button.textContent = label;
        button.onclick = () => { box.remove(); save.disabled = !pending; resolve(value); };
        box.append(button);
      }
      save.before(box);
      save.disabled = true;
      box.querySelector("button").focus();
    });

    save.onclick = async () => {
      if (busy || !pending) return;
      const existing = pending.filter(one => one.expected_revision).map(one => one.day);
      let mode = "add";
      if (existing.length) {
        mode = await choose(`${existing.join(", ")} already on the site. ` +
          "Add: put the schools of this file on the day and keep the other schools. " +
          "Replace: the day will have only the schools of this file.");
        if (!mode) return;
      }
      const send = pending.map(one => ({ day: one.day, expected_revision: one.expected_revision,
        rows: mode === "add" ? [...one.others, ...one.rows] : one.rows }));
      busy = input.disabled = save.disabled = close.disabled = true;
      const done = [];
      try {
        for (const one of send) {
          status.textContent = `Saving delivery day ${one.day}…`;
          const { error } = await client.rpc("td_save_order_day", one);
          if (error) throw error;
          done.push(one.day);
        }
        status.textContent = done.length > 1 ? `Saved delivery days ${done.join(", ")}.` : `Saved delivery day ${done[0]}.`;
        pending = undefined;
      } catch (error) {
        status.textContent = (done.length ? `Saved ${done.join(", ")}. ` : "") +
          (error.message || "Unable to save the delivery day.");
        pending = pending.filter(one => !done.includes(one.day));
      } finally {
        busy = input.disabled = close.disabled = false;
        save.disabled = !pending || !pending.length;
      }
    };
    document.body.append(dialog);
    dialog.showModal();
  };
}
