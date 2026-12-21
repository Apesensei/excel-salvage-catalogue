// Editor-only Full Lifecycle Inventory OS (Yard Pipeline, Pulled Parts Warehouse, Bays & Shop, P&L).
// Strictly Supabase-backed (vehicle_lifecycle + pulled_parts_inventory), all vehicles start cleanly "In Yard" ($0).
window.LC = (() => {
  let ctx = null;
  let ready = false;
  const lcMap = new Map();      // car_id -> vehicle_lifecycle row
  const invMap = new Map();     // `${car_id}::${part_key}` -> pulled_parts_inventory row
  let workspace = "catalog";    // catalog | pipeline | warehouse | bays | pnl
  let pipeView = "cards";       // cards | kanban | table
  let stageFilter = "all";
  let partFilter = "active";    // active | in_stock | listed | sold | on_car | all
  let lcSearch = "";

  const CAD = n => "$" + Math.round(Number(n || 0)).toLocaleString("en-CA");
  const STAGES = [
    { id:"in_yard",          label:"In Yard (Untouched)",       short:"In Yard",       color:"#686762" },
    { id:"dismantling",      label:"Dismantling (In Bay)",      short:"In Bay",        color:"#945600" },
    { id:"stripped_stocked", label:"Stripped · Parts In Stock", short:"Parts Stocked", color:"#0e676a" },
    { id:"recon_repair",     label:"MVI / Repair",              short:"MVI / Repair",  color:"#184a8a" },
    { id:"ready_for_sale",   label:"Listed Whole (Ready)",      short:"Listed Whole",  color:"#1c6b34" },
    { id:"crush_queued",     label:"Crush Queue",               short:"Crush Queue",   color:"#ae231c" },
    { id:"closed_sold",      label:"Closed · Sold",             short:"Closed Sold",   color:"#1c6b34" },
    { id:"crushed",          label:"Crushed · Gone",            short:"Crushed",       color:"#555555" },
  ];
  const STAGE_MAP = Object.fromEntries(STAGES.map(s => [s.id, s]));
  const PART_STATUSES = [
    { id:"on_car",   label:"On Car (To Pull)" },
    { id:"pulled",   label:"Pulled · Inspecting" },
    { id:"in_stock", label:"In Stock (Shelf/Bin)" },
    { id:"listed",   label:"Listed (FB/Kijiji/CP)" },
    { id:"sold",     label:"Sold" },
    { id:"scrapped", label:"Damaged / Scrapped" },
  ];
  const RECON_STEPS = [
    "Jump-start & compression / shift verified",
    "Excel Towing lien & NS title paperwork cleared",
    "Rocker panels, brakes & exhaust checked for NS MVI",
    "NS Motor Vehicle Inspection (MVI) sticker issued",
    "Detail wash & Marketplace / AutoTrader photos live"
  ];

  function init(c) { ctx = c; }

  async function refresh() {
    lcMap.clear(); invMap.clear(); ready = false;
    if (!ctx?.isEditor()) return;
    const [lRes, pRes] = await Promise.all([
      ctx.sb.from("vehicle_lifecycle").select("*").limit(1000),
      ctx.sb.from("pulled_parts_inventory").select("*").limit(2000),
    ]);
    if (lRes.error || pRes.error) { ready = false; return; }
    ready = true;
    for (const r of lRes.data) lcMap.set(r.car_id, r);
    for (const r of pRes.data) invMap.set(`${r.car_id}::${r.part_key}`, r);
  }

  const ymmSafe = c => [c.decoded?.year || c.decoded?.year_est, c.decoded?.make, c.decoded?.model].filter(Boolean).join(" ");
  const ownedCars = () => (ctx?.getCars() || []).filter(c => c.sheet_match?.yard_id);

  function getState(c) {
    const r = lcMap.get(c.id);
    return {
      car_id: c.id,
      lifecycle_stage: r?.lifecycle_stage || "in_yard",
      bay_or_spot: r?.bay_or_spot || c.yard_spot || "",
      recon_done: Array.isArray(r?.recon_done) ? r.recon_done : [],
      repair_spend_cad: Number(r?.repair_spend_cad || 0),
      ask_whole_cad: Number(r?.ask_whole_cad || 0),
      sold_whole_cad: Number(r?.sold_whole_cad || 0),
      sold_whole_buyer: r?.sold_whole_buyer || "",
      hulk_scrap_cad: Number(r?.hulk_scrap_cad || 0),
      shop_notes: r?.shop_notes || "",
    };
  }

  function getCarParts(c) {
    const ve = window.VAL?.evalCar(c);
    if (!ve) return [];
    const numId = (c.id.match(/\d+/) || ["0"])[0];
    return ve.parts.filter(x => x.hit.kind !== "major").map((x, idx) => {
      const b = x.b;
      const saved = invMap.get(`${c.id}::${b.part_key}`);
      return {
        sku: saved?.sku || `EXC-${numId}-${String(idx + 1).padStart(2, "0")}`,
        car_id: c.id,
        carLabel: ymmSafe(c),
        part_key: b.part_key,
        part_name: b.part_name,
        oem_part_number: saved?.oem_part_number ?? (b.oem_part_number || ""),
        fits_models: saved?.fits_models?.length ? saved.fits_models : (b.fits_models || []),
        part_status: saved?.part_status || "on_car",
        warehouse_bin: saved?.warehouse_bin || "",
        ask_cad: Number(saved?.ask_cad || x.mid || 0),
        ns_comp_cad: Number(b.cp_ns_local_pin_cad || x.mid || 0),
        sold_cad: Number(saved?.sold_cad || 0),
        sold_channel: saved?.sold_channel || "",
        sold_buyer: saved?.sold_buyer || "",
        sold_at: saved?.sold_at || "",
        _saved: Boolean(saved),
      };
    });
  }

  function allParts() {
    const out = [];
    for (const c of ownedCars()) out.push(...getCarParts(c));
    return out;
  }

  function metrics(c) {
    const st = getState(c);
    const ve = window.VAL?.evalCar(c);
    const cp = getCarParts(c).filter(p => p.part_status !== "scrapped");
    const total = cp.length || 1;
    const pulled = cp.filter(p => ["pulled","in_stock","listed","sold"].includes(p.part_status));
    const stocked = cp.filter(p => ["pulled","in_stock","listed"].includes(p.part_status));
    const sold = cp.filter(p => p.part_status === "sold");
    const soldPartsCash = sold.reduce((s, p) => s + p.sold_cad, 0);
    const stockedValue = stocked.reduce((s, p) => s + p.ask_cad, 0);
    const realizedCash = soldPartsCash + st.sold_whole_cad + st.hulk_scrap_cad - st.repair_spend_cad;
    const estBest = ve ? ve.bestCash : 0;
    const recPath = ve ? (ve.verdict === "test" ? "Test → Flip" : ve.verdict === "flip" ? "Flip Whole" : ve.verdict === "crush" ? "Crush" : "Dismantle") : "Unpriced";

    let progPct = 0, progLabel = "Untouched in yard";
    if (st.lifecycle_stage === "dismantling" || st.lifecycle_stage === "stripped_stocked") {
      progPct = Math.round(pulled.length / total * 100);
      progLabel = st.lifecycle_stage === "stripped_stocked"
        ? `Hulk gone · ${sold.length}/${pulled.length || total} pulled parts sold`
        : `Teardown ${progPct}% (${pulled.length}/${total} parts pulled)`;
    } else if (st.lifecycle_stage === "recon_repair" || st.lifecycle_stage === "ready_for_sale") {
      progPct = Math.round(st.recon_done.length / RECON_STEPS.length * 100);
      progLabel = st.lifecycle_stage === "ready_for_sale" ? `MVI Done · Listed ${st.ask_whole_cad ? CAD(st.ask_whole_cad) : ""}` : `MVI / Repair ${progPct}% (${st.recon_done.length}/${RECON_STEPS.length} steps)`;
    } else if (st.lifecycle_stage === "closed_sold") {
      progPct = 100; progLabel = `Closed · Realized ${CAD(realizedCash)}`;
    } else if (st.lifecycle_stage === "crushed") {
      progPct = 100; progLabel = `Crushed · Scrap ${CAD(st.hulk_scrap_cad)}`;
    } else if (st.lifecycle_stage === "crush_queued") {
      progPct = 20; progLabel = `Crush Queue (est. ${CAD(ve?.scrapWhole || 400)})`;
    }
    return { st, ve, cp, total, pulled, stocked, sold, soldPartsCash, stockedValue, realizedCash, estBest, recPath, progPct, progLabel };
  }

  async function saveLifecycle(carId, patch) {
    const cur = getState({ id: carId });
    const row = { ...cur, ...patch, car_id: carId, updated_at: new Date().toISOString() };
    const { data, error } = await ctx.sb.from("vehicle_lifecycle").upsert(row, { onConflict: "car_id" }).select("*").single();
    if (error) { ctx.toast(ctx.why(error)); return false; }
    lcMap.set(carId, data);
    return true;
  }

  async function setStage(carId, nextStage) {
    if (!ready) return ctx.toast("Run setup4_lifecycle.sql in Supabase first.");
    const patch = { lifecycle_stage: nextStage };
    if (nextStage === "in_yard") {
      patch.bay_or_spot = ""; patch.recon_done = []; patch.repair_spend_cad = 0;
      patch.sold_whole_cad = 0; patch.sold_whole_buyer = null; patch.hulk_scrap_cad = 0;
      await ctx.sb.from("pulled_parts_inventory").delete().eq("car_id", carId);
      for (const k of [...invMap.keys()]) if (k.startsWith(carId + "::")) invMap.delete(k);
    }
    const ok = await saveLifecycle(carId, patch);
    if (ok) {
      ctx.toast(`Moved to ${STAGE_MAP[nextStage]?.short || nextStage}`);
      renderNav();
      ctx.render();
    }
  }

  async function savePart(partObj, patch) {
    if (!ready) return ctx.toast("Run setup4_lifecycle.sql in Supabase first.");
    const row = {
      sku: partObj.sku,
      car_id: partObj.car_id,
      part_key: partObj.part_key,
      part_name: partObj.part_name,
      oem_part_number: patch.oem_part_number ?? partObj.oem_part_number ?? null,
      fits_models: partObj.fits_models || [],
      part_status: patch.part_status ?? partObj.part_status,
      warehouse_bin: patch.warehouse_bin ?? partObj.warehouse_bin ?? null,
      ask_cad: patch.ask_cad ?? partObj.ask_cad ?? 0,
      sold_cad: patch.sold_cad ?? partObj.sold_cad ?? 0,
      sold_channel: patch.sold_channel ?? partObj.sold_channel ?? null,
      sold_buyer: patch.sold_buyer ?? partObj.sold_buyer ?? null,
      sold_at: patch.sold_at ?? (partObj.sold_at || null),
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await ctx.sb.from("pulled_parts_inventory").upsert(row, { onConflict: "car_id,part_key" }).select("*").single();
    if (error) { ctx.toast(ctx.why(error)); return false; }
    invMap.set(`${partObj.car_id}::${partObj.part_key}`, data);
    // Auto-advance untouched car to dismantling when a part is pulled
    const curSt = getState({ id: partObj.car_id });
    if (curSt.lifecycle_stage === "in_yard" && ["pulled","in_stock","listed","sold"].includes(row.part_status)) {
      await saveLifecycle(partObj.car_id, { lifecycle_stage: "dismantling" });
    }
    return true;
  }

  function renderNav() {
    const on = Boolean(ctx?.isEditor() && window.VAL?.ready);
    document.body.classList.toggle("has-lc", on);
    if (!on) {
      document.getElementById("lcNavBar")?.remove();
      document.getElementById("lcHost")?.remove();
      document.body.classList.remove("lc-mode");
      return;
    }
    const cars = ownedCars();
    const parts = allParts();
    const activeWh = parts.filter(p => ["pulled","in_stock","listed"].includes(p.part_status)).length;
    const activeBay = cars.filter(c => ["dismantling","recon_repair"].includes(getState(c).lifecycle_stage)).length;
    const salesCnt = parts.filter(p => p.part_status === "sold").length + cars.filter(c => getState(c).sold_whole_cad > 0).length;

    let bar = document.getElementById("lcNavBar");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "lcNavBar";
      bar.className = "lc-navwrap";
      document.querySelector("header")?.insertAdjacentElement("afterend", bar);
    }
    bar.innerHTML = `<div class="wrap"><div class="lc-nav" role="tablist">
      <button type="button" role="tab" data-lcnav="catalog" aria-selected="${workspace==="catalog"}">Valuation Catalogue <em>${cars.length}</em></button>
      <button type="button" role="tab" data-lcnav="pipeline" aria-selected="${workspace==="pipeline"}">Yard Pipeline <em>${cars.length}</em></button>
      <button type="button" role="tab" data-lcnav="warehouse" aria-selected="${workspace==="warehouse"}">Parts Warehouse <em>${activeWh}</em></button>
      <button type="button" role="tab" data-lcnav="bays" aria-selected="${workspace==="bays"}">Bays &amp; Shop <em>${activeBay}</em></button>
      <button type="button" role="tab" data-lcnav="pnl" aria-selected="${workspace==="pnl"}">P&amp;L &amp; Sales <em>${salesCnt}</em></button>
    </div></div>`;
    bar.querySelectorAll("[data-lcnav]").forEach(b => b.onclick = () => {
      workspace = b.dataset.lcnav;
      lcSearch = "";
      renderWorkspace();
    });
    renderWorkspace();
  }

  function renderPipelineResults(host, cars) {
    const esc = ctx.esc;
    const q = lcSearch.trim().toLowerCase();
    const order = { dismantling:0, recon_repair:1, ready_for_sale:2, stripped_stocked:3, crush_queued:4, in_yard:5, closed_sold:6, crushed:7 };
    const list = cars.filter(c => {
      const m = metrics(c);
      if (stageFilter !== "all" && m.st.lifecycle_stage !== stageFilter) return false;
      if (q) {
        const hay = [c.id, ymmSafe(c), c.vin?.v, m.st.bay_or_spot, m.st.shop_notes, ...m.cp.map(p => p.part_name + " " + p.oem_part_number + " " + p.warehouse_bin + " " + p.fits_models.join(" "))].join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).sort((a, b) => (order[getState(a).lifecycle_stage] - order[getState(b).lifecycle_stage]) || (metrics(b).estBest - metrics(a).estBest));

    const bodyEl = host.querySelector("#lcBody");
    if (!bodyEl) return;
    if (pipeView === "kanban") {
      const cols = ["in_yard","dismantling","stripped_stocked","recon_repair","ready_for_sale","crush_queued"];
      bodyEl.innerHTML = `<div class="lc-kanban">${cols.map(sid => {
        const items = list.filter(c => getState(c).lifecycle_stage === sid);
        return `<div class="lc-kcol"><div class="lc-khead"><span class="lc-sbadge st-${sid}">${STAGE_MAP[sid].short}</span><em>${items.length}</em></div>
          ${items.slice(0, sid === "in_yard" ? 16 : 50).map(c => {
            const m = metrics(c);
            return `<div class="lc-kcard" tabindex="0" role="button" data-lcopen="${esc(c.id)}"><b>${esc(c.id)} · ${esc(ymmSafe(c))}</b><small>${esc(m.progLabel)}</small>
              <div class="lc-ptrack"><div class="lc-pfill ${sid==="recon_repair"||sid==="ready_for_sale"?"recon":sid==="crush_queued"?"crush":"work"}" style="width:${m.progPct}%"></div></div>
              <div style="display:flex;justify-content:space-between;font-size:11.5px;font-weight:700"><span style="color:var(--good)">Net ${CAD(m.realizedCash)}</span><span style="color:var(--info)">Est ${CAD(m.estBest)}</span></div></div>`;
          }).join("")}
          ${sid==="in_yard" && items.length > 16 ? `<small style="text-align:center;color:var(--mute)">+${items.length-16} more (use Cards/Table)</small>` : ""}</div>`;
      }).join("")}</div>`;
    } else if (pipeView === "table") {
      bodyEl.innerHTML = `<div class="twrap"><table class="inv val-tbl"><thead><tr><th>Vehicle</th><th>Lifecycle Stage</th><th>Progress</th><th>Pulled / Stock / Sold</th><th class="num">In Stock</th><th class="num">Realized</th><th class="num">Est. Best</th><th>Set Stage</th></tr></thead>
        <tbody>${list.map(c => {
          const m = metrics(c);
          return `<tr data-lcopen="${esc(c.id)}"><td><b>${esc(c.id)} · ${esc(ymmSafe(c))}</b><small>Rec: ${esc(m.recPath)}</small></td>
            <td><span class="lc-sbadge st-${m.st.lifecycle_stage}">${STAGE_MAP[m.st.lifecycle_stage].short}</span></td>
            <td style="min-width:130px"><small>${esc(m.progLabel)}</small><div class="lc-ptrack" style="margin-top:3px"><div class="lc-pfill work" style="width:${m.progPct}%"></div></div></td>
            <td><b>${m.pulled.length}</b> / <b>${m.stocked.length}</b> / <b style="color:var(--good)">${m.sold.length}</b></td>
            <td class="num">${CAD(m.stockedValue)}</td><td class="num" style="color:var(--good)"><b>${CAD(m.realizedCash)}</b></td><td class="num">${CAD(m.estBest)}</td>
            <td onclick="event.stopPropagation()"><select class="lc-qsel" aria-label="Lifecycle stage for ${esc(c.id)}" data-lcstage="${esc(c.id)}">${STAGES.map(s => `<option value="${s.id}" ${s.id===m.st.lifecycle_stage?"selected":""}>${s.short}</option>`).join("")}</select></td></tr>`;
        }).join("")}</tbody></table></div>`;
    } else {
      bodyEl.innerHTML = `<div class="lc-grid">${list.map(c => {
        const m = metrics(c), h = ctx.hero(c), src = h ? ctx.img(h, "thumb") : "";
        const soldPct = Math.round(m.sold.length / m.total * 100), stockPct = Math.round(m.stocked.length / m.total * 100);
        return `<article class="lc-card" tabindex="0" role="button" aria-label="${esc(c.id)} ${esc(ymmSafe(c))}" data-lcopen="${esc(c.id)}">
          <div class="lc-ctop">
            <div class="lc-cth">${src ? `<img loading="lazy" src="${src}" alt="">` : ""}<span>${esc(c.id)}</span></div>
            <div class="lc-cinf"><div class="lc-ctit">${esc(ymmSafe(c))}</div><div class="lc-csub">${esc(c.decoded?.trim || "")}${m.st.bay_or_spot ? " · " + esc(m.st.bay_or_spot) : ""}</div>
              <div class="summary" style="margin-top:5px"><span class="lc-sbadge st-${m.st.lifecycle_stage}">${STAGE_MAP[m.st.lifecycle_stage].short}</span><span class="chip">Rec: ${esc(m.recPath)}</span></div>
            </div>
          </div>
          <div class="lc-cprog"><div class="lc-phead"><span>${esc(m.progLabel)}</span><b>${m.progPct}%</b></div>
            <div class="lc-ptrack">${["dismantling","stripped_stocked"].includes(m.st.lifecycle_stage) ? `<div class="lc-pfill sold" style="width:${soldPct}%"></div><div class="lc-pfill stock" style="width:${stockPct}%"></div>` : `<div class="lc-pfill ${m.st.lifecycle_stage==="recon_repair"||m.st.lifecycle_stage==="ready_for_sale"?"recon":m.st.lifecycle_stage==="crush_queued"||m.st.lifecycle_stage==="crushed"?"crush":"sold"}" style="width:${m.progPct}%"></div>`}</div>
          </div>
          <div class="lc-cmets"><div><span>Realized</span><b style="color:${m.realizedCash>0?"var(--good)":"var(--ink)"}">${CAD(m.realizedCash)}</b></div><div><span>In Stock</span><b>${CAD(m.stockedValue)}</b></div><div><span>Est. Best</span><b>${CAD(m.estBest)}</b></div></div>
          <div class="lc-cact" onclick="event.stopPropagation()"><span>${m.pulled.length} pulled · ${m.sold.length} sold</span>
            <select class="lc-qsel" aria-label="Lifecycle stage for ${esc(c.id)}" data-lcstage="${esc(c.id)}">${STAGES.map(s => `<option value="${s.id}" ${s.id===m.st.lifecycle_stage?"selected":""}>${s.short}</option>`).join("")}</select>
          </div></article>`;
      }).join("")}</div>`;
    }
    bodyEl.querySelectorAll("[data-lcstage]").forEach(s => s.onchange = () => setStage(s.dataset.lcstage, s.value));
    bodyEl.querySelectorAll("[data-lcopen]").forEach(el => {
      el.onclick = () => openCarLifecycle(el.dataset.lcopen);
      el.onkeydown = e => { if ((e.key === "Enter" || e.key === " ") && !e.target.closest("select,input,button")) { e.preventDefault(); openCarLifecycle(el.dataset.lcopen); } };
    });
  }

  function renderWarehouseResults(host, parts) {
    const esc = ctx.esc;
    const q = lcSearch.trim().toLowerCase();
    const rows = parts.filter(p => {
      if (partFilter === "active" && !["pulled","in_stock","listed"].includes(p.part_status)) return false;
      else if (partFilter !== "all" && partFilter !== "active" && p.part_status !== partFilter) return false;
      if (q) return [p.sku, p.car_id, p.carLabel, p.part_name, p.oem_part_number, p.warehouse_bin, ...p.fits_models].join(" ").toLowerCase().includes(q);
      return true;
    }).sort((a, b) => b.ask_cad - a.ask_cad);
    const bodyEl = host.querySelector("#lcBody");
    if (!bodyEl) return;
    bodyEl.innerHTML = rows.length ? `<div class="twrap lc-ptwrap"><table class="inv val-tbl lc-ptbl"><thead><tr><th>SKU &amp; Part</th><th>Donor &amp; Fits</th><th>OEM #</th><th>Bin / Shelf</th><th>Status</th><th class="num">Ask / Sold</th><th>Action</th></tr></thead>
      <tbody>${rows.slice(0, 120).map(p => `<tr>
        <td class="lc-pt-head"><div class="lc-pt-title"><span class="mono" style="font-size:11px;color:var(--mute)">${esc(p.sku)}</span><div style="font-weight:700">${esc(p.part_name)}</div></div><div class="lc-pt-mprice">${p.part_status==="sold" ? `<b style="color:var(--good)">${CAD(p.sold_cad)}</b>` : `<b>${CAD(p.ask_cad)}</b>`}</div></td>
        <td class="lc-pt-donor"><button type="button" class="ib" style="height:28px;font-size:11.5px;padding:0 8px;margin-bottom:4px" data-lcopen="${esc(p.car_id)}">${esc(p.car_id)} · ${esc(p.carLabel)}</button>
          <div class="val-icm">${p.fits_models.slice(0,3).map(f => `<span class="cross" style="font-size:10.5px">${esc(f)}</span>`).join("")}</div></td>
        <td class="lc-pt-oem" data-lbl="OEM #"><input class="lc-in" data-lcoem="${esc(p.car_id)}::${esc(p.part_key)}" value="${esc(p.oem_part_number)}" placeholder="OEM #"></td>
        <td class="lc-pt-bin" data-lbl="Bin"><input class="lc-in sm" data-lcbin="${esc(p.car_id)}::${esc(p.part_key)}" value="${esc(p.warehouse_bin)}" placeholder="Bin"></td>
        <td class="lc-pt-st"><select class="lc-qsel" aria-label="Part status for ${esc(p.part_name)}" data-lcpst="${esc(p.car_id)}::${esc(p.part_key)}">${PART_STATUSES.map(st => `<option value="${st.id}" ${st.id===p.part_status?"selected":""}>${st.label}</option>`).join("")}</select></td>
        <td class="num lc-pt-dprice">${p.part_status==="sold" ? `<b style="color:var(--good)">${CAD(p.sold_cad)}</b><small>${esc(p.sold_channel)}</small>` : `<b>${CAD(p.ask_cad)}</b>`}</td>
        <td class="lc-pt-act">${p.part_status!=="sold" ? `<button type="button" class="ib pri" style="height:32px;font-size:12px;padding:0 10px" data-lcsell="${esc(p.car_id)}::${esc(p.part_key)}">Log Sale</button>` : `<span class="chip good">Sold ✓</span>`}</td>
      </tr>`).join("")}</tbody></table></div>` : `<div class="box" style="text-align:center;color:var(--mute);padding:32px">No parts in this bucket yet. Pull parts from any car (or switch filter to <b>Still On Car</b>) to stock your warehouse!</div>`;
    bindPartControls(bodyEl, parts);
  }

  function renderWorkspace() {
    const isLc = workspace !== "catalog" && ctx?.isEditor() && window.VAL?.ready;
    document.body.classList.toggle("lc-mode", isLc);
    document.querySelectorAll("#lcNavBar [data-lcnav]").forEach(b => b.setAttribute("aria-selected", String(b.dataset.lcnav === workspace)));
    let host = document.getElementById("lcHost");
    if (!isLc) { if (host) host.hidden = true; return; }
    if (!host) {
      host = document.createElement("div");
      host.id = "lcHost";
      host.className = "wrap lc-host";
      document.getElementById("grid")?.insertAdjacentElement("afterend", host);
    }
    host.hidden = false;
    const esc = ctx.esc;

    if (!ready) {
      host.innerHTML = `<div class="box" style="margin-top:16px"><h3>Activate Full Lifecycle &amp; Warehouse Tracking</h3>
        <p class="hint" style="margin:0">Run <code>app/live/setup4_lifecycle.sql</code> once in your Supabase SQL Editor to enable real-time Yard Pipeline stages, Pulled Parts Warehouse bins, MVI / Repair checklists, and Yard P&amp;L across you, Ari, and Moss. All 83 cars start cleanly <b>In Yard ($0)</b>.</p></div>`;
      return;
    }

    const cars = ownedCars();
    let realized = 0, stockVal = 0, stockCnt = 0, activeBay = 0, yardBase = 0, processed = 0;
    for (const c of cars) {
      const m = metrics(c);
      realized += m.realizedCash;
      stockVal += m.stockedValue;
      stockCnt += m.stocked.length;
      if (["dismantling","recon_repair"].includes(m.st.lifecycle_stage)) activeBay++;
      if (m.st.lifecycle_stage === "in_yard") yardBase += Math.max(m.ve?.scrapWhole || 0, m.ve?.netDismantle || 0);
      else processed++;
    }

    const kpiHTML = `<div class="lc-kpis">
      <div class="lc-kpi acc"><b>${CAD(realized)}</b><span>Realized Net Cash</span><small>Parts + flips + scrap − repair</small></div>
      <div class="lc-kpi"><b style="color:var(--teal,#0e676a)">${CAD(stockVal)}</b><span>Pulled Parts In Stock</span><small>${stockCnt} tagged parts in bins</small></div>
      <div class="lc-kpi"><b style="color:var(--warn)">${activeBay} <small style="display:inline;color:var(--mute)">cars</small></b><span>Active In Bays &amp; Shop</span><small>Stripping + MVI / Repair</small></div>
      <div class="lc-kpi"><b>${CAD(yardBase)}</b><span>Untouched In Yard</span><small>Remaining live Car-Part baseline</small></div>
      <div class="lc-kpi"><b>${processed} / ${cars.length}</b><span>Vehicles In Workflow</span><small>Synced live in Supabase</small></div>
    </div>`;

    if (workspace === "pipeline") {
      const counts = Object.fromEntries(STAGES.map(s => [s.id, 0]));
      cars.forEach(c => counts[getState(c).lifecycle_stage]++);
      host.innerHTML = `${kpiHTML}
        <div class="lc-tb">
          <div class="lc-tbrow">
            <input id="lcQ" class="lc-qin" type="search" aria-label="Search yard pipeline" value="${esc(lcSearch)}" placeholder="Search unit, car, VIN, bin, or buyer model (Tucson, Kona, Fusion)...">
            <div class="seg2 lc-pvseg"><button type="button" data-lcpv="cards" aria-pressed="${pipeView==="cards"}">Cards</button><button type="button" data-lcpv="kanban" aria-pressed="${pipeView==="kanban"}">Kanban</button><button type="button" data-lcpv="table" aria-pressed="${pipeView==="table"}">Table</button></div>
          </div>
          <div class="lc-pills">
            <button type="button" class="val-tpill" data-lcsf="all" aria-pressed="${stageFilter==="all"}">All (${cars.length})</button>
            ${STAGES.map(s => `<button type="button" class="val-tpill" data-lcsf="${s.id}" aria-pressed="${stageFilter===s.id}">${s.short} (${counts[s.id]})</button>`).join("")}
          </div>
        </div><div id="lcBody"></div>`;
      host.querySelector("#lcQ").oninput = e => { lcSearch = e.target.value; renderPipelineResults(host, cars); };
      host.querySelectorAll("[data-lcpv]").forEach(b => b.onclick = () => { pipeView = b.dataset.lcpv; renderWorkspace(); });
      host.querySelectorAll("[data-lcsf]").forEach(b => b.onclick = () => { stageFilter = b.dataset.lcsf; renderWorkspace(); });
      renderPipelineResults(host, cars);
    } else if (workspace === "warehouse") {
      const parts = allParts();
      const cnt = id => id === "active" ? parts.filter(p => ["pulled","in_stock","listed"].includes(p.part_status)).length : id === "all" ? parts.length : parts.filter(p => p.part_status === id).length;
      host.innerHTML = `${kpiHTML}
        <div class="lc-tb">
          <div class="lc-tbrow"><input id="lcQ" class="lc-qin" type="search" aria-label="Search parts warehouse" value="${esc(lcSearch)}" placeholder="Search SKU, OEM #, Shelf Bin, Part, or Cross-Model Buyer (Tucson, Kona, Fusion, 370Z)..."></div>
          <div class="lc-pills">${[["active","In Warehouse"],["in_stock","In Stock (Bin)"],["listed","Listed"],["sold","Sold"],["on_car","Still On Car"],["all","All Parts"]].map(([id,lbl]) =>
            `<button type="button" class="val-tpill" data-lcpf="${id}" aria-pressed="${partFilter===id}">${lbl} (${cnt(id)})</button>`).join("")}</div>
        </div><div id="lcBody"></div>`;
      host.querySelector("#lcQ").oninput = e => { lcSearch = e.target.value; renderWarehouseResults(host, parts); };
      host.querySelectorAll("[data-lcpf]").forEach(b => b.onclick = () => { partFilter = b.dataset.lcpf; renderWorkspace(); });
      renderWarehouseResults(host, parts);
    } else if (workspace === "bays") {
      const strip = cars.filter(c => getState(c).lifecycle_stage === "dismantling");
      const mvi = cars.filter(c => ["recon_repair","ready_for_sale"].includes(getState(c).lifecycle_stage));
      host.innerHTML = `${kpiHTML}<div class="lc-bays">
        <div class="box"><h3>Dismantling Bays <small>${strip.length} active</small></h3>
          ${strip.length ? strip.map(c => { const m = metrics(c); return `<div class="lc-bcard" tabindex="0" role="button" data-lcopen="${esc(c.id)}"><b>${esc(c.id)} · ${esc(ymmSafe(c))}</b><small>${esc(m.progLabel)}</small><div class="lc-ptrack"><div class="lc-pfill work" style="width:${m.progPct}%"></div></div></div>`; }).join("") : `<p class="hint">No cars in dismantling bays yet. Move a car to <b>In Bay</b> from Yard Pipeline.</p>`}</div>
        <div class="box"><h3>MVI / Repair &amp; Flip Shop <small>${mvi.length} active</small></h3>
          ${mvi.length ? mvi.map(c => { const m = metrics(c); return `<div class="lc-bcard" tabindex="0" role="button" data-lcopen="${esc(c.id)}"><b>${esc(c.id)} · ${esc(ymmSafe(c))}</b><small>${esc(m.progLabel)} · Repair spend ${CAD(m.st.repair_spend_cad)}</small><div class="lc-ptrack"><div class="lc-pfill recon" style="width:${m.progPct}%"></div></div></div>`; }).join("") : `<p class="hint">No cars in MVI / Repair right now.</p>`}</div>
      </div>`;
      host.querySelectorAll("[data-lcopen]").forEach(el => {
        el.onclick = () => openCarLifecycle(el.dataset.lcopen);
        el.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openCarLifecycle(el.dataset.lcopen); } };
      });
    } else if (workspace === "pnl") {
      const parts = allParts(), soldP = parts.filter(p => p.part_status === "sold");
      const activeC = cars.filter(c => getState(c).lifecycle_stage !== "in_yard");
      const pRev = soldP.reduce((s, p) => s + p.sold_cad, 0);
      const fRev = cars.reduce((s, c) => s + getState(c).sold_whole_cad, 0);
      const sRev = cars.reduce((s, c) => s + getState(c).hulk_scrap_cad, 0);
      const rCost = cars.reduce((s, c) => s + getState(c).repair_spend_cad, 0);
      const maxR = Math.max(pRev, fRev, sRev, rCost, 1000);
      host.innerHTML = `${kpiHTML}<div class="lc-bays">
        <div class="box"><h3>Active &amp; Closed Vehicles P&amp;L (${activeC.length})</h3>
          ${activeC.length ? `<div class="twrap lc-pnlwrap" style="border:0"><table class="inv val-tbl lc-pnltbl"><thead><tr><th>Vehicle</th><th>Stage</th><th class="num">Realized</th><th class="num">In Stock</th><th class="num">Repair</th></tr></thead>
            <tbody>${activeC.map(c => { const m = metrics(c); return `<tr data-lcopen="${esc(c.id)}"><td class="lc-pnl-car"><b>${esc(c.id)} · ${esc(ymmSafe(c))}</b></td><td class="lc-pnl-st"><span class="lc-sbadge st-${m.st.lifecycle_stage}">${STAGE_MAP[m.st.lifecycle_stage].short}</span></td><td class="num lc-pnl-m" data-lbl="Realized" style="color:var(--good)"><b>${CAD(m.realizedCash)}</b></td><td class="num lc-pnl-m" data-lbl="In Stock">${CAD(m.stockedValue)}</td><td class="num lc-pnl-m" data-lbl="Repair" style="color:var(--bad)">${m.st.repair_spend_cad ? "-" + CAD(m.st.repair_spend_cad) : "—"}</td></tr>`; }).join("")}</tbody></table></div>` : `<p class="hint">All 83 cars are currently untouched <b>In Yard ($0)</b>. Move cars into bays, pull parts, or log sales to populate live P&amp;L.</p>`}</div>
        <div class="box"><h3>Revenue Streams (CAD)</h3>
          <div class="lc-chbar">
            <div><span>Whole Flips</span><div class="tr"><i style="width:${fRev/maxR*100}%;background:var(--info)"></i></div><b>${CAD(fRev)}</b></div>
            <div><span>Parts Sold</span><div class="tr"><i style="width:${pRev/maxR*100}%;background:var(--good)"></i></div><b>${CAD(pRev)}</b></div>
            <div><span>Scrap Tickets</span><div class="tr"><i style="width:${sRev/maxR*100}%;background:#666"></i></div><b>${CAD(sRev)}</b></div>
            <div><span>Repair Spend</span><div class="tr"><i style="width:${rCost/maxR*100}%;background:var(--bad)"></i></div><b style="color:var(--bad)">-${CAD(rCost)}</b></div>
          </div></div>
      </div>`;
      host.querySelectorAll("[data-lcopen]").forEach(el => el.onclick = () => openCarLifecycle(el.dataset.lcopen));
    }
  }

  function openCarLifecycle(carId) {
    const car = (ctx?.getCars() || []).find(c => c.id === carId);
    if (car) ctx.openCarTab(car, "Lifecycle");
  }

  function bindPartControls(root, partsList, onDone) {
    const findP = key => { const [cid, pk] = key.split("::"); return partsList.find(x => x.car_id === cid && x.part_key === pk); };
    root.querySelectorAll("[data-lcopen]").forEach(b => b.onclick = () => openCarLifecycle(b.dataset.lcopen));
    root.querySelectorAll("[data-lcoem]").forEach(inp => inp.onchange = async () => { const p = findP(inp.dataset.lcoem); if (p && await savePart(p, { oem_part_number: inp.value.trim() })) ctx.toast("OEM # saved"); });
    root.querySelectorAll("[data-lcbin]").forEach(inp => inp.onchange = async () => { const p = findP(inp.dataset.lcbin); if (p && await savePart(p, { warehouse_bin: inp.value.trim() })) ctx.toast("Bin saved"); });
    root.querySelectorAll("[data-lcpst]").forEach(sel => sel.onchange = async () => {
      const p = findP(sel.dataset.lcpst); if (!p) return;
      if (sel.value === "sold") return promptSale(p, onDone);
      const bin = ["pulled","in_stock","listed"].includes(sel.value) && !p.warehouse_bin ? "Shelf A-01" : p.warehouse_bin;
      if (await savePart(p, { part_status: sel.value, warehouse_bin: bin })) { ctx.toast("Status updated"); onDone ? onDone() : renderNav(); }
    });
    root.querySelectorAll("[data-lcsell]").forEach(b => b.onclick = () => { const p = findP(b.dataset.lcsell); if (p) promptSale(p, onDone); });
  }

  function promptSale(p, onDone) {
    const esc = ctx.esc;
    let sd = document.getElementById("lcSaleDlg");
    if (!sd) {
      sd = document.createElement("dialog");
      sd.id = "lcSaleDlg";
      sd.className = "small";
      document.body.appendChild(sd);
    }
    sd.innerHTML = `<h2 style="margin:0;font-size:18px">Log Part Sale</h2>
      <p style="margin:0;font-size:13px;color:var(--mute)"><b>${esc(p.part_name)}</b> · ${esc(p.sku)} (${esc(p.carLabel)})</p>
      <form id="lcSaleF" style="display:grid;gap:11px;margin-top:4px">
        <label style="display:grid;gap:4px;font-size:13px;color:var(--mute)">Actual Sale Price (CAD)
          <input name="price" type="number" inputmode="decimal" step="any" required value="${p.ask_cad || ""}" placeholder="e.g. 2100">
        </label>
        <label style="display:grid;gap:4px;font-size:13px;color:var(--mute)">Sales Channel
          <select name="channel" style="max-width:none;width:100%">
            <option>Halifax Local / Shop</option>
            <option>FB Marketplace / Kijiji</option>
            <option>Car-Part.com Maritime</option>
            <option>Online OEM Shipped</option>
          </select>
        </label>
        <label style="display:grid;gap:4px;font-size:13px;color:var(--mute)">Buyer / Shop Name
          <input name="buyer" value="Halifax Local Buyer" placeholder="e.g. Steele Collision">
        </label>
        <div class="row" style="justify-content:flex-end;margin-top:4px">
          <button type="button" class="ib" id="lcSaleNo">Cancel</button>
          <button class="ib pri" id="lcSaleOk">Confirm Sale</button>
        </div>
      </form>`;
    sd.showModal();
    const pIn = sd.querySelector('input[name="price"]');
    if (pIn) { pIn.focus(); pIn.select(); }
    const cancel = () => { sd.close(); onDone ? onDone() : renderNav(); };
    sd.oncancel = e => { e.preventDefault(); cancel(); };
    sd.querySelector("#lcSaleNo").onclick = cancel;
    sd.querySelector("#lcSaleF").onsubmit = async e => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const price = Number(fd.get("price")) || 0;
      const channel = String(fd.get("channel") || "Halifax Local / Direct");
      const buyer = String(fd.get("buyer") || "Halifax Local Buyer").trim();
      sd.querySelector("#lcSaleOk").disabled = true;
      const ok = await savePart(p, { part_status: "sold", sold_cad: price, sold_channel: channel, sold_buyer: buyer, sold_at: new Date().toISOString().slice(0, 10) });
      sd.close();
      if (ok) { ctx.toast(`Logged sale: ${CAD(price)}`); onDone ? onDone() : renderNav(); }
    };
  }

  function renderCarTab(c) {
    const esc = ctx.esc;
    if (!ready) return `<div class="box"><h3>Lifecycle &amp; Pulled Parts</h3><p class="hint" style="margin:0">Run <code>app/live/setup4_lifecycle.sql</code> in Supabase to track dismantling bays, shelf bins, MVI / Repair checklists, and live sales.</p></div>`;
    const m = metrics(c);
    return `
      <div class="box">
        <h3>Vehicle Lifecycle Stage <small>Saves live to Supabase for you, Ari &amp; Moss</small></h3>
        <div class="seg" id="lcStepper">${STAGES.map(s => `<button type="button" data-lcset="${s.id}" aria-pressed="${m.st.lifecycle_stage===s.id}">${s.short}</button>`).join("")}</div>
      </div>
      <div class="split">
        <div class="box">
          <h3>Live Progress &amp; P&amp;L</h3>
          <div class="lc-phead" style="margin-bottom:5px"><span>${esc(m.progLabel)}</span><b>${m.progPct}%</b></div>
          <div class="lc-ptrack" style="height:9px;margin-bottom:12px"><div class="lc-pfill sold" style="width:${Math.round(m.sold.length/m.total*100)}%"></div><div class="lc-pfill stock" style="width:${Math.round(m.stocked.length/m.total*100)}%"></div></div>
          <div class="val-m3row lc-m3row">
            <div><span>Realized</span><b style="color:var(--good)">${CAD(m.realizedCash)}</b></div>
            <div><span>In Stock</span><b>${CAD(m.stockedValue)}</b></div>
            <div><span>Scrap Ticket</span><b>${CAD(m.st.hulk_scrap_cad)}</b></div>
          </div>
          <div class="fgrid" style="margin-top:10px">
            <label class="fv"><span>Bay / Yard Spot</span><input id="lcBayIn" value="${esc(m.st.bay_or_spot)}" placeholder="Bay 1 / Row A-4"></label>
            <label class="fv"><span>Scrap Hulk Ticket ($)</span><input id="lcHulkIn" type="number" value="${m.st.hulk_scrap_cad}"></label>
          </div>
        </div>
        <div class="box">
          <h3>${["recon_repair","ready_for_sale","closed_sold"].includes(m.st.lifecycle_stage) ? "MVI / Repair Checklist" : "Shop Notes &amp; Quick Actions"}</h3>
          ${["recon_repair","ready_for_sale","closed_sold"].includes(m.st.lifecycle_stage) ? `
            <div style="display:grid;gap:6px">${RECON_STEPS.map((t, i) => `<label class="ck" style="min-height:34px"><input type="checkbox" data-lcrec="${i}" ${m.st.recon_done.includes(i)?"checked":""}><span>${t}</span></label>`).join("")}</div>
            <div class="fgrid" style="margin-top:8px">
              <label class="fv"><span>Repair Spend ($)</span><input id="lcRepIn" type="number" value="${m.st.repair_spend_cad}"></label>
              <label class="fv"><span>Sold Whole ($)</span><input id="lcSoldWIn" type="number" value="${m.st.sold_whole_cad}"></label>
            </div>
          ` : `
            <div class="row" style="margin-bottom:10px">
              <button type="button" class="ib pri" id="lcPullAll" style="height:34px;font-size:12.5px">Pull All → In Stock</button>
              <button type="button" class="ib" id="lcHulkDone" style="height:34px;font-size:12.5px">Hulk Crushed · Keep Parts</button>
            </div>
            <label class="fv wide"><span>Shop / Bay Notes</span><textarea id="lcNotesIn" rows="3">${esc(m.st.shop_notes)}</textarea></label>
          `}
        </div>
      </div>
      <div class="box">
        <h3>Pulled Parts Inventory (${m.cp.length} Parts)</h3>
        ${m.cp.length ? `<div class="twrap lc-ptwrap" style="border:0"><table class="inv val-tbl lc-ptbl" style="min-width:660px"><thead><tr><th>SKU &amp; Part</th><th>OEM #</th><th>Bin</th><th>Status</th><th class="num">Ask / Sold</th><th>Action</th></tr></thead>
          <tbody>${m.cp.map(p => `<tr>
            <td class="lc-pt-head"><div class="lc-pt-title"><span class="mono" style="font-size:11px;color:var(--mute)">${esc(p.sku)}</span><div style="font-weight:700">${esc(p.part_name)}</div></div><div class="lc-pt-mprice">${p.part_status==="sold" ? `<b style="color:var(--good)">${CAD(p.sold_cad)}</b>` : `<b>${CAD(p.ask_cad)}</b>`}</div></td>
            <td class="lc-pt-oem" data-lbl="OEM #"><input class="lc-in" data-lcoem="${esc(p.car_id)}::${esc(p.part_key)}" value="${esc(p.oem_part_number)}" placeholder="OEM #"></td>
            <td class="lc-pt-bin" data-lbl="Bin"><input class="lc-in sm" data-lcbin="${esc(p.car_id)}::${esc(p.part_key)}" value="${esc(p.warehouse_bin)}" placeholder="Bin"></td>
            <td class="lc-pt-st"><select class="lc-qsel" aria-label="Part status for ${esc(p.part_name)}" data-lcpst="${esc(p.car_id)}::${esc(p.part_key)}">${PART_STATUSES.map(st => `<option value="${st.id}" ${st.id===p.part_status?"selected":""}>${st.label}</option>`).join("")}</select></td>
            <td class="num lc-pt-dprice">${p.part_status==="sold" ? `<b style="color:var(--good)">${CAD(p.sold_cad)}</b>` : `<b>${CAD(p.ask_cad)}</b>`}</td>
            <td class="lc-pt-act">${p.part_status!=="sold" ? `<button type="button" class="ib pri" style="height:30px;font-size:12px;padding:0 10px" data-lcsell="${esc(p.car_id)}::${esc(p.part_key)}">Log Sale</button>` : `<span class="chip good">Sold ✓</span>`}</td>
          </tr>`).join("")}</tbody></table></div>` : `<p class="hint">Link this car to a platform family on the Valuation tab to track individual parts.</p>`}
      </div>
    `;
  }

  function bindCarTab(c, dlg) {
    if (!ready || !ctx?.isEditor()) return;
    const red = () => { renderNav(); ctx.redraw(c); };
    dlg.querySelectorAll("[data-lcset]").forEach(b => b.onclick = async () => { await setStage(c.id, b.dataset.lcset); red(); });
    const wire = (id, fn) => { const el = dlg.querySelector("#" + id); if (el) el.onchange = async e => { if (await saveLifecycle(c.id, fn(e.target.value))) { ctx.toast("Saved"); red(); } }; };
    wire("lcBayIn", v => ({ bay_or_spot: v.trim() || null }));
    wire("lcHulkIn", v => ({ hulk_scrap_cad: +v || 0 }));
    wire("lcRepIn", v => ({ repair_spend_cad: +v || 0 }));
    wire("lcSoldWIn", v => ({ sold_whole_cad: +v || 0, ...(+v > 0 ? { lifecycle_stage: "closed_sold" } : {}) }));
    wire("lcNotesIn", v => ({ shop_notes: v }));
    dlg.querySelectorAll("[data-lcrec]").forEach(cb => cb.onchange = async () => {
      const idx = +cb.dataset.lcrec, cur = getState(c).recon_done;
      const next = cb.checked ? [...new Set([...cur, idx])] : cur.filter(x => x !== idx);
      if (await saveLifecycle(c.id, { recon_done: next })) red();
    });
    const pa = dlg.querySelector("#lcPullAll");
    if (pa) pa.onclick = async () => {
      const ps = getCarParts(c).filter(p => p.part_status === "on_car");
      for (let i = 0; i < ps.length; i++) await savePart(ps[i], { part_status: "in_stock", warehouse_bin: ps[i].warehouse_bin || `Shelf B-${i+1}` });
      await saveLifecycle(c.id, { lifecycle_stage: "dismantling" });
      ctx.toast(`${ps.length} parts moved to warehouse`); red();
    };
    const hd = dlg.querySelector("#lcHulkDone");
    if (hd) hd.onclick = async () => {
      const cur = getState(c);
      await saveLifecycle(c.id, { lifecycle_stage: "stripped_stocked", hulk_scrap_cad: cur.hulk_scrap_cad || 250 });
      ctx.toast("Hulk logged — pulled parts kept in stock"); red();
    };
    bindPartControls(dlg, getCarParts(c), red);
  }

  return { init, refresh, get ready() { return ready; }, renderNav, renderCarTab, bindCarTab };
})();
