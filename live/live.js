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
  panels: Object.fromEntries(PANELS.map(k => [k, {grade: "Not seen"}])), damage: {primary: null, secondary: null, note: ""}, ask: [], extra_damage: [], gps: null});

// Edit form fields: [label, read, write, choices or input type]. Only fields that were changed are written.
const at = (path, kind) => { const ks = path.split("."), last = ks.pop(), o = d => ks.reduce((x, k) => x[k] ??= {}, d); return [d => o(d)[last], (d, v) => o(d)[last] = v || null, kind]; };
const FIELDS = [
  ["Year", d => d.decoded.year || d.decoded.year_est, (d, v) => { const y = /^\d{4}$/.test(v); d.decoded.year = y ? +v : null; d.decoded.year_est = y ? null : v || null; d.decoded.year_why = null; }],
  ["Make", ...at("decoded.make")], ["Model", ...at("decoded.model")], ["Trim", ...at("decoded.trim")], ["Colour", ...at("colour")], ["Plate", ...at("plate")],
  ["VIN", d => d.vin.v, (d, v) => { v = v.toUpperCase().replace(/[\s-]/g, ""); d.vin = {v: v || null, src: "typed in the app", check_digit: v ? vinCheck(v) : "no VIN photo"}; }],
  ["Odometer (km)", d => d.odometer_km, (d, v) => { d.odometer_km = +v.replace(/\D/g, "") || null; d.odometer_note = null; }, "numeric"],
  ["Runs?", ...at("run_status")], ["Keys", ...at("keys")],
  ["Engine", ...at("decoded.engine")], ["Engine code", ...at("spec.engine_code")], ["Transmission", d => d.spec.transmission || d.decoded.transmission, (d, v) => { d.spec.transmission = v || null; d.decoded.transmission = v || null; }], ["Transmission code", ...at("spec.transmission_code")],
  ["Drive", ...at("decoded.drive", ["", "FWD", "RWD", "AWD", "4WD"])], ["Paint code", ...at("paint_code")],
  ["Airbags", d => d.airbags.v, (d, v) => d.airbags = {v, note: ""}, ["Not seen", "Not deployed", "Deployed"]],
  ["Main damage", ...at("damage.primary", ["", ...ZONES])], ["Other damage", ...at("damage.secondary", ["", ...ZONES])],
  ["What's wrong with it", d => d.damage.note, (d, v) => d.damage.note = v, "area"],
];
const PANEL_FIELDS = PANELS.map(k => [k, d => d.panels[k]?.grade || "Not seen", (d, v) => d.panels[k] = {grade: v, conf: "high", photo: "edited in the app"}, GRADES]);

window.LIVE = (() => {
  if (typeof supabase === "undefined" || !window.SB) return {partsFor, vinCheck}; // test_live.mjs loads only the rules
  const sb = supabase.createClient(SB.url, SB.key), store = p => `${SB.url}/storage/v1/object/public/photos/${p.split("/").map(encodeURIComponent).join("/")}`;
  const file = new Map(), queue = [];
  let busy = 0, done = 0, odd = [], editing = false, dirty = false, loadedAt = 0, shootType = "front";
  const L = {partsFor, vinCheck, editor: false};
  const must = ({data, error}) => { if (error) throw error; return data; };
  const opts = (list, v, any) => (v && !list.includes(v) ? [v, ...list] : list).map(o => `<option value="${esc(o)}"${o === (v ?? "") ? " selected" : ""}>${esc(o || any || "Not set")}</option>`).join("");

  // ---- data
  function toCar(row) {
    const photos = row.photos.filter(p => !p.removed_at).sort((a, b) => a.seq - b.seq).map(p => { file.set(p.name, p); return {file: p.name, type: p.type, added: p.added}; });
    const c = {...structuredClone(row.data), id: row.id, row, photos}, has = t => photos.some(p => p.added && p.type === t);
    if (has("interior") && c.interior.v === "Not photographed") c.interior = {v: "Photographed"};
    if (has("engine") && c.engine_bay.v === "Not photographed") c.engine_bay = {v: "Photographed"};
    c.parts = partsFor(c);
    return c;
  }
  async function refresh() {
    const rows = must(await sb.from("cars").select("*,photos(*)").order("id").limit(1000)); // shortcut: 1,000 cars is Supabase's per-request cap, page the query before then
    loadedAt = Date.now();
    load(rows.filter(r => !r.removed_at).map(toCar));
    const moved = rows.filter(r => r.data.moved != null); // the old catalogue had 189 cars; data.moved = how many photos each had
    $("lMove").hidden = !L.editor || moved.length >= 189 && moved.every(r => r.photos.filter(p => !p.added).length >= r.data.moved);
  }
  function put(c) { // one car changed: swap it in and keep the open card where it was
    const i = CARS.findIndex(x => x.id === c.id), next = [...CARS]; i < 0 ? next.push(c) : next[i] = c;
    load(next);
    if ($("dlg").open && cur?.id === c.id && !editing) { const top = $("dlg").querySelector(".db").scrollTop, k = Math.min(pi, Math.max(0, c.photos.length - 1)); open(c, true, k); $("dlg").querySelector(".db").scrollTop = top; }
  }
  const getRow = async id => must(await sb.from("cars").select("*,photos(*)").eq("id", id).single());
  // Changes go onto the newest copy of the car, so two people editing different things don't wipe each other out.
  async function save(id, change) {
    for (let n = 0; n < 3; n++) {
      const row = await getRow(id), patch = change(row);
      if (must(await sb.from("cars").update(patch).eq("id", id).eq("updated_at", row.updated_at).select("id")).length) { const c = toCar(await getRow(id)); put(c); return c; }
    }
    throw new Error("This car is being changed by someone else right now. Try again.");
  }
  const why = e => /fetch|network|load failed/i.test(e.message) ? "No connection, so nothing was saved. Try again when you have signal." : /JWT|permission|security/i.test(e.message) ? "You're signed out, or this login can't edit. Sign in again." : e.message;
  const quick = (id, patch, msg) => save(id, () => patch).then(() => toast(msg || "Saved"), e => { toast(why(e)); cur && !editing && open(cur, true, pi); });

  // ---- messages. A popover, so it also shows above the open car.
  let timer;
  function toast(html, btn, act, stay) {
    const t = $("toast"); clearTimeout(timer);
    t.innerHTML = `<span role="status">${esc(html)}</span>` + (btn ? `<button>${esc(btn)}</button>` : "");
    if (btn) t.querySelector("button").onclick = () => { t.hidePopover(); act(); };
    t.matches(":popover-open") && t.hidePopover(); t.showPopover();
    if (!stay) timer = setTimeout(() => { t.matches(":popover-open") && t.hidePopover(); queue.length && say(); }, btn ? 9000 : 3500); // photos still waiting: say so again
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
  function add(car_id, type, files) {
    for (const f of files) queue.push({car_id, type, f, name: `${car_id}-${crypto.randomUUID().slice(0, 12)}`, seq: Date.now() * 10 + queue.length % 10});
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
    try {
      const p = must(await sb.from("photos").update(patch).eq("name", name).select("car_id").single());
      put(toCar(await getRow(p.car_id))); undo ? toast(msg, "Undo", () => setPhoto(name, undo, "Photo is back")) : toast(msg);
    } catch (e) { toast(why(e)); }
  }
  addEventListener("beforeunload", e => { if (queue.length || dirty) e.preventDefault(); });

  // ---- hooks used by the page
  L.img = (f, size) => file.has(f) ? store(file.get(f)[size + "_path"]) : "";
  L.chips = c => (c.row.path ? `<span class="chip path">${esc(c.row.path)}</span>` : "") + (c.row.stage !== "In yard" ? `<span class="chip info">${esc(c.row.stage)}</span>` : "") + (c.row.cleared ? `<span class="chip good">Cleared to sell</span>` : "");
  L.match = c => (!$("fPath").value || ($("fPath").value === "none" ? !c.row.path : c.row.path === $("fPath").value)) && (!$("fStage").value || c.row.stage === $("fStage").value);
  const SHOT = [["Front", "front"], ["Back", "rear"], ["Left", "left"], ["Right", "right"], ["VIN", "vin"], ["Interior", "interior"], ["Dash", "airbag"], ["Engine", "engine"], ["Odo", "odometer"]];
  const types = v => Object.entries(TYPE).map(([k, t]) => `<option value="${k}"${k === v ? " selected" : ""}>${t}</option>`).join("");
  L.panel = c => {
    const r = c.row, notes = r.notes ? `<div class="box"><h3>Notes</h3><p class="note" style="white-space:pre-wrap">${esc(r.notes)}</p></div>` : "";
    if (!L.editor) return notes;
    return `<div class="box live"><h3>What happens to this car</h3>
      <div class="seg" id="lPath" role="group" aria-label="Path">${PATHS.map(p => `<button type="button" aria-pressed="${p === r.path}">${p}</button>`).join("")}</div>
      <div class="row"><label>Stage <select id="lStage">${opts(STAGES, r.stage)}</select></label><label class="ck"><input type="checkbox" id="lClear"${r.cleared ? " checked" : ""}> Cleared to sell (paperwork done)</label></div>
      <div class="row"><button type="button" class="ib pri" id="lEdit">Edit details</button><button type="button" class="ib del" id="lDrop">Remove car</button></div></div>
    <div class="box live"><h3>Photos</h3>
      ${c.need.all.length ? `<p class="hint" style="margin:0 0 8px">Still to take. Tap one to open the camera:</p><div class="summary" id="lNeed">${c.need.all.map(x => `<button type="button" class="chip${c.need.around.includes(x) ? " bad" : ""}" data-t="${SHOT.find(([s]) => x.startsWith(s))[1]}">${esc(x)}</button>`).join("")}</div>` : ""}
      <div class="row"><label>New photos are of the <select id="lType">${types(shootType)}</select></label><button type="button" class="ib pri" id="lCam">Take photo</button><button type="button" class="ib" id="lPick">Choose photos</button></div>
      ${c.photos.length ? `<div class="row"><label>The photo showing above is <select id="lThis"></select></label><button type="button" class="ib del" id="lGone">Remove this photo</button></div>` : ""}
      <p class="hint">Weak signal? Shoot with the normal Camera app, then use Choose photos later.</p></div>${notes}`;
  };
  L.bind = c => {
    editing = dirty = false;
    if (!L.editor) return;
    const id = c.id, shoot = (input, t) => { shootType = t || $("lType").value; $("lType").value = shootType; const i = $(input); i.value = ""; i.onchange = () => add(id, shootType, i.files); i.click(); };
    $("lPath").onclick = e => { const b = e.target.closest("button"); if (b) quick(id, {path: b.textContent === c.row.path ? null : b.textContent}); };
    $("lStage").onchange = e => quick(id, {stage: e.target.value});
    $("lClear").onchange = e => quick(id, {cleared: e.target.checked});
    $("lEdit").onclick = () => edit(c);
    $("lDrop").onclick = () => { if (confirm(`Remove ${id} from the catalogue?`)) save(id, () => ({removed_at: new Date().toISOString()})).then(() => { $("dlg").close(); load(CARS.filter(x => x.id !== id)); toast(`${id} removed`, "Undo", () => quick(id, {removed_at: null}, `${id} is back`)); }, e => toast(why(e))); };
    $("lType").onchange = e => shootType = e.target.value;
    $("lCam").onclick = () => shoot("lCamIn"); $("lPick").onclick = () => shoot("lPickIn");
    if ($("lNeed")) $("lNeed").onclick = e => { const b = e.target.closest("button"); b && shoot("lCamIn", b.dataset.t); };
    if (c.photos.length) {
      const sync = () => $("lThis").innerHTML = types(cur.photos[pi].type), big = $("big"); sync(); big.addEventListener("load", sync);
      $("lThis").onchange = e => setPhoto(cur.photos[pi].file, {type: e.target.value}, "Saved");
      $("lGone").onclick = () => setPhoto(cur.photos[pi].file, {removed_at: new Date().toISOString()}, "Photo removed", {removed_at: null});
    }
  };

  // ---- edit and add
  function field([label, get, , kind], i, d, pre) {
    const v = get(d), n = `${pre}${i}`;
    return kind === "area" ? `<label class="wide">${label}<textarea name="${n}" rows="3">${esc(v)}</textarea></label>`
      : `<label>${esc(label)}${Array.isArray(kind) ? `<select name="${n}">${opts(kind, v)}</select>` : `<input name="${n}" value="${esc(v)}" autocomplete="off"${kind === "numeric" ? ' inputmode="numeric"' : ""}${label === "VIN" ? ' autocapitalize="characters" spellcheck="false"' : ""}>`}</label>`;
  }
  function edit(c) {
    const fresh = !c, d = fresh ? blankCar("") : structuredClone(c.row.data), dlg = $("dlg");
    const nextId = "NS-" + (Math.max(106, ...CARS.map(x => +(x.id.match(/^NS-(\d+)$/) || [])[1] || 0)) + 1);
    dlg.innerHTML = `<div class="dh"><h2 id="dTitle">${fresh ? "Add a car" : `Edit ${esc(c.id)}`}</h2><button class="ib" id="dClose">Cancel</button></div>
      <form class="db" id="lForm">
        ${fresh ? `<div class="box"><div class="form"><label>Unit number<input name="id" required value="${nextId}" pattern="[A-Za-z0-9][A-Za-z0-9\\-]{0,19}" title="Letters, numbers and dashes" autocapitalize="characters"></label></div><p class="hint">Use the YD- number if the car is in the inventory sheet. Save first, then add photos.</p></div>` : ""}
        <div class="box"><h3>Vehicle</h3><div class="form">${FIELDS.map((f, i) => field(f, i, d, "f")).join("")}
          <label class="wide">Notes (anyone with the link can read these)<textarea name="notes" rows="3">${esc(c?.row.notes)}</textarea></label></div></div>
        <div class="box"><h3>Panels</h3><div class="form">${PANEL_FIELDS.map((f, i) => field(f, i, d, "p")).join("")}</div><p class="hint">The parts list follows these grades.</p></div>
        <div class="savebar"><button class="ib pri">Save</button><p class="err" id="lErr" role="alert"></p></div></form>`;
    if (!dlg.open) dlg.showModal();
    editing = true; dirty = false;
    const form = $("lForm"), was = Object.fromEntries(new FormData(form));
    form.oninput = () => dirty = true;
    $("dClose").onclick = () => leave() && (fresh ? dlg.close() : open(CARS.find(x => x.id === c.id) || c, true, pi));
    form.onsubmit = async e => {
      e.preventDefault();
      const now = Object.fromEntries(new FormData(form)), btn = form.querySelector(".savebar button");
      const changed = [...FIELDS.map((f, i) => [f, "f" + i]), ...PANEL_FIELDS.map((f, i) => [f, "p" + i])].filter(([, n]) => now[n] !== was[n]);
      const vin = changed.find(([f]) => f[0] === "VIN"), clean = vin && now[vin[1]].toUpperCase().replace(/[\s-]/g, "");
      if (clean && vinCheck(clean) !== "pass" && !confirm(`${clean} doesn't pass the VIN check, so a character is probably misread or missing. Save it anyway?`)) return;
      const apply = data => { data = structuredClone(data); changed.forEach(([f, n]) => f[2](data, now[n].trim())); return data; };
      btn.disabled = true; $("lErr").textContent = "";
      try {
        let car;
        if (fresh) {
          const id = now.id.trim().toUpperCase(), {error} = await sb.from("cars").insert({id, data: apply(blankCar(id)), notes: now.notes.trim() || null});
          if (error) throw error.code === "23505" ? new Error(`${id} is already used. Pick another unit number.`) : error;
          car = toCar(await getRow(id)); put(car);
        } else car = await save(c.id, row => ({data: apply(row.data), ...(now.notes !== was.notes ? {notes: now.notes.trim() || null} : {})}));
        editing = dirty = false; open(car, true, fresh ? 0 : pi); toast(fresh ? `${car.id} added. Now take its photos.` : "Saved");
      } catch (e) { btn.disabled = false; $("lErr").textContent = why(e); }
    };
  }
  const leave = () => !dirty || confirm("Leave without saving your changes?") ? (editing = dirty = false, true) : false;

  // ---- export
  function saveFile(name, text, type) { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], {type})); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }
  const cell = v => { v = String(v ?? ""); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"`; }; // ' stops a spreadsheet running text as a formula
  const COLS = [["Unit", c => c.id], ["Path", c => c.row.path], ["Stage", c => c.row.stage], ["Cleared to sell", c => c.row.cleared ? "Yes" : "No"], ["In sheet", c => c.sheet_match.yard_id ? "Yes" : "No"],
    ...FIELDS.map(([l, get]) => [l, get]), ["VIN check", c => c.vin.check_digit], ["Sell whole?", c => c.sell_whole], ["Parts likely good", goodN2], ["Photos", c => c.photos.length], ["Photos still to take", c => c.need.all.join("; ")], ["Notes", c => c.row.notes], ["Last changed", c => c.row.updated_at]];
  function goodN2(c) { return c.parts.filter(p => p.status === "Likely good").length; }
  L.csv = cars => "\uFEFF" + [COLS.map(([h]) => cell(h)).join(","), ...cars.map(c => COLS.map(([, f]) => cell(f(c))).join(","))].join("\r\n");
  const today = () => new Date().toLocaleDateString("en-CA");
  async function backup() {
    try { saveFile(`catalogue-backup-${today()}.json`, JSON.stringify(must(await sb.from("cars").select("*,photos(*)").order("id").limit(1000))), "application/json"); toast("Backup saved: every car and its details, not the picture files"); } catch (e) { toast(why(e)); }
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
    for (const id of ["lAdd", "lBack"]) $(id).hidden = !ok;
    if (session && !ok) toast(`${session.user.email} is signed in but isn't set up as an editor.`);
  }
  L.start = async () => {
    document.title = "Excel Auto Salvage · Live catalogue";
    document.querySelector(".tag").textContent = "Live catalogue";
    document.querySelector(".lede").textContent = "Every car in the yard, with its specs, damage, photos and what we're doing with it. Anyone with the link can look; sign in to make changes.";
    document.querySelector(".links").className = "lbtns";
    document.querySelector(".lbtns").innerHTML = `<button class="ib pri" id="lAdd" hidden>+ Add car</button><button class="ib" id="lCsv">Export CSV</button><button class="ib" id="lBack" hidden>Backup</button><button class="ib" id="lMove" hidden>Move the old catalogue in</button><button class="ib" id="lIn" hidden>Sign in</button><button class="ib" id="lOut" hidden>Sign out</button>`;
    $("lAdd").onclick = () => edit(); $("lBack").onclick = backup;
    $("lCsv").onclick = () => { saveFile(`catalogue-${today()}.csv`, L.csv(list), "text/csv"); toast(`${list.length} cars exported${list.length < CARS.length ? " (the ones showing with your filters)" : ""}`); };
    $("lMove").onclick = () => $("move").showModal(); $("mTry").onclick = () => move(3); $("mAll").onclick = () => move(Infinity); $("mStop").onclick = () => { stop = true; $("move").close(); };
    $("lIn").onclick = () => $("auth").showModal(); $("aNo").onclick = () => $("auth").close();
    $("lOut").onclick = async () => { await sb.auth.signOut({scope: "local"}); location.reload(); };
    $("aForm").onsubmit = async e => {
      e.preventDefault(); $("aErr").textContent = ""; $("aGo").disabled = true;
      const {error} = await sb.auth.signInWithPassword({email: $("aMail").value.trim(), password: $("aPass").value});
      if (error) { $("aErr").textContent = /invalid/i.test(error.message) ? "Wrong email or password." : why(error); $("aGo").disabled = false; } else location.reload();
    };
    grid.innerHTML = `<div class="empty">Loading cars…</div>`;
    try {
      const {data: {session}} = await sb.auth.getSession();
      setUser(session, session && must(await sb.rpc("am_editor")));
      await refresh(); openHash();
      if (!CARS.length) grid.innerHTML = `<div class="empty">${L.editor ? "Empty so far. Press “Move the old catalogue in” to start." : "No cars here yet."}</div>`;
    } catch (e) { grid.innerHTML = `<div class="empty">${/find the (table|function)|schema cache/i.test(e.message) ? "The database isn't set up yet: run setup.sql in Supabase." : "Couldn't load the cars: " + esc(why(e))}</div>`; }
    // Coming back to the page picks up what others changed; never while a car is open.
    document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - loadedAt > 6e4 && !$("dlg").open && !busy) refresh().catch(() => {}); });
  };
  const sel = (id, label, html) => `<select id="${id}" aria-label="${label}">${html}</select>`;
  // Called by the page once its helpers exist, before it wires up the filters; returns the extra filter ids.
  L.setup = () => {
  $("fMake").insertAdjacentHTML("beforebegin", sel("fPath", "Path", `<option value="">Any path</option><option value="none">Not decided</option>${opts(PATHS)}`) + sel("fStage", "Stage", `<option value="">Any stage</option>${opts(STAGES)}`));
  $("fBatch").insertAdjacentHTML("beforeend", `<option value="live">Added in the app</option>`);
  document.body.insertAdjacentHTML("beforeend", `<div id="toast" popover="manual"></div>
    <input type="file" id="lCamIn" accept="image/*" capture="environment" hidden><input type="file" id="lPickIn" accept="image/*" multiple hidden>
    <dialog id="auth" class="small" aria-labelledby="aT"><h2 id="aT">Sign in to edit</h2><form id="aForm" style="display:grid;gap:12px"><label>Email<input id="aMail" type="email" autocomplete="username" required></label><label>Password<input id="aPass" type="password" autocomplete="current-password" required></label><p class="err" id="aErr" role="alert"></p><div class="row" style="margin:0"><button class="ib pri" id="aGo">Sign in</button><button type="button" class="ib" id="aNo">Cancel</button></div></form></dialog>
    <dialog id="move" class="small" aria-labelledby="mT"><h2 id="mT">Move the old catalogue in</h2><p>Copies the cars and photos from Maz's link into this one. Best on a computer with good internet. If it stops, press the button again and it carries on.</p><progress id="mBar" value="0" max="1"></progress><p id="mSay" role="status">Start with 3 cars to check it works.</p><div class="row" style="margin:0"><button class="ib pri" id="mTry">Move 3 cars</button><button class="ib" id="mAll">Move everything</button><button class="ib" id="mStop">Stop / close</button></div></dialog>`);
  // Esc or a tap outside must not throw away an unsaved edit.
  $("dlg").addEventListener("cancel", e => { if (editing && !leave()) e.preventDefault(); });
  $("dlg").addEventListener("click", e => { if (e.target.id === "dlg" && editing && !leave()) e.stopImmediatePropagation(); }, true);
  return ["fPath", "fStage"];
  };
  return L;
})();
