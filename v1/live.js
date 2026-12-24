// The editable catalogue. The page itself (cards, filters, details) is app/public.html; this adds Supabase data, sign-in,
// editing, photos, CSV and the one-time move from the old catalogue. Build: app/build_public.py copies it to out/public/live/.
const PATHS = ["Flip", "Repair, then sell", "Dismantle", "Scrap"], STAGES = ["In yard", "Being worked on", "Sold", "Gone"];
const GRADES = ["Not seen", "Good", "Minor damage", "Major damage", "Missing"];
const PANELS = ["Body overall", "Hood", "Front bumper", "Rear bumper", "Left fender", "Right fender", "Left front door", "Right front door", "Left rear door", "Right rear door", "Trunk / tailgate", "Left headlight", "Right headlight", "Left taillight", "Right taillight", "Left mirror", "Right mirror", "Windshield", "Other glass", "Rims", "Tires"];
const ZONES = ["None visible", "Minor Dents/Scratches", "Front End", "Left Front", "Right Front", "Left Side", "Right Side", "Left Rear", "Right Rear", "Rear End", "Roof", "Mechanical", "Stripped"];

// Parts list from panel grades. Same rules as parts_for() in app/build_catalogue.py; test_live.mjs checks they agree on every car.
const BODY_PARTS = [["Bumper cover, front", "Front bumper"], ["Bumper cover, rear", "Rear bumper"], ["Hood", "Hood"], ["Fender, left", "Left fender"], ["Fender, right", "Right fender"], ["Door, front left", "Left front door"], ["Door, front right", "Right front door"], ["Door, rear left", "Left rear door"], ["Door, rear right", "Right rear door"], ["Decklid / liftgate", "Trunk / tailgate"], ["Headlamp, left", "Left headlight"], ["Headlamp, right", "Right headlight"], ["Tail lamp, left", "Left taillight"], ["Tail lamp, right", "Right taillight"], ["Mirror, left", "Left mirror"], ["Mirror, right", "Right mirror"], ["Wheels (set of 4)", "Rims"]];
function partsFor(c) {
  const d = c.decoded, g = k => c.panels[k]?.grade || "Not seen", out = [], add = (part, status, why) => out.push({part, status, why});
  const ST = {"Good": "Likely good", "Minor damage": "Suspect", "Major damage": "Gone", "Missing": "Gone"};
  for (const [part, k] of BODY_PARTS) add(part, ST[g(k)] || "Not seen", `${k}: ${g(k)}` + (c.panels[k]?.note ? ` (${c.panels[k].note})` : ""));
  const front = [g("Front bumper"), g("Hood")], hit = front.includes("Major damage");
  const unseen = front.every(x => x === "Not seen") && c.batch === "live"; // a car just added: nobody has looked at the front yet
  for (const p of ["Radiator", "A/C condenser", "Radiator support", "Cooling fan"]) add(p, unseen ? "Not seen" : hit ? "Suspect" : "Likely good", unseen ? "front end not seen" : hit ? "front end hit" : "front end undamaged (not inspected)");
  const mech = [`Engine ${d.engine || ""}`.trim(), `Transmission ${d.transmission || ""}`.trim(), "Alternator", "Starter", "A/C compressor", "Engine computer (ECM)"];
  if (["4WD", "AWD"].includes(d.drive) && d.make !== "Subaru") mech.push("Transfer case / rear differential");
  if (d.drive === "AWD" && d.make === "Subaru") mech.push("Rear differential");
  for (const p of mech) { const s = hit && /^(A\/C|Alternator)/.test(p); add(p, s ? "Suspect" : "Not tested", s ? "front end hit" : "not run yet"); }
  for (const [side, S] of [["left", "Left"], ["right", "Right"]]) {
    const no = g(S + " fender") === "Not seen" && c.batch === "live", s = g(S + " fender") === "Major damage" || (c.extra_damage || []).some(x => x.part.includes(S + " front suspension"));
    add(`Front knuckle + strut, ${side}`, no ? "Not seen" : s ? "Suspect" : "Likely good", no ? "corner not seen" : s ? `${S} fender hit` : "corner undamaged");
  }
  const ab = c.airbags.v, inside = c.interior.v;
  for (const p of ["Airbag, driver", "Airbag, passenger", "Airbags, side + curtain", "SRS module", "Clock spring", "Seat belts, front"])
    add(p, ab === "Deployed" ? (p.startsWith("Airbag") ? "Gone" : "Suspect") : ab === "Not deployed" ? "Likely good" : "Not seen", `airbags: ${ab}`);
  for (const p of ["Seats, front", "Instrument cluster", "Radio / screen"]) add(p, inside === "Not photographed" ? "Not seen" : "Likely good", `interior: ${inside}`);
  return out;
}

function vinCheck(v) { // "pass", "fail" (17 characters, wrong check digit) or "partial"
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(v)) return "partial";
  const val = ch => /\d/.test(ch) ? +ch : "12345678.12345.7.923456789"["ABCDEFGHIJKLMNOPQRSTUVWXYZ".indexOf(ch)] * 1;
  const n = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2].reduce((t, w, i) => t + w * val(v[i]), 0) % 11;
  return v[8] === (n === 10 ? "X" : String(n)) ? "pass" : "fail";
}

const blankCar = id => ({batch: "live", sheet_match: {yard_id: /^YD-/.test(id) ? id : null, basis: "added in the app"}, vin: {v: null, check_digit: "no VIN photo"}, decoded: {}, spec: {},
  plate: null, colour: null, paint_code: null, run_status: "Not tested", keys: "Not checked", odometer_km: null, airbags: {v: "Not seen"}, interior: {v: "Not photographed"}, engine_bay: {v: "Not photographed"},
  panels: Object.fromEntries(PANELS.map(k => [k, {grade: "Not seen"}])), damage: {primary: null, secondary: null, note: ""}, ask: [], ask_done: [], extra_damage: [], gps: null});

// Fields: [label, read, write, choices or input type]. A change writes only its own field.
const at = (path, kind) => { const ks = path.split("."), last = ks.pop(), o = d => ks.reduce((x, k) => x[k] ??= {}, d); return [d => o(d)[last], (d, v) => o(d)[last] = v || null, kind]; };
const FIELDS = [
  ["Year", d => d.decoded.year || d.decoded.year_est, (d, v) => { const y = /^\d{4}$/.test(v); d.decoded.year = y ? +v : null; d.decoded.year_est = y ? null : v || null; d.decoded.year_why = null; }],
  ["Make", ...at("decoded.make")], ["Model", ...at("decoded.model")], ["Trim", ...at("decoded.trim")], ["Body", ...at("decoded.body")], ["Colour", ...at("colour")], ["Plate", ...at("plate")],
  ["VIN", d => d.vin.v, (d, v) => { v = cleanVin(v); d.vin = {v: v || null, src: "typed in the app", check_digit: v ? vinCheck(v) : "no VIN photo"}; }],
  ["Paint code", ...at("paint_code")],
  ["Engine", ...at("decoded.engine")], ["Engine code", ...at("spec.engine_code")], ["Transmission", d => d.spec.transmission || d.decoded.transmission, (d, v) => { d.spec.transmission = v || null; d.decoded.transmission = v || null; }], ["Transmission code", ...at("spec.transmission_code")],
  ["Drive", ...at("decoded.drive", ["", "FWD", "RWD", "AWD", "4WD"])],
  ["Odometer (km)", d => d.odometer_km, (d, v) => { d.odometer_km = +String(v).replace(/\D/g, "") || null; d.odometer_note = null; }, "numeric"],
  ["Runs?", ...at("run_status")], ["Keys", ...at("keys")],
  ["Yard spot", ...at("yard_spot")], ["Arrived on", ...at("arrived", "date")],
  ["Airbags", d => d.airbags.v, (d, v) => d.airbags = {v, note: ""}, ["Not seen", "Not deployed", "Deployed"]],
  ["Main damage", ...at("damage.primary", ["", ...ZONES])], ["Other damage", ...at("damage.secondary", ["", ...ZONES])],
  ["What's wrong with it", d => d.damage.note, (d, v) => d.damage.note = v, "area"],
];
const cleanVin = v => v.toUpperCase().replace(/[\s-]/g, "");
const F_AT = Object.fromEntries(FIELDS.map((f, i) => [f[0], "f" + i]));
const GROUPS = {"Vehicle": ["Year", "Make", "Model", "Trim", "Body", "Colour", "Plate", "VIN", "Paint code"], "Engine and running gear": ["Engine", "Engine code", "Transmission", "Transmission code", "Drive", "Odometer (km)", "Runs?", "Keys"], "In the yard": ["Yard spot", "Arrived on"]};
const MONEY = [["Paid / Acquisition", "paid"], ["Asking price", "asking"], ["Sold for", "sold_for"], ["Sold on", "sold_on", "date"], ["Private notes", "private_notes", "area"]];
const dollars = n => "$" + Number(n).toLocaleString("en-CA", {minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2});

window.LIVE = (() => {
  if (typeof supabase === "undefined" || !window.SB) return {partsFor, vinCheck}; // test_live.mjs loads only the rules
  const sb = supabase.createClient(SB.url, SB.key), store = p => `${SB.url}/storage/v1/object/public/photos/${p.split("/").map(encodeURIComponent).join("/")}`;
  const file = new Map(), queue = [];
  let busy = 0, done = 0, odd = [], saving = 0, dirty = false, loadedAt = 0, shootType = "front", tab = "Summary";
  let money = null; // Map of car id -> prices; null for visitors, or until setup6_phase1_yard_os.sql has been run
  let picked = null, view = ["cards", "table", "kanban"].includes(localStorage.view) ? localStorage.view : "cards", sortBy = null;
  const L = {partsFor, vinCheck, editor: false};
  const must = ({data, error}) => { if (error) throw error; return data; };
  const opts = (list, v, any) => (v && !list.includes(v) ? [v, ...list] : list).map(o => `<option value="${esc(o)}"${o === (v ?? "") ? " selected" : ""}>${esc(o || any || "Not set")}</option>`).join("");

  // ---- data
  const vaMap = new Map(); // V1.0 isolated visual photo audit overlay (V0 public.cars untouched!)
  function toCar(row) {
    const order = new Map((row.data.order || []).map((n, i) => [n, i])), rank = p => order.get(p.name) ?? 1e6;
    const photos = row.photos.filter(p => !p.removed_at).sort((a, b) => rank(a) - rank(b) || a.seq - b.seq).map(p => { file.set(p.name, p); return {file: p.name, type: p.type, added: p.added}; });
    const baseData = structuredClone(row.data);
    const vaPatch = vaMap.get(row.id);
    if (vaPatch) {
      if (vaPatch.panels) baseData.panels = { ...(baseData.panels || {}), ...vaPatch.panels };
      if (vaPatch.airbags) baseData.airbags = vaPatch.airbags;
      if (vaPatch.interior) baseData.interior = vaPatch.interior;
      if (vaPatch.engine_bay) baseData.engine_bay = vaPatch.engine_bay;
      if (vaPatch.damage) baseData.damage = vaPatch.damage;
      if (vaPatch.visual_audit_v2) baseData.visual_audit_v2 = vaPatch.visual_audit_v2;
      if (vaPatch.odometer_km && !baseData.odometer_km) baseData.odometer_km = vaPatch.odometer_km;
      if (vaPatch.odometer_note && !baseData.odometer_note) baseData.odometer_note = vaPatch.odometer_note;
    }
    const c = {...baseData, id: row.id, row, photos, gone: row.photos.filter(p => p.removed_at)}, has = t => photos.some(p => p.added && p.type === t);
    c.gone.forEach(p => file.set(p.name, p));
    if (order.size && photos[0]) c.cover = photos[0].file; // once the photos have been put in order, the first one is the cover
    if (has("interior") && c.interior.v === "Not photographed") c.interior = {v: "Photographed"};
    if (has("engine") && c.engine_bay.v === "Not photographed") c.engine_bay = {v: "Photographed"};
    c.parts = partsFor(c);
    return c;
  }
  async function refresh() {
    const rows = must(await sb.from("cars").select("*,photos(*)").order("id").limit(1000)); // shortcut: 1,000 cars is Supabase's per-request cap, page the query before then
    vaMap.clear();
    if (L.editor) {
      const [m, vaRes] = await Promise.all([
        sb.from("car_money").select("*").limit(1000),
        sb.from("car_visual_audit_v1").select("car_id,patch").limit(1000),
      ]);
      money = m.error ? null : new Map(m.data.map(r => [r.car_id, r]));
      if (!vaRes.error && vaRes.data) {
        for (const r of vaRes.data) if (r.car_id && r.patch) vaMap.set(r.car_id, r.patch);
      }
      if (window.VAL) await VAL.refresh();
      if (window.LC) await LC.refresh();
    }
    loadedAt = Date.now();
    load(rows.filter(r => !r.removed_at).map(toCar));
    const moved = rows.filter(r => r.data.moved != null); // the old catalogue had 189 cars; data.moved = how many photos each had
    $("lMove").hidden = !L.editor || moved.length >= 189 && moved.every(r => r.photos.filter(p => !p.added).length >= r.data.moved);
  }
  const typing = () => $("dlg").querySelector(".fv.on, #lTask:focus, input:focus, textarea:focus, .lc-inline-td") || document.querySelector("dialog[open]:not(#dlg)");
  function put(c) { // one car changed: swap it in. The open car is redrawn in place, unless someone is typing in it.
    const i = CARS.findIndex(x => x.id === c.id), next = [...CARS]; i < 0 ? next.push(c) : next[i] = c;
    load(next);
    if ($("dlg").open && cur?.id === c.id && !$("lForm")) typing() ? cur = c : redraw(c);
  }
  function redraw(c) {
    if (!c || !$("dlg").open || cur?.id !== c.id || $("lForm")) return;
    const b = $("dlg").querySelector(".db"), top = b ? b.scrollTop : 0, strip = $("thumbs")?.scrollLeft, shown = $("big")?.dataset.f, focus = document.activeElement?.dataset?.k;
    open(c, false, Math.max(0, c.photos.findIndex(p => p.file === shown)));
    const b2 = $("dlg").querySelector(".db"); if (b2) b2.scrollTop = top;
    if ($("thumbs")) $("thumbs").scrollLeft = strip;
    if (focus) $("dlg").querySelector(`[data-k="${focus}"]`)?.focus({preventScroll: true});
  }
  const getRow = async id => must(await sb.from("cars").select("*,photos(*)").eq("id", id).single());
  // Changes go onto the newest copy of the car, so two people editing different things don't wipe each other out.
  async function save(id, change, quiet) {
    saving++;
    try {
      for (let n = 0; n < 3; n++) {
        const row = await getRow(id), patch = change(row);
        if (must(await sb.from("cars").update(patch).eq("id", id).eq("updated_at", row.updated_at).select("id")).length) { const c = toCar(await getRow(id)); if (!quiet) put(c); return c; }
      }
      throw new Error("This car is being changed by someone else right now. Try again.");
    } finally { saving--; }
  }
  const saveData = (id, f, quiet) => save(id, row => { const data = structuredClone(row.data); f(data); return {data}; }, quiet);
  async function saveMoney(id, col, v, fromLc = false) {
    if (!money) return;
    saving++;
    try {
      money.set(id, must(await sb.from("car_money").upsert({car_id: id, [col]: v}, {onConflict: "car_id"}).select("*").single()));
      if (col === "paid" && !fromLc && window.LC?.ready) {
        const car = CARS.find(c => c.id === id);
        if (car?.sheet_match?.yard_id) {
          const acq = Math.max(0, Number(v) || 0);
          try {
            const {error: lcErr} = await sb.from("vehicle_lifecycle").upsert({car_id: id, acquisition_cost_cad: acq, updated_at: new Date().toISOString()}, {onConflict: "car_id"});
            if (lcErr) toast(why(lcErr));
            else await window.LC.refresh();
          } catch (e) { toast(why(e)); }
        }
      }
      const car = CARS.find(c => c.id === id);
      if (car) put(car);
    } finally { saving--; }
  }
  const why = e => /fetch|network|load failed/i.test(e.message) ? "No connection, so that wasn't saved. Try again when you have signal." : /JWT|permission|security/i.test(e.message) ? "You're signed out, or this login can't edit. Sign in again." : e.message;
  const quick = (id, patch, msg) => save(id, () => patch).then(() => toast(msg || "Saved"), e => { toast(why(e)); cur && $("dlg").open && !$("lForm") && redraw(cur); });

  // ---- messages. A popover, so it also shows above the open car.
  let timer;
  function toast(text, btn, act, stay) {
    const t = $("toast"); clearTimeout(timer);
    t.innerHTML = `<span role="status">${esc(text)}</span>` + (btn ? `<button>${esc(btn)}</button>` : "");
    if (btn) t.querySelector("button").onclick = () => { t.hidePopover(); act(); };
    t.matches(":popover-open") && t.hidePopover(); t.showPopover();
    if (!stay) timer = setTimeout(() => { t.matches(":popover-open") && t.hidePopover(); queue.length && say(); }, btn ? 9000 : 2600); // photos still waiting: say so again
  }

  // ---- photos
  async function shrink(blob, px, q = .85) {
    const b = await createImageBitmap(blob, {imageOrientation: "from-image"}), k = Math.min(1, px / Math.max(b.width, b.height)), cv = document.createElement("canvas");
    cv.width = Math.round(b.width * k); cv.height = Math.round(b.height * k); cv.getContext("2d").drawImage(b, 0, 0, cv.width, cv.height); b.close();
    return new Promise((ok, no) => cv.toBlob(x => x ? ok(x) : no(new Error("Couldn't read that photo")), "image/jpeg", q));
  }
  async function upload(path, blob) {
    const {error} = await sb.storage.from("photos").upload(path, blob, {contentType: "image/jpeg", cacheControl: "31536000"});
    if (error && !(error.statusCode == 409 || /already exists/i.test(error.message))) throw error; // already there = an earlier try got this far
  }
  let seq = 0;
  function add(car_id, type, files) {
    for (const f of files) queue.push({car_id, type, f, name: `${car_id}-${crypto.randomUUID().slice(0, 12)}`, seq: seq = Math.max(seq + 1, Date.now())});
    pump();
  }
  async function pump() {
    while (busy < 2) {
      const j = queue.find(x => !x.state); if (!j) break;
      j.state = "up"; busy++; say();
      (async () => {
        try {
          if (!j.full) { try { j.full = await shrink(j.f, ["vin", "jamb", "odometer"].includes(j.type) ? 2400 : 1400); j.thumb = await shrink(j.f, 420); } catch { queue.splice(queue.indexOf(j), 1); odd.push(j.f.name); return; } }
          const p = {name: j.name, car_id: j.car_id, type: j.type, seq: j.seq, full_path: `cars/${j.name}.jpg`, thumb_path: `cars/${j.name}-s.jpg`};
          await upload(p.full_path, j.full); await upload(p.thumb_path, j.thumb);
          must(await sb.from("photos").upsert(p, {onConflict: "name", ignoreDuplicates: true}));
          queue.splice(queue.indexOf(j), 1); done++;
          await getRow(j.car_id).then(r => put(toCar(r))).catch(() => {}); // saved; the next refresh will show it
        } catch (e) { j.state = "failed"; j.why = why(e); } finally { busy--; say(); pump(); }
      })();
    }
  }
  function say() {
    const bad = queue.filter(x => x.state === "failed"), left = queue.length - bad.length;
    if (left) return toast(`Uploading ${done + 1} of ${done + left}. Keep this page open.`, 0, 0, true);
    if (bad.length) toast(`${bad.length} photo${bad.length > 1 ? "s" : ""} not uploaded: ${bad[0].why}`, "Try again", () => { bad.forEach(x => x.state = 0); pump(); }, true);
    else if (odd.length) toast(`${done ? `${done} added. ` : ""}Skipped ${odd.join(", ")}: this browser can't open it as a photo.`);
    else if (done) toast(`${done} photo${done > 1 ? "s" : ""} added`);
    done = 0; odd = [];
  }
  async function setPhoto(name, patch, msg, undo) {
    saving++;
    try {
      const p = must(await sb.from("photos").update(patch).eq("name", name).select("car_id").single());
      put(toCar(await getRow(p.car_id))); undo ? toast(msg, "Undo", () => setPhoto(name, undo, "Photo is back")) : toast(msg);
    } catch (e) { toast(why(e)); } finally { saving--; }
  }
  const dropPhoto = name => setPhoto(name, {removed_at: new Date().toISOString()}, "Photo removed", {removed_at: null});
  const setOrder = (id, names, msg) => saveData(id, d => d.order = names).then(() => toast(msg), e => { toast(why(e)); cur && redraw(cur); });
  addEventListener("beforeunload", e => { if (queue.length || saving || dirty || $("dlg").querySelector(".fv.on, #lTask:focus")) e.preventDefault(); });

  // ---- one editable box per detail. K says how each one is read and saved.
  const K = {};
  FIELDS.forEach(([label, get, set, kind], i) => K["f" + i] = {label, get, kind, save: (id, v) => saveData(id, d => set(d, v))});
  PANELS.forEach((k, i) => {
    K["g" + i] = {label: k, get: c => c.panels[k]?.grade || "Not seen", kind: GRADES, save: (id, v) => saveData(id, d => d.panels[k] = {...d.panels[k], grade: v, conf: "high", photo: "edited in the app"})};
    K["t" + i] = {label: "Note", get: c => c.panels[k]?.note, save: (id, v) => saveData(id, d => d.panels[k] = {grade: "Not seen", ...d.panels[k], note: v || null})};
  });
  K.n = {label: "Notes (anyone with the link can read these)", get: c => c.row.notes, kind: "area", save: (id, v) => save(id, () => ({notes: v || null}))};
  MONEY.forEach(([label, col, kind = "money"], i) => K["m" + i] = {label, kind, get: c => money?.get(c.id)?.[col], save: (id, v) => {
    if (kind === "money") {
      const s = String(v ?? "").trim();
      if (!s) return saveMoney(id, col, null);
      const cleaned = s.replace(/[$,\s]/g, "");
      const num = Number(cleaned);
      if (!cleaned || !Number.isFinite(num) || num < 0) throw new Error(`${label} needs to be a number`);
      return saveMoney(id, col, num);
    }
    return saveMoney(id, col, v || null);
  }});
  const show = (d, v) => v == null || v === "" ? "" : d.kind === "money" ? dollars(v) : d.kind === "numeric" ? Number(v).toLocaleString("en-CA") : v;
  function box(c, k, cls = "") {
    const d = K[k], v = d.get(c), text = show(d, v);
    if (!L.editor) return text === "" ? "" : `<div class="fv ${cls}"><span>${esc(d.label)}</span><b>${esc(text)}</b></div>`;
    if (Array.isArray(d.kind)) return `<label class="fv sel ${cls}"><span>${esc(d.label)}</span><select data-k="${k}">${opts(d.kind, v)}</select></label>`;
    return `<button type="button" class="fv ${cls}" data-k="${k}"><span>${esc(d.label)}</span><b>${text === "" ? "<i>Add</i>" : esc(text)}</b></button>`;
  }
  const other = (v, id) => CARS.find(x => x.id !== id && x.vin.v === v);
  function vinOk(v, id) { // asks before saving a VIN that looks wrong or is already on another car
    if (!v) return true;
    if (other(v, id)) return confirm(`Another car (${ymm(other(v, id))}) already has this VIN. Use it here too?`);
    return vinCheck(v) === "pass" || confirm(`${v} doesn't pass the VIN check, so a character is probably misread or missing. Save it anyway?`);
  }
  function editBox(btn, c) {
    const k = btn.dataset.k, d = K[k], id = c.id, was = String(d.get(c) ?? ""), el = document.createElement("label");
    el.className = btn.className + " on";
    el.innerHTML = `<span>${esc(d.label)}</span>` + (d.kind === "area" ? `<textarea rows="3"></textarea>` : `<input autocomplete="off"${d.kind === "date" ? ' type="date"' : /money|numeric/.test(d.kind) ? ' inputmode="decimal"' : d.label === "VIN" ? ' autocapitalize="characters" spellcheck="false"' : ""}>`);
    $("dlg").querySelectorAll(".fv.on").forEach(x => x.commit()); // a box left open is saved, never dropped
    if (!btn.isConnected) btn = $("dlg").querySelector(`button.fv[data-k="${k}"]`);
    btn.replaceWith(el);
    const input = el.lastElementChild; input.value = was; input.focus(); d.kind !== "date" && input.select();
    let over = false;
    const finish = () => { over = true; const now = CARS.find(x => x.id === id) || c; if (el.isConnected && cur?.id === id) { el.outerHTML = box(now, k, btn.className.replace(/\bfv\b/, "").trim()); typing() || redraw(now); } };
    const commit = async () => {
      if (over) return; over = true;
      const v = input.value.trim(); if (v === was) return finish();
      if (d.label === "VIN" && !vinOk(cleanVin(v), id)) { over = false; return setTimeout(() => input.focus()); }
      el.classList.add("busy");
      try { await d.save(id, v); finish(); toast("Saved"); } catch (e) { over = false; el.classList.remove("busy"); toast(why(e)); } // what was typed stays in the box
    };
    input.onblur = el.commit = commit;
    input.onkeydown = e => { e.stopPropagation(); if (e.key === "Escape") { e.preventDefault(); finish(); } else if (e.key === "Enter" && d.kind !== "area") { e.preventDefault(); commit(); } };
  }

  // Free US government VIN lookup (vPIC). Only the VIN is sent.
  async function lookup(vin) {
    const r = (await (await fetch(`https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/${vin}?format=json`)).json()).Results[0], t = r.DriveType || "";
    const make = /^(BMW|GMC|MINI|RAM)$/.test(r.Make) ? r.Make : r.Make.toLowerCase().replace(/(^|[\s-])\w/g, x => x.toUpperCase());
    return {"Year": r.ModelYear, "Make": make, "Model": r.Model, "Trim": r.Trim, "Body": r.BodyClass, "Drive": /AWD|All/i.test(t) ? "AWD" : /4WD|4x4|4-Wheel/i.test(t) ? "4WD" : /FWD|Front/i.test(t) ? "FWD" : /RWD|Rear/i.test(t) ? "RWD" : "",
      "Engine": [r.DisplacementL && (+r.DisplacementL).toFixed(1) + "L", r.EngineCylinders && (/^V/i.test(r.EngineConfiguration) ? "V" : "I") + r.EngineCylinders, r.Turbo === "Yes" && "turbo", r.EngineModel && `(${r.EngineModel})`].filter(Boolean).join(" "),
      "Transmission": [r.TransmissionSpeeds && r.TransmissionSpeeds + "-speed", r.TransmissionStyle].filter(Boolean).join(" ")};
  }

  // ---- hooks used by the page
  const ICO = {
    swap: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 5.5h11m-3-3 3 3-3 3M13.5 10.5h-11m3 3-3-3 3-3"/></svg>`,
    in: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 8h8.5m-3-3 3 3-3 3M11.5 3h2a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-2"/></svg>`,
    cam: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 5.2A1.2 1.2 0 0 1 3.2 4h1.6l.9-1.4h4.6l.9 1.4h1.6A1.2 1.2 0 0 1 14 5.2v6.6a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8z"/><circle cx="8" cy="8.4" r="2.3"/></svg>`,
    trash: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.2h11M6 4.2V2.8a.8.8 0 0 1 .8-.8h2.4a.8.8 0 0 1 .8.8v1.4M4 4.2l.6 8.8a1 1 0 0 0 1 .9h4.8a1 1 0 0 0 1-.9l.6-8.8"/></svg>`,
    dots: `<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><circle cx="3.2" cy="8" r="1.35"/><circle cx="8" cy="8" r="1.35"/><circle cx="12.8" cy="8" r="1.35"/></svg>`,
    edit: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.3 2.7a1.5 1.5 0 0 1 2.1 2.1L5.8 12.4 2.5 13.5l1.1-3.3z"/></svg>`,
    spot: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 14s4.5-3.8 4.5-7.5a4.5 4.5 0 1 0-9 0C3.5 10.2 8 14 8 14z"/><circle cx="8" cy="6.5" r="1.6"/></svg>`,
    check: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.3 6.4 11.7 13 4.8"/></svg>`,
    link: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.8 9.2a3 3 0 0 0 4.2 0l1.8-1.8a3 3 0 0 0-4.2-4.2L7.5 4.3M9.2 6.8a3 3 0 0 0-4.2 0L3.2 8.6a3 3 0 0 0 4.2 4.2l1.1-1.1"/></svg>`,
    wrench: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.4 2.4a3.3 3.3 0 0 0-4 4.2l-3.6 3.6a1.4 1.4 0 1 0 2 2l3.6-3.6a3.3 3.3 0 0 0 4.2-4l-1.9 1.9-2.2-2.2z"/></svg>`,
    print: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 6V2.5h7V6M4.5 11.5H3a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v3.5a1 1 0 0 1-1 1h-1.5M4.5 9.5h7v4h-7z"/></svg>`,
    layers: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2 2 5.2 8 8.4l6-3.2zM2 8.2l6 3.2 6-3.2M2 11.2l6 3.2 6-3.2"/></svg>`,
  };
  L.menuBtn = c => L.editor ? `<button type="button" class="cact-ico" data-cact="menu" data-cid="${esc(c.id)}" aria-haspopup="menu" aria-label="Actions for ${esc(ymm(c) || c.id)}" title="More actions">${ICO.dots}</button>` : "";
  L.cardBar = c => {
    if (!L.editor) return "";
    const isOwned = Boolean(c.sheet_match?.yard_id);
    const lcAct = isOwned && window.LC?.ready ? (window.LC.cardActionHTML?.(c) || "") : "";
    const primary = lcAct || (isOwned
      ? `<button type="button" class="cact-btn" data-cact="teardown" title="Open Teardown &amp; Parts" aria-label="Open Teardown &amp; Parts for ${esc(ymm(c) || c.id)}">${ICO.wrench}<span>Teardown &amp; Parts</span></button>`
      : `<button type="button" class="cact-btn pri" data-cact="move" title="Claim into Our Yard" aria-label="Claim into Our Yard for ${esc(ymm(c) || c.id)}">${ICO.in}<span>Move to Our Yard</span></button>`);
    return `<div class="cact-bar" data-cid="${esc(c.id)}">
      ${primary}
      <div class="cact-r">
        <button type="button" class="cact-ico" data-cact="photos" title="Photos (${c.photos.length})" aria-label="Manage photos for ${esc(ymm(c) || c.id)}">${ICO.cam}</button>
        <button type="button" class="cact-ico" data-cact="menu" aria-haspopup="menu" title="More actions" aria-label="More actions for ${esc(ymm(c) || c.id)}">${ICO.dots}</button>
      </div>
    </div>`;
  };

  async function moveYard(car, wantIn, allowUndo = true) {
    if (!car || !L.editor) return;
    const id = car.id;
    const liveCar = CARS.find(x => x.id === id) || car;
    if (wantIn === Boolean(liveCar.sheet_match?.yard_id)) return;
    try {
      let autoPriced = false;
      await saveData(id, d => {
        d.sheet_match = { ...(d.sheet_match || {}), yard_id: wantIn ? id : null, basis: wantIn ? "moved to Our Yard in app" : "moved to Other Yard in app" };
      });
      if (wantIn) {
        try {
          if (window.VAL?.ready && !window.VAL.hasValuation(id)) {
            const fam = await VAL.checkNewCarFamily(liveCar.decoded?.make, liveCar.decoded?.model, liveCar.decoded?.year || liveCar.decoded?.year_est, null);
            if (fam) {
              await sb.from("car_valuations").upsert({car_id: id, family_id: fam.family_id, curb_weight_tonnes: 1.5, recommended_path: "Dismantle"}, {onConflict: "car_id", ignoreDuplicates: true});
              await VAL.refresh();
              autoPriced = true;
            }
          }
          await sb.from("vehicle_lifecycle").upsert({car_id: id, lifecycle_stage: "in_yard"}, {onConflict: "car_id", ignoreDuplicates: true});
          if (window.LC) await LC.refresh();
        } catch {}
        load(CARS);
      } else if (window.LC) {
        LC.renderNav();
      }
      const name = ymm(liveCar) || id;
      const msg = wantIn ? `${name} → Our Yard${autoPriced ? " (auto-priced)" : ""}` : `${name} → Other Yard`;
      allowUndo ? toast(msg, "Undo", () => moveYard(CARS.find(x => x.id === id) || liveCar, !wantIn, false)) : toast(msg);
    } catch (e) {
      toast(why(e));
      cur && $("dlg").open && !$("lForm") && redraw(cur);
    }
  }

  let rmTarget = null;
  function confirmRemoveCar(car) {
    if (!car || !L.editor) return;
    rmTarget = CARS.find(x => x.id === car.id) || car;
    const dlg = $("lRmDlg");
    const isOwned = Boolean(rmTarget.sheet_match?.yard_id);
    $("lRmSub").innerHTML = `<b>${esc(ymm(rmTarget) || rmTarget.id)}</b> <span class="cm-tag">${esc(rmTarget.id)}</span> <span class="cm-tag">${isOwned ? "Our Yard" : "Other Yard"}</span>${rmTarget.vin?.v ? `<br><span class="mono" style="font-size:12px">${esc(rmTarget.vin.v)}</span>` : ""}<br><br>This hides the vehicle from the active catalogue. You can undo right away or restore it later.`;
    $("lRmGo").disabled = false;
    dlg.open || dlg.showModal();
  }

  let spotTarget = null; // { mode: "single", car } | { mode: "bulk", ids }
  function openSpotModal(target) {
    spotTarget = target;
    const dlg = $("lSpotDlg"), inp = $("lSpotIn"), clr = $("lSpotClr");
    if (target.mode === "single") {
      const c = CARS.find(x => x.id === target.car.id) || target.car;
      spotTarget = { mode: "single", car: c };
      $("lSpotSub").textContent = `${c.id} · ${ymm(c) || "Vehicle"}`;
      inp.value = c.yard_spot || "";
      clr.hidden = !c.yard_spot;
    } else {
      $("lSpotSub").textContent = `Set yard spot on ${target.ids.length} selected car${target.ids.length === 1 ? "" : "s"}`;
      inp.value = "";
      clr.hidden = true;
    }
    $("lSpotGo").disabled = false;
    dlg.open || dlg.showModal();
    setTimeout(() => { inp.focus(); inp.select(); }, 20);
  }

  async function copyCarLink(car) {
    const url = `${location.origin}${location.pathname}#car/${encodeURIComponent(car.id)}`;
    try {
      await navigator.clipboard.writeText(url);
      toast(`Link copied (${car.id})`);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = url; ta.style.cssText = "position:fixed;opacity:0"; document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy"); toast(`Link copied (${car.id})`); } catch { toast(url); }
      ta.remove();
    }
  }

  let menuCarId = null;
  function openCardMenu(car, anchor) {
    if (!car || !L.editor) return;
    const c = CARS.find(x => x.id === car.id) || car;
    const m = $("lCardMenu");
    if (m.matches(":popover-open") && menuCarId === c.id) { m.hidePopover(); menuCarId = null; return; }
    menuCarId = c.id;
    const isOwned = Boolean(c.sheet_match?.yard_id);
    const hasLc = Boolean(isOwned && window.LC?.ready);
    const pathShort = p => p === "Repair, then sell" ? "Repair" : p;
    m.innerHTML = `<div class="cm-hd">
        <b>${esc(ymm(c) || c.id)}</b>
        <small>${esc(c.id)} · ${isOwned ? "Our Yard" : "Other Yard"}${c.yard_spot ? " · Spot " + esc(c.yard_spot) : ""}</small>
      </div>
      <div class="cm-sec">
        <button type="button" class="cm-btn${isOwned ? "" : " pri"}" data-cm="move">${isOwned ? ICO.swap : ICO.in}<span>${isOwned ? "Move to Other Yard" : "Move to Our Yard"}</span></button>
      </div>
      <div class="cm-sep"></div>
      <div class="cm-sec">
        <div class="cm-lbl">Decision Path</div>
        <div class="cm-paths">${PATHS.map(p => `<button type="button" class="cm-pill" data-cm="path" data-v="${esc(p)}" aria-pressed="${p === c.row.path}">${esc(pathShort(p))}</button>`).join("")}</div>
      </div>
      ${hasLc ? `<div class="cm-sep"></div>
      <div class="cm-sec">
        <div class="cm-lbl">Yard Operations</div>
        <button type="button" class="cm-btn" data-cm="teardown">${ICO.wrench}<span>Dismantle &amp; Stock Parts</span></button>
        <button type="button" class="cm-btn" data-cm="manifest">${ICO.print}<span>Print Manifest / Pull Sheet</span></button>
        <button type="button" class="cm-btn" data-cm="lifecycle">${ICO.layers}<span>Open Teardown &amp; Parts</span></button>
      </div>` : ""}
      <div class="cm-sep"></div>
      <div class="cm-sec">
        <button type="button" class="cm-btn" data-cm="edit">${ICO.edit}<span>Edit Details &amp; Specs</span></button>
        <button type="button" class="cm-btn" data-cm="photos">${ICO.cam}<span>Add / Manage Photos</span><em>${c.photos.length}</em></button>
        <button type="button" class="cm-btn" data-cm="spot">${ICO.spot}<span>Set Yard Spot…</span>${c.yard_spot ? `<em>${esc(c.yard_spot)}</em>` : ""}</button>
        <button type="button" class="cm-btn" data-cm="clear" aria-pressed="${Boolean(c.row.cleared)}">${ICO.check}<span>Cleared to Sell</span><em class="${c.row.cleared ? "on" : ""}">${c.row.cleared ? "Yes" : "No"}</em></button>
        <button type="button" class="cm-btn" data-cm="copy">${ICO.link}<span>Copy Direct Link</span></button>
      </div>
      <div class="cm-sep"></div>
      <div class="cm-sec">
        <button type="button" class="cm-btn del" data-cm="remove">${ICO.trash}<span>Remove Car…</span></button>
      </div>`;
    m.matches(":popover-open") && m.hidePopover();
    m.showPopover();
    const r = anchor.getBoundingClientRect();
    const mw = m.offsetWidth || 256, mh = m.offsetHeight || 360;
    const left = Math.max(8, Math.min(r.right - mw, innerWidth - mw - 8));
    const below = r.bottom + 6;
    const top = below + mh <= innerHeight - 8 ? below : Math.max(8, Math.min(r.top - mh - 6, innerHeight - mh - 8));
    m.style.left = left + "px";
    m.style.top = top + "px";
  }

  function handleCardAction(btn) {
    if (!L.editor) return;
    const cid = btn.dataset.cid || btn.closest("[data-cid]")?.dataset.cid || btn.closest("[data-id]")?.dataset.id;
    const car = cid && CARS.find(x => x.id === cid);
    if (!car) return;
    const act = btn.dataset.cact;
    if (act === "move") {
      btn.disabled = true;
      moveYard(car, !car.sheet_match?.yard_id, true).finally(() => { if (btn.isConnected) btn.disabled = false; });
    } else if (act === "dismantle") {
      if (window.LC?.openWholeCarTeardown) window.LC.openWholeCarTeardown(car);
      else { tab = "Teardown & Parts"; open(car); }
    } else if (act === "view-parts" || act === "parts") {
      if (window.LC?.openWarehouseForCar) window.LC.openWarehouseForCar(car.id);
      else { tab = "Teardown & Parts"; open(car); }
    } else if (act === "teardown") {
      tab = "Teardown & Parts";
      open(car);
    } else if (act === "photos") {
      tab = "Photos & Damage";
      open(car);
    } else if (act === "remove") {
      confirmRemoveCar(car);
    } else if (act === "menu") {
      openCardMenu(car, btn);
    }
  }

  L.img = (f, size) => file.has(f) ? store(file.get(f)[size + "_path"]) : "";
  const asking = c => money?.get(c.id)?.asking;
  L.chips = c => {
    const lcSt = L.editor && window.LC?.ready && c.sheet_match?.yard_id ? window.LC.getStageInfo?.(c.id) : null;
    const stageChip = lcSt
      ? `<span class="lc-sbadge st-${esc(lcSt.id || "in_yard")}">${esc(lcSt.short || lcSt.label || "In Yard")}</span>`
      : (c.row.stage !== "In yard" ? `<span class="chip info">${esc(c.row.stage)}</span>` : "");
    return stageChip + (c.row.path ? `<span class="chip path">${esc(c.row.path)}</span>` : "") + (window.VAL ? VAL.chips(c) : "") + (c.row.cleared ? `<span class="chip good">Cleared to sell</span>` : "") + (asking(c) != null ? `<span class="chip info">Asking ${dollars(asking(c))}</span>` : "") + (c.yard_spot ? `<span class="chip">Spot ${esc(c.yard_spot)}</span>` : "");
  };
  L.match = c => (!$("fPath").value || ($("fPath").value === "none" ? !c.row.path : c.row.path === $("fPath").value))
    && (!$("fStage").value || ($("fStage").value === "cleared" ? c.row.cleared : c.row.stage === $("fStage").value))
    && (!window.LC?.matchStage || window.LC.matchStage(c));
  L.stats = () => { const n = f => CARS.filter(c => c.sheet_match.yard_id && f(c)).length; return [ // counts match what a tap shows: sheet cars only
    [n(() => true), "in the sheet", "fSheet=in"], [CARS.length, "all cars", "fSheet="], [n(c => !c.row.path), "to decide", "fPath=none"], ...PATHS.map(p => [n(c => c.row.path === p), p.toLowerCase(), "fPath=" + encodeURIComponent(p)]),
    [n(c => c.row.cleared), "cleared to sell", "fStage=cleared"], [n(c => c.need.around.length), "missing a side", "fPhoto=around"], [n(c => c.vin.check_digit !== "pass"), "VINs to read", "fVin=bad"]]; };
  const SHOT = [["Front", "front"], ["Back", "rear"], ["Left", "left"], ["Right", "right"], ["VIN", "vin"], ["Interior", "interior"], ["Dash", "airbag"], ["Engine", "engine"], ["Odo", "odometer"]];
  const types = v => Object.entries(TYPE).map(([k, t]) => `<option value="${k}"${k === v ? " selected" : ""}>${t}</option>`).join("");
  const TABS = ["Summary", "Teardown & Parts", "Photos & Damage", "Interchange", "History"];
  function normTab(t) {
    if (!t) return "Summary";
    const k = String(t).trim().toLowerCase();
    if (k === "summary" || k === "valuation" || k === "overview") return "Summary";
    if (k === "teardown & parts" || k === "teardown" || k === "lifecycle" || k === "parts") return "Teardown & Parts";
    if (k === "photos & damage" || k === "photos" || k === "damage" || k === "to do" || k === "todo") return "Photos & Damage";
    if (k === "interchange") return "Interchange";
    if (k === "history") return "History";
    return TABS.includes(t) ? t : "Summary";
  }
  L.setTab = t => { tab = normTab(t); };
  L.isAdding = () => Boolean($("lForm"));

  L.detail = c => {
    const ed = L.editor, r = c.row, ph = c.photos, i = list.indexOf(c), hasV = Boolean(ed && window.VAL?.hasValuation(c.id));
    const tabs = ed ? TABS : ["Summary", "Photos & Damage"];
    tab = normTab(tab);
    if (!tabs.includes(tab)) tab = "Summary";
    const n = {"Photos & Damage": ph.length || ""}, sec = (t, html) => `<section role="tabpanel" aria-label="${esc(t)}" data-tab="${esc(t)}"${t === tab ? "" : " hidden"}>${html}</section>`;
    const boxes = (names, cls) => names.map(x => box(c, F_AT[x], x === "VIN" ? "mono two" : cls)).join("");
    const isOwned = Boolean(c.sheet_match?.yard_id);
    const useLcStage = Boolean(ed && window.LC?.ready && isOwned);
    const lcSt = useLcStage ? window.LC?.getStageInfo?.(c.id) : null;
    const lcStId = lcSt?.id || lcSt?.stage || "in_yard";
    const lcStLabel = (typeof lcSt === "string" ? lcSt : (lcSt?.label || lcSt?.short)) || r.stage || "In Yard";
    const stageCtrl = useLcStage
      ? `<div class="fv wide lc-ovstage"><span>Lifecycle Stage</span><div class="lc-ovstage-row"><span class="lc-sbadge st-${esc(lcStId)}">${esc(lcStLabel)}</span><button type="button" class="ib" data-go="Teardown &amp; Parts" style="height:34px;font-size:12.5px">Open Teardown &amp; Parts &rarr;</button></div></div>`
      : `<label class="fv sel"><span>Stage</span><select id="lStage">${opts(STAGES, r.stage)}</select></label>`;
    const yardStatus = ed ? `<div class="box"><h3>Yard &amp; Status</h3>
        <div class="row" style="justify-content:space-between;margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid var(--line)">
          <span style="font-size:12.5px;font-weight:650;color:var(--mute)">Inventory Yard</span>
          <div class="seg2" id="lScope" role="group" aria-label="Inventory yard">
            <button type="button" data-sc="in" aria-pressed="${isOwned}">Our Owned</button>
            <button type="button" data-sc="out" aria-pressed="${!isOwned}">Other Yard</button>
          </div>
        </div>
        <div style="margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid var(--line)">
          <div style="font-size:12px;font-weight:650;color:var(--mute);margin-bottom:6px">Decision Path${r.path ? ` <span style="font-weight:500;color:var(--faint)">· tap active to clear</span>` : ""}</div>
          <div class="seg" id="lPath" role="group" aria-label="Decision path">${PATHS.map(p => `<button type="button" data-path="${esc(p)}" aria-pressed="${p === r.path}">${esc(p)}</button>`).join("")}</div>
        </div>
        <div class="fgrid">${stageCtrl}${boxes(GROUPS["In the yard"])}${money ? box(c, "m0") + box(c, "m4", "wide") : ""}</div>
        <label class="ck"><input type="checkbox" id="lClear"${r.cleared ? " checked" : ""}> Cleared to sell (paperwork done)</label></div>` : "";
    const vinFix = ed && c.vin.check_digit === "pass" ? `<button type="button" class="ib" id="lFill">Fill blanks from VIN</button>` : "";
    const snapshot = `<div class="split"><div>
        ${ph.length ? `<div class="viewer"><img class="big" id="big" alt=""><button class="nav prev" id="pPh" aria-label="Previous photo">&lsaquo;</button><button class="nav next" id="nPh" aria-label="Next photo">&rsaquo;</button><span class="cap" id="cap"></span><a class="open" id="openFull" target="_blank" rel="noopener">Full size</a></div>
        <div class="thumbs" id="thumbs">${ph.map((p, k) => `<button data-k="${k}" aria-label="${esc(TYPE[p.type] || p.type)}"><img loading="lazy" src="${img(p.file, "thumb")}" alt=""></button>`).join("")}</div>` : `<div class="nophoto">No photos yet${ed ? `<button type="button" class="ib pri" data-go="Photos &amp; Damage">Add photos</button>` : ""}</div>`}
        <div class="summary">${chips(c)}</div>${box(c, "n", "wide note1")}</div>
      <div>${yardStatus}${Object.entries(GROUPS).slice(0, ed ? 2 : 3).map(([g, names]) => { const h = boxes(names); return h && `<div class="box"><h3>${g}</h3><div class="fgrid">${h}</div>${g === "Vehicle" ? `<p class="hint">${esc(vinLine(c))}</p>${vinFix}` : ""}</div>`; }).join("")}
        <div class="box"><h3>Records</h3><div class="kv">${[["Inventory yard", isOwned ? "Our Owned" : "Other Yard"], ["Sell whole?", c.sell_whole], ["Specs from", c.spec.src ? `${c.spec.src} (${c.spec.conf})` : c.decoded.src], ["Last changed", new Date(r.updated_at).toLocaleString("en-CA", {dateStyle: "medium", timeStyle: "short"})]].filter(x => x[1]).map(([a, b]) => `<div><span>${a}</span>${esc(b)}</div>`).join("")}${c.gps ? `<div><span>Yard position</span><a href="https://maps.apple.com/?ll=${c.gps[0]},${c.gps[1]}&z=19" target="_blank" rel="noopener">Open in Maps</a></div>` : ""}</div></div>
        ${ed ? `<button type="button" class="ib del" id="lDrop">Remove this car</button>` : ""}</div></div>`;
    const valBlock = ed && window.VAL ? VAL.renderValuationTab(c) : "";
    const summary = hasV ? `${valBlock}${snapshot}` : `${snapshot}${valBlock}`;

    const teardownParts = ed && window.LC ? LC.renderCarTab(c) : "";

    const job = (t, on) => `<li><label class="ck"><input type="checkbox" data-job="${esc(t)}"${on ? " checked" : ""}${ed ? "" : " disabled"}><span>${esc(t)}</span></label></li>`;
    const photosDamage = `<div class="box addbar">${ed ? `<div class="row"><button type="button" class="ib pri" id="lCam">Take photo</button><button type="button" class="ib" id="lPick">Choose photos</button><label>Label as <select id="lType">${types(shootType)}</select></label></div>
        ${c.need.all.length ? `<p class="hint">Still to take. Tap one to open the camera:</p><div class="summary" id="lNeed">${c.need.all.map(x => `<button type="button" class="chip${c.need.around.includes(x) ? " bad" : ""}" data-t="${SHOT.find(([s]) => x.startsWith(s))?.[1] || "other"}">${esc(x)}</button>`).join("")}</div>` : ""}` : `<h3>Photos (${ph.length})</h3>${c.need.all.length ? `<div class="summary">${shots(c)}</div>` : ""}`}
        ${ed && ph.length ? `<p class="hint">Drag photos into the order you want (on a phone, drag the dots). The first one is the cover.</p>` : ""}
        <div class="tiles" id="lTiles" style="margin-top:10px">${ph.map((p, k) => `<figure data-f="${esc(p.file)}"><button type="button" class="pic" aria-label="Open photo ${k + 1}"><img loading="lazy" draggable="false" src="${img(p.file, "thumb")}" alt="">${p.file === hero(c) ? `<em>Cover</em>` : ""}</button>
          ${ed ? `<figcaption><button type="button" class="grip" aria-label="Move photo ${k + 1}. Use the arrow keys.">⠿</button><select aria-label="What photo ${k + 1} shows">${types(p.type)}</select><button type="button" class="x" aria-label="Remove photo ${k + 1}">&times;</button></figcaption>` : `<figcaption>${esc(TYPE[p.type] || p.type)}</figcaption>`}</figure>`).join("")}</div>
        ${ed && c.gone.length ? `<details class="parts" style="margin-top:12px"><summary>Removed photos <em>${c.gone.length}</em></summary><div class="tiles" id="lGone" style="margin-top:10px">${c.gone.map(p => `<figure><div class="pic"><img loading="lazy" src="${store(p.thumb_path)}" alt=""></div><figcaption><button type="button" class="ib" data-f="${esc(p.name)}">Put back</button></figcaption></figure>`).join("")}</div></details>` : ""}
        ${ed ? `<p class="hint">You can also drop picture files anywhere on this window. Weak signal? Shoot with the normal Camera app and use Choose photos later.</p>` : ""}</div>
      <div class="split dmg"><div class="box" style="text-align:center"><h3>Damage map</h3>${diagram(c.panels, 190)}<div class="legend"><span class="chip good">Good</span><span class="chip warn">Minor</span><span class="chip bad">Major</span><span class="chip">Not seen</span></div>${ed ? `<p class="hint">Tap a panel to jump to it.</p>` : ""}</div>
        <div><div class="box"><h3>Condition</h3><div class="fgrid">${["Main damage", "Other damage", "Airbags"].map(x => box(c, F_AT[x])).join("")}${box(c, F_AT["What's wrong with it"], "wide")}</div></div>
        <div class="box"><h3>Panels</h3>${PANELS.map((k, j) => ed ? `<div class="prow" data-grade="${esc(K["g" + j].get(c))}">${box(c, "g" + j)}${box(c, "t" + j)}</div>` : `<div class="prow ro"><span>${esc(k)}</span><span><span class="st ${GRADE[K["g" + j].get(c)] || "na"}">${esc(K["g" + j].get(c))}</span> <span class="pnote">${esc(c.panels[k]?.note)}</span></span></div>`).join("")}
        ${(c.extra_damage || []).map(x => `<div class="prow ro"><span>${esc(x.part)}</span><span><span class="st bad">${esc(x.grade)}</span> <span class="pnote">${esc(x.note)}</span></span></div>`).join("")}</div></div></div>
      <div class="box"><h3>Yard To-Do Checklist${c.ask.length ? ` <small>${c.ask.length} open</small>` : ""}</h3><ul class="jobs" id="lJobs">${c.ask.map(t => job(t)).join("") || "<li class='hint'>Nothing left to do.</li>"}${(c.ask_done || []).map(t => job(t, true)).join("")}</ul>${ed ? `<form class="row" id="lTaskF"><input id="lTask" placeholder="Add a job, like: check for a catalytic converter" aria-label="New job" autocomplete="off"><button class="ib pri">Add</button></form>` : ""}</div>`;

    const interchange = ed && window.VAL ? VAL.renderInterchangeTab(c) : "";
    const history = `<div class="box"><h3>What changed</h3><div id="lHist" class="hint">Loading…</div></div>`;
    return `<div class="dh"><button class="ib" id="pCar" aria-label="Previous car" ${i <= 0 ? "disabled" : ""}>&larr;</button>
        <h2 id="dTitle">${esc(ymm(c) || "New car")} <small>${esc(c.decoded.trim || "")}</small></h2>
        <button class="ib" id="nCar" aria-label="Next car" ${i < 0 || i >= list.length - 1 ? "disabled" : ""}>&rarr;</button><button class="ib" id="dClose">Close</button></div>
      <div class="tabs" role="tablist">${tabs.map(t => `<button type="button" role="tab" aria-selected="${t === tab}" data-go="${esc(t)}">${esc(t)}${n[t] ? ` <em>${n[t]}</em>` : ""}</button>`).join("")}</div>
      <div class="db live">${sec("Summary", summary)}${ed ? sec("Teardown & Parts", teardownParts) : ""}${sec("Photos & Damage", photosDamage)}${ed ? sec("Interchange", interchange) : ""}${ed ? sec("History", history) : ""}</div>`;
  };
  const vinLine = c => !c.vin.v ? "VIN not read yet." : c.vin.check_digit === "pass" ? "VIN passes the check." : c.vin.check_digit === "fail" ? "This VIN fails the check: one character is probably wrong." : "This VIN is only partly confirmed.";
  function go(t) {
    t = normTab(t);
    const d = $("dlg"); d.querySelectorAll(".fv.on").forEach(x => x.commit()); tab = t;
    d.querySelectorAll("[data-tab]").forEach(s => s.hidden = s.dataset.tab !== t);
    d.querySelectorAll("[role=tab]").forEach(b => b.setAttribute("aria-selected", b.dataset.go === t));
    d.querySelector("[role=tab][aria-selected=true]")?.scrollIntoView({block: "nearest", inline: "nearest"});
    d.querySelector(".db").scrollTop = 0;
    if (t === "History") history_(cur);
  }

  L.bind = c => {
    const dlg = $("dlg"), id = c.id, q = s => dlg.querySelector(s);
    dlg.querySelectorAll("[data-go]").forEach(b => b.onclick = () => go(b.dataset.go));
    if (q(".tabs")) q(".tabs").onkeydown = e => { const bs = [...q(".tabs").children], i = bs.indexOf(document.activeElement), n = bs[i + (e.key === "ArrowRight") - (e.key === "ArrowLeft")]; e.stopPropagation(); if (n && n !== bs[i]) { n.focus(); go(n.dataset.go); } };
    if (tab === "History") history_(c);
    if ($("big") && q(".viewer")) {
      const mark = () => { if ($("big")) $("big").dataset.f = cur.photos[pi]?.file; }; mark(); $("big").addEventListener("load", mark);
      let x0; q(".viewer").ontouchstart = e => x0 = e.touches.length === 1 ? e.touches[0].clientX : null;
      q(".viewer").ontouchend = e => { const dx = x0 == null ? 0 : e.changedTouches[0].clientX - x0; if (Math.abs(dx) > 45) showPhoto(pi + (dx < 0 ? 1 : -1)); };
    }
    if ($("lTiles")) $("lTiles").onclick = e => {
      const f = e.target.closest("figure"); if (!f) return;
      if (e.target.closest(".x")) return dropPhoto(f.dataset.f);
      if (e.target.closest(".pic") && !dragged) { go("Summary"); showPhoto(cur.photos.findIndex(p => p.file === f.dataset.f)); $("big")?.scrollIntoView({block: "nearest", behavior: "smooth"}); }
    };
    dlg.ondragover = dlg.ondrop = null;
    if (!L.editor) return;
    dlg.ondragover = e => e.dataTransfer.types.includes("Files") && e.preventDefault();
    dlg.ondrop = e => { if ($("lForm") || !e.dataTransfer.files.length) return; e.preventDefault(); add(id, shootType, e.dataTransfer.files); };
    if (q(".db")) {
      q(".db").onclick = e => { const b = e.target.closest("button.fv"); b && editBox(b, CARS.find(x => x.id === id) || c); };
      q(".db").onchange = e => { const k = e.target.dataset.k; if (k && e.target.tagName === "SELECT") Promise.resolve(K[k].save(id, e.target.value)).then(() => toast("Saved"), err => { toast(why(err)); redraw(cur); }); };
    }
    if ($("lScope")) $("lScope").onclick = e => {
      const b = e.target.closest("button[data-sc]"); if (!b) return;
      moveYard(c, b.dataset.sc === "in", true);
    };
    if ($("lPath")) $("lPath").onclick = e => { const b = e.target.closest("button"); if (!b) return; const v = b.dataset.path || b.textContent; quick(id, {path: v === c.row.path ? null : v}, v === c.row.path ? "Path cleared" : `Path: ${v}`); };
    if ($("lStage")) $("lStage").onchange = e => quick(id, {stage: e.target.value});
    if ($("lClear")) $("lClear").onchange = e => quick(id, {cleared: e.target.checked});
    if ($("lDrop")) $("lDrop").onclick = () => confirmRemoveCar(c);
    if ($("lFill")) $("lFill").onclick = async e => {
      e.target.disabled = true;
      try {
        const got = await lookup(c.vin.v), blank = Object.entries(got).filter(([k, v]) => v && !K[F_AT[k]].get(c));
        if (!blank.length) { e.target.disabled = false; return toast("Nothing to fill in: everything the VIN tells us is already here."); }
        await saveData(id, d => blank.forEach(([k, v]) => FIELDS[F_AT[k].slice(1)][2](d, v))); toast(`Filled in ${blank.map(x => x[0].toLowerCase()).join(", ")}`);
      } catch (err) { e.target.disabled = false; toast(why(err)); }
    };
    // photos
    const shoot = (input, t) => { shootType = t || ($("lType")?.value || shootType); if ($("lType")) $("lType").value = shootType; const i = $(input); if (!i) return; i.value = ""; i.onchange = () => add(id, shootType, i.files); i.click(); };
    if ($("lType")) $("lType").onchange = e => shootType = e.target.value;
    if ($("lCam")) $("lCam").onclick = () => shoot("lCamIn");
    if ($("lPick")) $("lPick").onclick = () => shoot("lPickIn");
    if ($("lNeed")) $("lNeed").onclick = e => { const b = e.target.closest("button"); b && shoot("lCamIn", b.dataset.t); };
    if ($("lGone")) $("lGone").onclick = e => { const b = e.target.closest("button"); b && setPhoto(b.dataset.f, {removed_at: null}, "Photo is back"); };
    if ($("lTiles")) {
      $("lTiles").onchange = e => { e.stopPropagation(); const fig = e.target.closest("figure"); fig && setPhoto(fig.dataset.f, {type: e.target.value}, "Saved"); };
      sorter($("lTiles"), names => setOrder(id, names, "Order saved"));
    }
    // jobs
    if ($("lJobs")) $("lJobs").onchange = e => { const t = e.target.dataset.job, on = e.target.checked; saveData(id, d => { const from = on ? "ask" : "ask_done", to = on ? "ask_done" : "ask"; d[from] = (d[from] || []).filter(x => x !== t); d[to] = [...(d[to] || []).filter(x => x !== t), t]; }).then(() => toast(on ? "Done" : "Back on the list"), err => { toast(why(err)); redraw(cur); }); };
    if ($("lTaskF")) $("lTaskF").onsubmit = e => { e.preventDefault(); const t = $("lTask")?.value.trim(); if (!t) return; $("lTask").blur(); saveData(id, d => d.ask = [...(d.ask || []).filter(x => x !== t), t]).then(() => { toast("Job added"); $("lTask")?.focus(); }, err => toast(why(err))); };
    if (q(".dmg svg")) q(".dmg svg").onclick = e => { const k = e.target.dataset.panel, s = k && q(`[data-k="g${PANELS.indexOf(k)}"]`); if (s) { s.scrollIntoView({block: "center", behavior: "smooth"}); s.focus({preventScroll: true}); } };
    window.VAL && VAL.bind(c, dlg);
    window.LC && LC.bindCarTab(c, dlg);
  };

  // Drag to reorder. Mouse: grab the picture. Touch: grab the dots, so the page still scrolls. Keyboard: arrow keys on the dots.
  let dragged = false;
  function sorter(el, drop) {
    const names = () => [...el.children].map(f => f.dataset.f), db = el.closest(".db");
    el.onpointerdown = e => {
      const f = e.target.closest("figure"), grip = e.target.closest(".grip"); dragged = false;
      if (!f || e.button || !grip && (e.pointerType !== "mouse" || !e.target.closest(".pic"))) return;
      const x0 = e.clientX, y0 = e.clientY, start = names(), home = f.nextSibling; let on = false;
      const move = ev => {
        if (ev.pointerId !== e.pointerId) return;
        if (!on && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
        if (!on) { on = dragged = true; f.classList.add("drag"); }
        const r = db.getBoundingClientRect(); if (ev.clientY < r.top + 60) db.scrollTop -= 14; else if (ev.clientY > r.bottom - 60) db.scrollTop += 14;
        const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest("#lTiles > figure");
        if (over && over !== f) { const all = [...el.children]; all.indexOf(over) > all.indexOf(f) ? over.after(f) : over.before(f); }
      };
      const end = ev => {
        if (ev.pointerId !== e.pointerId) return;
        removeEventListener("pointermove", move); removeEventListener("pointerup", end); removeEventListener("pointercancel", end); f.classList.remove("drag");
        if (ev.type === "pointercancel") return el.insertBefore(f, home);
        if (on && names().join() !== start.join()) drop(names());
        setTimeout(() => dragged = false);
      };
      addEventListener("pointermove", move); addEventListener("pointerup", end); addEventListener("pointercancel", end);
    };
    let wait;
    el.onkeydown = e => {
      const f = e.target.closest(".grip") && e.target.closest("figure"), d = {ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1}[e.key]; if (!f || !d) return;
      e.preventDefault(); e.stopPropagation();
      const to = d < 0 ? f.previousElementSibling : f.nextElementSibling; if (!to) return;
      d < 0 ? to.before(f) : to.after(f); e.target.focus(); clearTimeout(wait); wait = setTimeout(() => drop(names()), 900);
    };
  }

  // ---- history: each record is the car before a change, so compare neighbours to see what changed
  async function history_(c) {
    const el = $("lHist"); if (!el) return;
    try {
      const rows = must(await sb.rpc("car_history", {car: c.id})); if (!el.isConnected) return;
      const read = {
        cars: r => ({...Object.fromEntries(Object.entries(K).filter(([k]) => /^[fgt]/.test(k)).map(([k, d]) => [k[0] === "t" ? `${PANELS[k.slice(1)]} note` : d.label, show(d, d.get({...structuredClone(r.data), panels: r.data.panels || {}}))])), "Path": r.path, "Stage": r.stage, "Cleared to sell": r.cleared ? "Yes" : "No", "Notes": r.notes, "Photo order": (r.data.order || []).join(), "Jobs": (r.data.ask || []).join("; "), "Removed": r.removed_at ? "Yes" : "No"}),
        photos: r => ({[`Photo ${TYPE[r.type] || r.type}`]: r.removed_at ? "not shown" : "in the catalogue", "Photo label": TYPE[r.type] || r.type}),
        car_money: r => Object.fromEntries(MONEY.map(([l, col, kind = "money"]) => [l, show({kind}, r[col])]))};
      const now = {cars: c.row, car_money: money?.get(c.id)}, names = Object.fromEntries(c.row.photos.map(p => [p.name, p])), out = [];
      rows.forEach((h, i) => {
        const same = x => x.tbl === h.tbl && (h.tbl !== "photos" || x.old.name === h.old.name), later = rows.slice(0, i).findLast(same)?.old || (h.tbl === "photos" ? names[h.old.name] : now[h.tbl]); if (!later) return;
        const a = read[h.tbl](h.old), b = read[h.tbl](later), diff = Object.keys(b).filter(k => (a[k] ?? "") !== (b[k] ?? ""));
        const line = k => k === "Photo order" ? "Photos put in a new order" : k === "Jobs" ? "Job list changed" : `${esc(k)}: <s>${esc(a[k] || "blank")}</s> → <b>${esc(b[k] || "blank")}</b>`;
        if (diff.length) out.push(`<li><span>${esc(new Date(h.at).toLocaleString("en-CA", {dateStyle: "medium", timeStyle: "short"}))} · ${esc(h.who || "Supabase")}</span>${diff.map(line).join("<br>")}</li>`);
      });
      el.className = ""; el.innerHTML = out.length ? `<ul class="hist">${out.join("")}</ul>` : `<p class="hint">No changes yet. Every edit from now on shows up here with who made it.</p>`;
    } catch (e) { if (el.isConnected) el.textContent = /find the function|schema cache/i.test(e.message) ? "Run setup6_phase1_yard_os.sql in Supabase to see the history here." : why(e); }
  }

  // ---- add a car
  const FIRST = ["VIN", "Year", "Make", "Model", "Trim", "Colour", "Plate", "Yard spot"];
  function addCar() {
    const dlg = $("dlg"), nextId = () => "NS-" + (Math.max(106, ...CARS.map(x => +(x.id.match(/^NS-(\d+)$/) || [])[1] || 0)) + 1); // hidden key: links photos, prices and history
    let yardScope = "in"; // default: Our Owned (user can toggle to Other Yard)
    let matchedFam = null;
    dlg.innerHTML = `<div class="dh"><h2 id="dTitle">Add a car</h2><button class="ib" id="dClose">Cancel</button></div>
      <form class="db live" id="lForm"><div class="box">
        <div style="margin-bottom:14px;padding-bottom:12px;border-bottom:1px solid var(--line)">
          <div style="font-size:12.5px;font-weight:700;color:var(--mute);margin-bottom:6px;text-transform:uppercase;letter-spacing:.04em">Which yard does this car belong to?</div>
          <div class="seg2" id="lAddScope" role="group" aria-label="Add to yard" style="width:100%;display:grid;grid-template-columns:1fr 1fr">
            <button type="button" data-sc="in" aria-pressed="true" style="height:40px;font-weight:650">Our Owned (Our Yard)</button>
            <button type="button" data-sc="out" aria-pressed="false" style="height:40px;font-weight:650">Other Yard (Background)</button>
          </div>
        </div>
        <div class="form">
        ${FIRST.map(l => `<label>${l}<input name="${F_AT[l]}" autocomplete="off"${l === "VIN" ? ' autocapitalize="characters" spellcheck="false"' : ""}></label>`).join("")}</div>
        <p class="hint" id="lVin">Type the VIN and the year, make, model and engine fill themselves in. Everything else can be added after.</p></div>
        <div class="savebar"><button class="ib pri">Save and add photos</button><p class="err" id="lErr" role="alert"></p></div></form>`;
    if (!dlg.open) dlg.showModal();
    const form = $("lForm"), vin = form.elements[F_AT.VIN], err = $("lErr"); let got = {}, asked; dirty = false;
    $("lAddScope").onclick = e => {
      const b = e.target.closest("button[data-sc]"); if (!b) return;
      yardScope = b.dataset.sc;
      $("lAddScope").querySelectorAll("button").forEach(x => x.setAttribute("aria-pressed", String(x.dataset.sc === yardScope)));
    };
    form.oninput = () => dirty = true; $("dClose").onclick = () => leave() && dlg.close();
    vin.oninput = async () => {
      const v = cleanVin(vin.value); if (v.length !== 17 || v === asked) return; asked = v; matchedFam = null;
      if (vinCheck(v) !== "pass") return $("lVin").textContent = "That VIN doesn't pass the check. Look again at 8/B, 5/S, 0/D and 1/I.";
      if (other(v)) return $("lVin").textContent = `Careful: another car (${ymm(other(v))}) already has this VIN.`;
      $("lVin").textContent = "Looking up the VIN…";
      try {
        const r = await lookup(v); if (asked !== v || !form.isConnected) return; got = r;
        for (const l of FIRST) if (got[l] && !form.elements[F_AT[l]].value) form.elements[F_AT[l]].value = got[l];
        let msg = `VIN passes: ${[got.Year, got.Make, got.Model, got.Engine].filter(Boolean).join(" ")}`;
        const fam = window.VAL && await VAL.checkNewCarFamily(got.Make, got.Model, got.Year, null);
        if (fam) { matchedFam = fam; msg += ` · Matches priced family “${fam.label}” (${fam.benchmarked_parts} live Car-Part comps — will auto-link)!`; }
        $("lVin").textContent = msg;
      }
      catch { asked = ""; $("lVin").textContent = "VIN passes, but the lookup didn't answer. Fill in the rest by hand."; }
    };
    form.onsubmit = async e => {
      e.preventDefault();
      const now = Object.fromEntries(new FormData(form)), btn = form.querySelector(".savebar button"), id = nextId(), v = cleanVin(now[F_AT.VIN]);
      if (!vinOk(v, id)) return;
      const data = blankCar(id);
      data.sheet_match = { yard_id: yardScope === "in" ? id : null, basis: yardScope === "in" ? "added to Our Yard in app" : "added to Other Yard in app" };
      if (v === asked) ["Engine", "Transmission", "Drive", "Body"].forEach(l => got[l] && FIELDS[F_AT[l].slice(1)][2](data, got[l])); // details the VIN gave that the short form doesn't show
      FIRST.forEach(l => now[F_AT[l]].trim() && FIELDS[F_AT[l].slice(1)][2](data, now[F_AT[l]].trim()));
      btn.disabled = true; err.textContent = "";
      try {
        const {error} = await sb.from("cars").insert({id, data});
        if (error) throw error.code === "23505" ? new Error("Someone added a car at the same moment. Press save again.") : error;
        if (yardScope === "in") {
          try {
            if (matchedFam) {
              await sb.from("car_valuations").upsert({car_id: id, family_id: matchedFam.family_id, curb_weight_tonnes: 1.5, recommended_path: "Dismantle"}, {onConflict: "car_id"});
              if (window.VAL) await VAL.refresh();
            }
            await sb.from("vehicle_lifecycle").upsert({car_id: id, lifecycle_stage: "in_yard"}, {onConflict: "car_id"});
            if (window.LC) await LC.refresh();
          } catch {}
        }
        const car = toCar(await getRow(id)); dirty = false;
        if (yardScope === "out" && $("fSheet").value === "in") $("fSheet").value = "out";
        else if (yardScope === "in" && $("fSheet").value === "out") $("fSheet").value = "in";
        put(car); tab = "Photos & Damage"; open(car);
        toast(yardScope === "in" ? (matchedFam ? "Added to Our Yard + auto-priced! Now take photos." : "Added to Our Yard. Now take its photos.") : "Added to Other Yard. Now take its photos.");
      } catch (e) { btn.disabled = false; err.textContent = why(e); }
    };
  }
  const leave = () => !dirty || confirm("Leave without saving this car?") ? (dirty = false, true) : false;

  // ---- table view and changing many cars at once
  const SORTS = {"Vehicle": c => [c.decoded.make, model(c)].join(" ").toLowerCase(), "Path": c => c.row.path || "~", "Est. Net": c => -(window.VAL?.sortScore(c) ?? -1), "Stage": c => STAGES.indexOf(c.row.stage), "Spot": c => c.yard_spot || "~", "Asking": c => -(asking(c) ?? -1), "Good parts": c => -goodN(c), "To shoot": c => -c.need.all.length, "Changed": c => -new Date(c.row.updated_at)};
  L.table = () => {
    if (view !== "table") return "";
    const pick = (cls, o, v, none) => L.editor ? `<select class="${cls}" aria-label="${cls === "tPath" ? "Path" : "Stage"}">${none ? `<option value="">Not decided</option>` : ""}${opts(o, v)}</select>` : esc(v || "Not decided");
    if (L.editor && window.VAL?.ready) return VAL.renderTable(list, pick, PATHS, STAGES, money, asking);
    if (sortBy) { const k = SORTS[sortBy.col]; list.sort((a, b) => { const x = k(a), y = k(b); return (x < y ? -1 : x > y ? 1 : 0) * sortBy.dir; }); }
    const heads = Object.keys(SORTS).filter(h => (h !== "Asking" || money) && h !== "Est. Net");
    const stageCell = c => {
      if (L.editor && window.LC?.ready && c.sheet_match?.yard_id) {
        const st = window.LC.getStageInfo?.(c.id);
        return `<span class="lc-sbadge st-${esc(st?.id || "in_yard")}" title="Managed in Lifecycle">${esc(st?.short || st?.label || c.row.stage)}</span>`;
      }
      return pick("tStage", STAGES, c.row.stage);
    };
    return `<div class="twrap"><table class="inv"><thead><tr><th></th>${heads.map(h => `<th aria-sort="${sortBy?.col === h ? (sortBy.dir > 0 ? "ascending" : "descending") : "none"}"><button type="button" data-sort="${h}">${h}</button></th>`).join("")}</tr></thead><tbody>${list.map(c => `<tr data-id="${esc(c.id)}"><td class="tp">${hero(c) ? `<img loading="lazy" src="${img(hero(c), "thumb")}" alt="">` : ""}</td>
      <td><button type="button" class="tid">${esc(ymm(c))}</button><small>${esc([c.colour, c.plate, c.vin.v].filter(Boolean).join(" · "))}</small></td><td><div class="val-decrow">${pick("tPath", PATHS, c.row.path, true)}${L.menuBtn(c)}</div></td><td>${stageCell(c)}</td><td>${esc(c.yard_spot)}</td>${money ? `<td>${asking(c) != null ? dollars(asking(c)) : ""}</td>` : ""}<td>${goodN(c)} of ${c.parts.length}</td><td>${c.need.all.length || "Done"}</td><td>${esc(new Date(c.row.updated_at).toLocaleDateString("en-CA", {month: "short", day: "numeric"}))}</td></tr>`).join("")}</tbody></table></div>`;
  };
  const MORE_F = ["fMake", "fDmg", "fVin", "fPhoto", "fBatch", "fPath", "fStage"];
  function updateMoreF() {
    const btn = $("lMoreF"), bar = document.querySelector(".bar");
    if (!btn) return;
    const cnt = MORE_F.filter(id => $(id)?.value).length;
    const isOpen = Boolean(bar?.classList.contains("more-open") || document.body.classList.contains("allf"));
    btn.setAttribute("aria-expanded", String(isOpen));
    btn.classList.toggle("set", cnt > 0);
    btn.textContent = isOpen
      ? (cnt ? `Hide filters (${cnt})` : "Hide filters")
      : (cnt ? `More filters (${cnt})` : "More filters");
  }
  L.after = () => {
    window.VAL && VAL.renderHeader();
    window.LC && LC.renderNav();
    updateMoreF();
    grid.classList.toggle("picking", !!picked);
    grid.querySelectorAll("[data-id]").forEach(el => el.classList.toggle("picked", !!picked?.has(el.dataset.id)));
    $("lBulk").hidden = !picked; if (picked) $("lN").textContent = picked.size ? `${picked.size} selected` : "Tap the cars you want";
    $("lBulk").querySelectorAll("select,.need1").forEach(x => x.disabled = !picked?.size);
  };
  const setPicked = p => { picked = p; $("lSel").setAttribute("aria-pressed", !!p); L.after(); };
  async function bulk(patch, what, onlyIds, skipConfirm) {
    const ids = onlyIds ? [...onlyIds] : [...picked], bad = []; let n = 0;
    if (!ids.length) return;
    if (!skipConfirm && ids.length > 1 && !confirm(`${what} on ${ids.length} cars?`)) return;
    toast(`Changing ${ids.length} cars…`, 0, 0, true);
    const got = new Map(), todo = [...ids];
    await Promise.all(Array.from({length: 4}, async () => { for (let id; id = todo.shift();) { try { got.set(id, await save(id, patch, true)); n++; } catch (e) { bad.push(id); } } }));
    load(CARS.map(c => got.get(c.id) || c));
    setPicked(bad.length ? new Set(bad) : new Set()); toast(bad.length ? `${n} changed. Didn't work for ${bad.join(", ")}: they're still selected, try again.` : `${n} car${n === 1 ? "" : "s"} changed`);
  }

  // ---- export
  function saveFile(name, text, type) { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], {type})); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }
  const cell = v => { v = String(v ?? ""); if (/^[\s\t\r\n]*[=+\-@]|^[\t\r]/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"`; }; // ' stops a spreadsheet running text as a formula
  const COLS = () => [["Path", c => c.row.path], ["Stage", c => c.row.stage], ["Cleared to sell", c => c.row.cleared ? "Yes" : "No"], ["In sheet", c => c.sheet_match.yard_id ? "Yes" : "No"],
    ...FIELDS.map(([l, get]) => [l, get]), ["VIN check", c => c.vin.check_digit], ["Sell whole?", c => c.sell_whole], ["Parts likely good", goodN], ["Photos", c => c.photos.length], ["Photos still to take", c => c.need.all.join("; ")], ["Jobs", c => c.ask.join("; ")], ["Notes", c => c.row.notes],
    ...(money ? MONEY.map(([l, col]) => [l, c => money.get(c.id)?.[col]]) : []), ["Last changed", c => c.row.updated_at]];
  L.csv = cars => { const cols = COLS(); return "\uFEFF" + [cols.map(([h]) => cell(h)).join(","), ...cars.map(c => cols.map(([, f]) => cell(f(c))).join(","))].join("\r\n"); };
  const today = () => new Date().toLocaleDateString("en-CA");
  async function backup() {
    try { const cars = must(await sb.from("cars").select("*,photos(*)").order("id").limit(1000)); saveFile(`catalogue-backup-${today()}.json`, JSON.stringify({cars, money: money && [...money.values()]}), "application/json"); toast("Backup saved: every car and its details, not the picture files"); } catch (e) { toast(why(e)); }
  }

  // ---- one-time move from the old catalogue. Safe to stop and press again: finished photos and cars are skipped.
  let stop = false;
  async function move(limit) {
    const say = t => $("mSay").textContent = t; stop = false;
    $("mTry").disabled = $("mAll").disabled = true;
    const lock = await navigator.wakeLock?.request("screen").catch(() => null);
    try {
      const old = JSON.parse((await (await fetch("../data.js")).text()).replace(/^[^=]*=/, "").replace(/;\s*$/, ""));
      const have = new Map(must(await sb.from("cars").select("id,photos(name)").limit(1000)).map(r => [r.id, new Set(r.photos.map(p => p.name))]));
      const todo = old.filter(c => !have.has(c.id) || c.photos.some(p => !have.get(c.id).has(p.file))).slice(0, limit), total = todo.reduce((n, c) => n + c.photos.length, 0);
      let n = 0, bad = []; $("mBar").max = total || 1;
      for (const c of todo) {
        if (stop) break;
        const {photos, parts, id, ...data} = c, got = have.get(id) || new Set(), rows = [], left = photos.map((p, i) => [p, i]).filter(([p]) => !got.has(p.file));
        n += photos.length - left.length;
        await Promise.all(Array.from({length: 6}, async () => {
          for (let x; !stop && (x = left.shift());) {
            const [p, i] = x, key = p.file.replace(/[^\w-]/g, "_"), row = {name: p.file, car_id: id, type: p.type, seq: i, added: false, full_path: `old/${key}.jpg`, thumb_path: `old/${key}-s.jpg`};
            try { for (const [size, path] of [["full", row.full_path], ["thumb", row.thumb_path]]) { const r = await fetch(`../img/${size}/${encodeURIComponent(p.file)}.jpg`); if (!r.ok) throw new Error(`${p.file} not found`); await upload(path, await r.blob()); } rows.push(row); } catch (e) { bad.push(`${id}: ${why(e)}`); }
            $("mBar").value = ++n; say(`${n} of ${total} photos · ${id}`);
          }
        }));
        must(await sb.from("cars").upsert({id, data: {...data, moved: photos.length}}, {onConflict: "id", ignoreDuplicates: true}));
        if (rows.length) must(await sb.from("photos").upsert(rows, {onConflict: "name", ignoreDuplicates: true}));
      }
      say(bad.length ? `${bad.length} photos didn't make it (${bad[0]}). Press the button again.` : stop ? "Stopped. Press the button to carry on." : `Done: ${todo.length} cars moved.`);
      await refresh();
    } catch (e) { say(why(e) + " Press the button again to carry on."); }
    lock?.release(); $("mTry").disabled = $("mAll").disabled = false;
  }

  // ---- page furniture and sign-in
  function setUser(session, ok) {
    L.editor = !!ok;
    $("lIn").hidden = !!session; $("lOut").hidden = !session;
    for (const id of ["lAdd", "lBack", "lSel", "lViewKanban"]) if ($(id)) $(id).hidden = !ok;
    if (!ok && view === "kanban") view = "cards";
    document.querySelectorAll("#lView button").forEach(b => b.setAttribute("aria-pressed", b.dataset.v === view));
    if (session && !ok) toast(`${session.user.email} is signed in but isn't set up as an editor.`);
  }
  function setView(v) {
    if (v === "kanban" && !L.editor) v = "cards";
    if (!["cards", "table", "kanban"].includes(v)) v = "cards";
    view = localStorage.view = v;
    document.querySelectorAll("#lView button").forEach(b => b.setAttribute("aria-pressed", b.dataset.v === v));
    render();
  }
  L.start = async () => {
    document.title = "Excel Auto Salvage · Live catalogue"; document.body.classList.add("is-live");
    document.querySelector(".tag").textContent = "Halifax, NS · Salvage & Parts";
    document.querySelector(".lede")?.remove();
    document.querySelector(".links").className = "lbtns";
    document.querySelector(".lbtns").innerHTML = `<button class="ib pri" id="lAdd" hidden>+ Add car</button><button class="ib" id="lIn" hidden>Sign in to edit</button><button class="ib" id="lMove" hidden>Move the old catalogue in</button>
      <button class="ib" id="lMenuB" popovertarget="lMenu" aria-label="More">More</button><div id="lMenu" popover><button id="lCsv">Export CSV</button><button id="lBack" hidden>Download a backup</button><button id="lOut" hidden>Sign out</button></div>`;
    $("lMenuB").addEventListener("click", () => { const r = $("lMenuB").getBoundingClientRect(); $("lMenu").style.top = r.bottom + 6 + "px"; $("lMenu").style.right = Math.max(8, innerWidth - r.right) + "px"; });
    $("lMenu").onclick = () => $("lMenu").hidePopover();
    $("lAdd").onclick = addCar; $("lBack").onclick = backup;
    $("lCsv").onclick = () => { saveFile(`catalogue-${today()}.csv`, L.csv(list), "text/csv"); toast(`${list.length} cars exported${list.length < CARS.length ? " (the ones showing with your filters)" : ""}`); };
    $("lMove").onclick = () => $("move").showModal(); $("mTry").onclick = () => move(3); $("mAll").onclick = () => move(Infinity); $("mStop").onclick = () => { stop = true; $("move").close(); };
    $("lIn").onclick = () => $("auth").showModal(); $("aNo").onclick = () => $("auth").close();
    $("lOut").onclick = async () => { await sb.auth.signOut({scope: "local"}); location.reload(); };
    $("aForm").onsubmit = async e => {
      e.preventDefault(); $("aErr").textContent = ""; $("aGo").disabled = true;
      const {error} = await sb.auth.signInWithPassword({email: $("aMail").value.trim(), password: $("aPass").value});
      if (error) { $("aErr").textContent = /invalid/i.test(error.message) ? "Wrong email or password." : why(error); $("aGo").disabled = false; } else location.reload();
    };
    document.querySelectorAll("#lView button").forEach(b => { b.onclick = () => setView(b.dataset.v); b.setAttribute("aria-pressed", b.dataset.v === view); });
    $("lMoreF").onclick = () => {
      const bar = document.querySelector(".bar");
      const on = bar ? bar.classList.toggle("more-open") : false;
      document.body.classList.toggle("allf", on);
      updateMoreF();
    };
    $("lSel").onclick = () => setPicked(picked ? null : new Set());
    $("lAll").onclick = () => setPicked(new Set(list.map(c => c.id))); $("lStop").onclick = () => setPicked(null);
    $("bPath").onchange = e => { const v = e.target.value; e.target.value = ""; if (v) bulk(() => ({path: v}), `Set ${v}`); };
    $("bStage").onchange = e => {
      const v = e.target.value; e.target.value = ""; if (!v) return;
      if (window.LC?.ready) {
        const ids = [...picked], owned = [], otherIds = [];
        for (const id of ids) (CARS.find(c => c.id === id)?.sheet_match?.yard_id ? owned : otherIds).push(id);
        if (!otherIds.length) return toast("Stage for Our Owned cars is managed in Lifecycle / Pipeline.");
        if (owned.length) {
          if (!confirm(`Set ${v} on ${otherIds.length} Other Yard car${otherIds.length === 1 ? "" : "s"}? (${owned.length} Our Owned car${owned.length === 1 ? "" : "s"} skipped — Lifecycle owns stage.)`)) return;
          return bulk(() => ({stage: v}), `Set ${v}`, otherIds, true);
        }
      }
      bulk(() => ({stage: v}), `Set ${v}`);
    };
    $("bClear").onclick = () => bulk(() => ({cleared: true}), "Mark cleared to sell");
    $("bSpot").onclick = () => picked?.size && openSpotModal({ mode: "bulk", ids: [...picked] });
    const bulkYard = async wantIn => {
      if (!picked?.size) return;
      const ids = [...picked];
      await bulk(row => ({data: {...row.data, sheet_match: {...(row.data.sheet_match || {}), yard_id: wantIn ? row.id : null, basis: wantIn ? "moved to Our Yard (bulk)" : "moved to Other Yard (bulk)"}}}), wantIn ? "Move to Our Yard" : "Move to Other Yard");
      if (wantIn) {
        try {
          await sb.from("vehicle_lifecycle").upsert(ids.map(car_id => ({car_id, lifecycle_stage: "in_yard"})), {onConflict: "car_id", ignoreDuplicates: true});
          if (window.LC) await LC.refresh();
        } catch {}
        load(CARS);
      }
    };
    $("bToOur").onclick = () => bulkYard(true);
    $("bToOther").onclick = () => bulkYard(false);
    document.addEventListener("click", e => {
      const b = e.target.closest("[data-cact]");
      if (!b) return;
      e.stopPropagation();
      e.preventDefault();
      handleCardAction(b);
    }, true);
    $("lCardMenu").addEventListener("toggle", e => { if (e.newState === "closed") menuCarId = null; });
    $("lCardMenu").onclick = e => {
      const b = e.target.closest("[data-cm]");
      if (!b) return;
      const car = menuCarId && CARS.find(x => x.id === menuCarId);
      $("lCardMenu").hidePopover();
      if (!car) return;
      const act = b.dataset.cm;
      if (act === "move") moveYard(car, !car.sheet_match?.yard_id, true);
      else if (act === "path") { const v = b.dataset.v; quick(car.id, {path: v === car.row.path ? null : v}, v === car.row.path ? "Path cleared" : `Path: ${v}`); }
      else if (act === "teardown") window.LC?.openWholeCarTeardown?.(car);
      else if (act === "manifest") window.LC?.printManifest?.(car);
      else if (act === "lifecycle") { tab = "Teardown & Parts"; open(car); }
      else if (act === "edit") { tab = "Summary"; open(car); }
      else if (act === "photos") { tab = "Photos & Damage"; open(car); }
      else if (act === "spot") openSpotModal({ mode: "single", car });
      else if (act === "clear") quick(car.id, {cleared: !car.row.cleared}, car.row.cleared ? "Unmarked cleared" : "Marked cleared to sell");
      else if (act === "copy") copyCarLink(car);
      else if (act === "remove") confirmRemoveCar(car);
    };
    $("lRmNo").onclick = () => $("lRmDlg").close();
    $("lRmDlg").addEventListener("click", e => { if (e.target.id === "lRmDlg") $("lRmDlg").close(); });
    $("lRmGo").onclick = async () => {
      if (!rmTarget) return;
      const c = rmTarget, id = c.id;
      $("lRmGo").disabled = true;
      try {
        await save(id, () => ({removed_at: new Date().toISOString()}), true);
        $("lRmDlg").close();
        if ($("dlg").open && cur?.id === id) $("dlg").close();
        load(CARS.filter(x => x.id !== id));
        toast(`Removed ${ymm(c) || id}`, "Undo", () => quick(id, {removed_at: null}, `${ymm(c) || id} restored`));
      } catch (e) {
        $("lRmGo").disabled = false;
        toast(why(e));
      }
    };
    $("lSpotNo").onclick = () => $("lSpotDlg").close();
    $("lSpotDlg").addEventListener("click", e => { if (e.target.id === "lSpotDlg") $("lSpotDlg").close(); });
    $("lSpotClr").onclick = async () => {
      if (spotTarget?.mode !== "single") return;
      const id = spotTarget.car.id;
      $("lSpotDlg").close();
      await saveData(id, d => d.yard_spot = null).then(() => toast("Yard spot cleared"), e => toast(why(e)));
    };
    $("lSpotF").onsubmit = async e => {
      e.preventDefault();
      if (!spotTarget) return;
      const v = $("lSpotIn").value.trim() || null;
      $("lSpotGo").disabled = true;
      try {
        if (spotTarget.mode === "single") {
          await saveData(spotTarget.car.id, d => d.yard_spot = v);
          $("lSpotDlg").close();
          toast(v ? `Yard spot: ${v}` : "Yard spot cleared");
        } else if (v) {
          const ids = spotTarget.ids;
          $("lSpotDlg").close();
          await bulk(row => ({data: {...row.data, yard_spot: v}}), `Set spot ${v}`, ids, true);
        } else {
          $("lSpotGo").disabled = false;
        }
      } catch (err) {
        $("lSpotGo").disabled = false;
        toast(why(err));
      }
    };
    grid.addEventListener("click", e => {
      const vs = e.target.closest("[data-vtsort]"); if (vs) return window.VAL?.handleTableSort(vs.dataset.vtsort);
      const s = e.target.closest("[data-sort]"); if (s) { const col = s.dataset.sort; sortBy = {col, dir: sortBy?.col === col ? -sortBy.dir : 1}; return render(); }
      if (e.target.closest(".cact-bar,[data-cact]")) return;
      const el = e.target.closest("[data-id]"); if (!el || e.target.closest("select")) return;
      if (picked) { e.stopImmediatePropagation(); picked.delete(el.dataset.id) || picked.add(el.dataset.id); L.after(); }
      else {
        const car = CARS.find(c => c.id === el.dataset.id);
        if (car) {
          tab = "Summary";
          if (el.tagName === "TR") open(car);
        }
      }
    }, true);
    grid.addEventListener("change", e => {
      const id = e.target.closest("[data-id]")?.dataset.id; if (!id) return;
      if (e.target.classList.contains("tStage") && window.LC?.ready && CARS.find(c => c.id === id)?.sheet_match?.yard_id) {
        toast("Stage for Our Owned cars is managed in Lifecycle.");
        return render();
      }
      quick(id, e.target.classList.contains("tPath") ? {path: e.target.value || null} : {stage: e.target.value}, "Saved").then(render);
    });
    grid.innerHTML = `<div class="empty">Loading cars…</div>`;
    window.VAL && VAL.init({sb, esc, toast, why, redraw, openCar: c => open(c), quick, getCars: () => CARS, isEditor: () => L.editor, hero, img, diagram, render});
    window.LC && LC.init({sb, esc, toast, why, redraw, openCarTab: (c, t) => { tab = normTab(t); open(c); }, getCars: () => CARS, getFilteredCars: () => list, isEditor: () => L.editor, hero, img, render,
      getView: () => view,
      setView: v => setView(v),
      getStorageUrl: path => store(path),
      syncCarStage: (carId, stage) => save(carId, () => ({stage}), false).catch(() => {}),
      syncPaidCost: (carId, amt) => { const n = Number(amt); return saveMoney(carId, "paid", Number.isFinite(n) && n > 0 ? n : null, true).catch(() => {}); },
      getLaborRate: () => window.VAL?.getLaborRate?.() ?? 45,
      getPaidCost: carId => Number(money?.get(carId)?.paid || 0)});
    try {
      const {data: {session}} = await sb.auth.getSession();
      setUser(session, session && must(await sb.rpc("am_editor")));
      if (L.editor && $("fSort") && !$("fSort").querySelector('option[value="val"]')) {
        $("fSort").insertAdjacentHTML("afterbegin", `<option value="val">Sort: Optimal Net</option><option value="part">Sort: Net Part-Out</option><option value="reuse">Sort: Duplicate Family</option>`);
        $("fSort").value = "val";
      }
      await refresh();
      openHash(true);
      if (L.editor) window.LC?.subscribeRealtime?.();
      if (!CARS.length) grid.innerHTML = `<div class="empty">${L.editor ? "Empty so far. Press “Move the old catalogue in” to start." : "No cars here yet."}</div>`;
    } catch (e) { grid.innerHTML = `<div class="empty">${/find the (table|function)|schema cache/i.test(e.message) ? "The database isn't set up yet: run setup.sql in Supabase." : "Couldn't load the cars: " + esc(why(e))}</div>`; }
    // Coming back to the page picks up what others changed; never while a car is open.
    document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - loadedAt > 6e4 && !$("dlg").open && !busy && !picked) refresh().catch(() => {}); });
  };
  const sel = (id, label, html) => `<select id="${id}" aria-label="${label}">${html}</select>`;
  // Called by the page once its helpers exist, before it wires up the filters; returns the extra filter ids.
  L.setup = () => {
    $("fMake").insertAdjacentHTML("beforebegin", sel("fPath", "Path", `<option value="">Any path</option><option value="none">Not decided</option>${opts(PATHS)}`) + sel("fStage", "Stage", `<option value="">Any stage</option>${opts(STAGES)}<option value="cleared">Cleared to sell</option>`));
    $("fBatch").insertAdjacentHTML("beforeend", `<option value="live">Added in the app</option>`);
    $("fSort").insertAdjacentHTML("afterend", `<button type="button" class="ib" id="lMoreF" aria-expanded="false">More filters</button>`);
    $("count").insertAdjacentHTML("afterend", `<span class="tools"><button type="button" class="ib" id="lSel" aria-pressed="false" hidden>Select</button><span class="seg2" id="lView" role="group" aria-label="View"><button type="button" data-v="cards">Cards</button><button type="button" data-v="table">Table</button><button type="button" data-v="kanban" id="lViewKanban" hidden>Kanban</button></span></span>`);
    document.body.insertAdjacentHTML("beforeend", `<div id="toast" popover="manual"></div>
      <div id="lBulk" role="region" aria-label="Change selected cars" hidden><b id="lN"></b><select id="bPath" aria-label="Set path"><option value="">Set path…</option>${opts(PATHS)}</select><select id="bStage" aria-label="Set stage"><option value="">Set stage…</option>${opts(STAGES)}</select><button type="button" class="ib need1" id="bToOur">&rarr; Our Yard</button><button type="button" class="ib need1" id="bToOther">&rarr; Other Yard</button><button type="button" class="ib need1" id="bSpot">Set spot</button><button type="button" class="ib need1" id="bClear">Cleared to sell</button><button type="button" class="ib" id="lAll">Select all showing</button><button type="button" class="ib" id="lStop">Done</button></div>
      <div id="lCardMenu" popover role="menu" aria-label="Vehicle actions"></div>
      <dialog id="lSpotDlg" class="small" aria-labelledby="lSpotT"><h2 id="lSpotT">Yard spot</h2><p id="lSpotSub"></p><form id="lSpotF" style="display:grid;gap:12px"><label style="display:grid;gap:4px;font-size:13px;color:var(--mute)">Location / Row / Bay<input id="lSpotIn" autocomplete="off" placeholder="e.g. Row B-12, Bay 2, North Fence" style="font:inherit;font-size:16px;color:var(--ink);width:100%;min-height:42px;border:1px solid var(--line2);border-radius:10px;padding:8px 10px;background:#fff"></label><div class="row" style="margin:0;justify-content:flex-end"><button type="button" class="ib" id="lSpotClr" style="margin-right:auto" hidden>Clear spot</button><button type="button" class="ib" id="lSpotNo">Cancel</button><button class="ib pri" id="lSpotGo">Save spot</button></div></form></dialog>
      <dialog id="lRmDlg" class="small" aria-labelledby="lRmT"><h2 id="lRmT">Remove car from catalogue?</h2><p id="lRmSub"></p><div class="row" style="margin:0;justify-content:flex-end"><button type="button" class="ib" id="lRmNo">Cancel</button><button type="button" class="ib del-pri" id="lRmGo">Remove car</button></div></dialog>
      <input type="file" id="lCamIn" accept="image/*" capture="environment" hidden><input type="file" id="lPickIn" accept="image/*" multiple hidden>
      <dialog id="auth" class="small" aria-labelledby="aT"><h2 id="aT">Sign in to edit</h2><form id="aForm" style="display:grid;gap:12px"><label>Email<input id="aMail" type="email" autocomplete="username" required></label><label>Password<input id="aPass" type="password" autocomplete="current-password" required></label><p class="err" id="aErr" role="alert"></p><div class="row" style="margin:0"><button class="ib pri" id="aGo">Sign in</button><button type="button" class="ib" id="aNo">Cancel</button></div></form></dialog>
      <dialog id="move" class="small" aria-labelledby="mT"><h2 id="mT">Move the old catalogue in</h2><p>Copies the cars and photos from Maz's link into this one. Best on a computer with good internet. If it stops, press the button again and it carries on.</p><progress id="mBar" value="0" max="1"></progress><p id="mSay" role="status">Start with 3 cars to check it works.</p><div class="row" style="margin:0"><button class="ib pri" id="mTry">Move 3 cars</button><button class="ib" id="mAll">Move everything</button><button class="ib" id="mStop">Stop / close</button></div></dialog>`);
    // Esc or a tap outside must not throw away a half-filled new car.
    $("dlg").addEventListener("cancel", e => { if (dirty && !leave()) e.preventDefault(); });
    $("dlg").addEventListener("click", e => { if (e.target.id === "dlg" && dirty && !leave()) e.stopImmediatePropagation(); }, true);
    return ["fPath", "fStage"];
  };
  return L;
})();
