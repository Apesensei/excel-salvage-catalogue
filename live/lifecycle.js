// Editor-only Parts-Shop Lifecycle Inventory OS (Vehicles Stage Filter/Kanban, Parts Warehouse, P&L & Sales Ledger).
// Excel Auto Salvage Halifax — Whole-Car Batch Teardown, Unified Parts Warehouse, Nova Scotia 14% HST & True Net P&L.
// Strictly Supabase-backed (vehicle_lifecycle + pulled_parts_inventory); all vehicles start cleanly "In Yard" ($0).
window.LC = (() => {
  let ctx = null;
  let ready = false;
  const LC_TABLE = "vehicle_lifecycle";
  const PPI_TABLE = "pulled_parts_inventory";
  const CVP_TABLE = "car_verified_parts";
  const lcMap = new Map();      // car_id -> vehicle_lifecycle row
  const invMap = new Map();     // `${car_id}::${part_key}` -> pulled_parts_inventory row
  const cvpMap = new Map();     // car_id -> array of car_verified_parts rows
  const missingCols = { [LC_TABLE]: new Set(), [PPI_TABLE]: new Set() };
  const warnedMissingSchema = new Set();
  const splittingCars = new Set();
  const tearingDownCars = new Set();

  let workspace = "vehicles";   // vehicles | warehouse | pnl
  let stageFilter = "all";
  let partFilter = "active";    // active | all_cars | unlisted | listed | stale | sold | scrapped
  let whCatFilter = "all";
  let whCarFilter = "all";
  let pnlRange = "all";         // all | month | week | today
  let lcSearch = "";
  let inlineTeardownCarId = null;
  let hashInitialized = false;
  let docBound = false;
  let buyerDebounce = null;
  let rtChannel = null;
  let rtTimer = null;
  let rtPending = false;

  const NS_HST_RATE = 0.14;
  const round2 = n => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
  const CAD = n => {
    const r = Math.round(Number(n || 0));
    return (r < 0 ? "-$" : "$") + Math.abs(r).toLocaleString("en-CA");
  };
  const CAD2 = n => {
    const r = round2(Number(n || 0));
    return (r < 0 ? "-$" : "$") + Math.abs(r).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };
  const skuTag = carId => String(carId || "0").replace(/[^A-Z0-9]/gi, "").toUpperCase() || "0";
  function clampOdometer(val) {
    if (val === null || val === undefined || val === "") return null;
    const n = Number(val);
    if (!Number.isFinite(n)) return null;
    const i = Math.round(n);
    return i >= 0 && i <= 5000000 ? i : null;
  }
  const todayISO = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  function daysInStock(p) {
    const ts = Date.parse(p?.stocked_at || p?.updated_at || "");
    if (!Number.isFinite(ts)) return 0;
    return Math.max(0, Math.floor((Date.now() - ts) / 86400000));
  }
  function safeImgUrl(url) {
    const s = String(url || "").trim();
    if (!s) return "";
    if (/^(https?:\/\/|data:image\/(?:jpeg|jpg|png|webp|gif);base64,|\/(?![\/\\])|\.\.?\/|img\/)/i.test(s)) return s;
    return "";
  }

  const STAGES = [
    { id: "in_yard",          label: "In Yard (At Excel Towing)",  short: "In Yard",       color: "#686762" },
    { id: "stripped_stocked", label: "Dismantled · Parts Stocked", short: "Parts Stocked", color: "#0e676a" },
    { id: "recon_repair",     label: "MVI / Repair",               short: "MVI / Repair",  color: "#184a8a" },
    { id: "ready_for_sale",   label: "Listed Whole (Flip)",        short: "Listed Whole",  color: "#1c6b34" },
    { id: "crush_queued",     label: "Crush Queue",                short: "Crush Queue",   color: "#ae231c" },
    { id: "closed_sold",      label: "Closed · Sold",              short: "Closed Sold",   color: "#1c6b34" },
    { id: "crushed",          label: "Crushed · Gone",             short: "Crushed",       color: "#555555" },
  ];
  const STAGE_MAP = Object.fromEntries(STAGES.map(s => [s.id, s]));

  function normalizeStage(s) {
    if (s === "dismantling") return "stripped_stocked";
    return STAGE_MAP[s] ? s : "in_yard";
  }

  function normalizeWorkspace(ws) {
    if (ws === "warehouse" || ws === "pnl" || ws === "vehicles") return ws;
    if (ws === "catalog" || ws === "pipeline") return "vehicles";
    return "vehicles";
  }

  const PART_STATUSES = [
    { id: "in_stock", label: "In Stock (Unlisted)" },
    { id: "listed",   label: "Listed (Ads Live)" },
    { id: "sold",     label: "Sold" },
    { id: "scrapped", label: "Damaged / Bad" },
  ];

  function normalizePartStatus(s) {
    if (s === "pulled") return "in_stock";
    if (s === "on_car" || s === "in_stock" || s === "listed" || s === "sold" || s === "scrapped") return s;
    return "in_stock";
  }

  function partStatusLabel(st) {
    const norm = normalizePartStatus(st);
    if (norm === "on_car") return "On Car · In Yard";
    return PART_STATUSES.find(x => x.id === norm)?.label || norm;
  }

  const ARA_GRADES = [
    "A · Clean (0-1u)",
    "B · Minor (1-3u)",
    "C · Rough (>3u)",
    "Untested",
    "Core Only",
    "Damaged",
  ];

  const AD_CHANNELS = [
    { id: "FB",     label: "FB",     full: "FB Marketplace" },
    { id: "Kijiji", label: "Kijiji", full: "Kijiji" },
    { id: "CP",     label: "CP",     full: "Car-Part.com" },
    { id: "eBay",   label: "eBay",   full: "eBay Motors" },
  ];

  const PART_CATEGORIES = [
    "Body & Doors",
    "Drivetrain",
    "Lighting",
    "Wheels & Tires",
    "Electrical & Modules",
    "Interior & SRS",
    "Catalytic & Core",
    "Suspension & Steering",
    "Other",
  ];

  const HOLLANDER_PRESETS = [
    { name: "Catalytic Converter", cat: "Catalytic & Core",      ask: 450 },
    { name: "Door, Front LH",      cat: "Body & Doors",          ask: 350 },
    { name: "Door, Rear LH",       cat: "Body & Doors",          ask: 325 },
    { name: "Door, Rear RH",       cat: "Body & Doors",          ask: 325 },
    { name: "Wheels (Set of 4)",   cat: "Wheels & Tires",        ask: 450 },
    { name: "Taillight LH",        cat: "Lighting",              ask: 140 },
    { name: "Taillight RH",        cat: "Lighting",              ask: 140 },
    { name: "Mirror LH",           cat: "Body & Doors",          ask: 110 },
    { name: "Mirror RH",           cat: "Body & Doors",          ask: 110 },
    { name: "Alternator",          cat: "Electrical & Modules",  ask: 125 },
    { name: "Starter",             cat: "Electrical & Modules",  ask: 110 },
    { name: "ECM / Computer",      cat: "Electrical & Modules",  ask: 225 },
    { name: "Instrument Cluster",  cat: "Electrical & Modules",  ask: 165 },
    { name: "Radio / Screen",      cat: "Interior & SRS",        ask: 250 },
    { name: "Steering Rack",       cat: "Suspension & Steering", ask: 260 },
    { name: "Front Bumper",        cat: "Body & Doors",          ask: 380 },
    { name: "Hood",                cat: "Body & Doors",          ask: 320 },
    { name: "Airbag, Driver",      cat: "Interior & SRS",        ask: 225 },
    { name: "Airbag, Passenger",   cat: "Interior & SRS",        ask: 250 },
    { name: "Seats (Set)",         cat: "Interior & SRS",        ask: 350 },
  ];

  const TEARDOWN_EXTRA_PRESETS = [
    "Catalytic Converter",
    "Alternator",
    "Starter",
    "ECM / Computer",
    "Steering Rack",
    "Airbag, Driver",
    "Seats (Set)",
  ];

  const MECHANICS = ["Unassigned", "Rene", "Maz", "Aryan", "Saeid"];
  const PAYMENT_METHODS = ["E-Transfer", "Cash", "Card / POS", "Shop Account (Net 30)"];
  const SALE_CHANNELS = ["Halifax Walk-In / Shop", "FB Marketplace", "Kijiji", "Car-Part.com Maritime", "Online OEM Shipped"];
  const WARRANTY_TERMS = ["30-Day Standard Replacement", "90-Day Drivetrain Warranty", "As-Is / Core / Final Sale"];
  const REFUND_REASONS = ["Defective / 30-day warranty", "Wrong fitment", "Logged by mistake", "Customer cancelled"];

  const RECON_STEPS = [
    "Jump-start & compression / shift verified",
    "Excel Towing lien & NS title paperwork cleared",
    "Rocker panels, brakes & exhaust checked for NS MVI",
    "NS Motor Vehicle Inspection (MVI) sticker issued",
    "Detail wash & Marketplace / AutoTrader photos live",
  ];

  const LEGACY_PART_STATUSES = [
    ["Likely good", "s-good"],
    ["Not tested",  "s-test"],
    ["Suspect",     "s-sus"],
    ["Gone",        "s-gone"],
    ["Not seen",    "s-na"],
  ];

  const SPLIT_NOTE = "Split into individual parts";
  const DOORS_SPLIT_KEYS = ["door_fl", "door_rl", "door_rr"];
  const BOXABLE_SPLIT_KEYS = ["wheels_set", "taillight_lh", "taillight_rh", "mirror_lh", "mirror_rh", "radio_screen"];

  function bindGlobalListenersOnce() {
    if (docBound || typeof document === "undefined") return;
    docBound = true;

    // Delegated document click handler for card/kanban actions & buyer dropdown dismissal
    document.addEventListener("click", e => {
      const tdBtn = e.target.closest("[data-lcteardown]");
      if (tdBtn) {
        e.stopPropagation();
        e.preventDefault();
        const car = findCar(tdBtn.dataset.lcteardown);
        if (car) openWholeCarTeardown(car);
        return;
      }
      const whBtn = e.target.closest("[data-lcwhcar]");
      if (whBtn) {
        e.stopPropagation();
        e.preventDefault();
        openWarehouseForCar(whBtn.dataset.lcwhcar);
        return;
      }
      const drop = document.getElementById("lcBuyerDrop");
      if (drop && !drop.hidden && !e.target.closest(".lc-buyer-wrap")) {
        drop.hidden = true;
      }
    });

    // Global "/" shortcut to focus Buyer Call instant search + Escape to close dropdown
    document.addEventListener("keydown", e => {
      if (e.key === "Escape") {
        const drop = document.getElementById("lcBuyerDrop");
        if (drop && !drop.hidden) {
          drop.hidden = true;
          return;
        }
      }
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const ae = document.activeElement;
      if (ae && (/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) || ae.isContentEditable)) return;
      if (document.querySelector("dialog[open]")) return;
      const inp = document.getElementById("lcBuyerSearch");
      if (inp && ctx?.isEditor?.()) {
        e.preventDefault();
        inp.focus();
        inp.select();
      }
    });

    // Reset inline teardown mode when main car modal closes
    document.getElementById("dlg")?.addEventListener("close", () => {
      inlineTeardownCarId = null;
    });
  }

  function init(c) {
    ctx = c;
    bindGlobalListenersOnce();
  }

  function mapToCarStage(lcStage) {
    const norm = normalizeStage(lcStage);
    if (norm === "in_yard") return "In yard";
    if (norm === "closed_sold") return "Sold";
    if (norm === "crushed") return "Gone";
    return "Being worked on";
  }

  function getLaborRate() {
    if (typeof ctx?.getLaborRate === "function") return Number(ctx.getLaborRate() || 45);
    try {
      const saved = JSON.parse(localStorage.valEcon_v1 || "{}");
      if (saved.laborRate != null) return Number(saved.laborRate);
    } catch {}
    return 45;
  }

  function normalizeGrade(raw, partKey) {
    const s = String(raw || "").trim();
    if (ARA_GRADES.includes(s)) return s;
    if (/^a\b|clean/i.test(s)) return "A · Clean (0-1u)";
    if (/^b\b|minor/i.test(s)) return "B · Minor (1-3u)";
    if (/^c\b|rough/i.test(s)) return "C · Rough (>3u)";
    if (/core|bad|fail/i.test(s)) return "Core Only";
    if (/damag|^d\b/i.test(s)) return "Damaged";
    if (/untest|verify/i.test(s)) return "Untested";
    return (partKey === "engine" || partKey === "transmission") ? "Untested" : "A · Clean (0-1u)";
  }

  function inferCategory(partKey, partName) {
    const s = `${partKey || ""} ${partName || ""}`.toLowerCase();
    if (/engine|trans|diff|transfer|axle|ptu/.test(s)) return "Drivetrain";
    if (/headlight|tail|lamp|light|fog/.test(s)) return "Lighting";
    if (/wheel|rim|tire|alloy/.test(s)) return "Wheels & Tires";
    if (/cat|catalytic|core|battery/.test(s)) return "Catalytic & Core";
    if (/ecm|ecu|module|cluster|alternator|starter|radar|sensor|amp|sam/.test(s)) return "Electrical & Modules";
    if (/airbag|seat|radio|screen|infotainment|nav|srs|interior/.test(s)) return "Interior & SRS";
    if (/rack|strut|knuckle|suspension|steer/.test(s)) return "Suspension & Steering";
    if (/door|bumper|hood|fender|lid|gate|trunk|tailgate|mirror|grille|panel|hardtop/.test(s)) return "Body & Doors";
    return "Other";
  }

  async function fetchAllRows(table, orderCol = "id") {
    const all = [];
    const pageSize = 1000;
    for (let from = 0; from < 50000; from += pageSize) {
      const { data, error } = await ctx.sb.from(table).select("*").order(orderCol, { ascending: true }).range(from, from + pageSize - 1);
      if (error) return { data: null, error };
      const batch = data || [];
      all.push(...batch);
      if (batch.length < pageSize) break;
    }
    return { data: all, error: null };
  }

  function populateCvpFromRows(rows) {
    cvpMap.clear();
    for (const r of rows || []) {
      if (!cvpMap.has(r.car_id)) cvpMap.set(r.car_id, []);
      cvpMap.get(r.car_id).push(r);
    }
  }

  async function refresh(opts = {}) {
    lcMap.clear(); invMap.clear();
    if (!opts.skipVerifiedParts) cvpMap.clear();
    ready = false;
    if (!ctx?.isEditor()) return;
    const valRows = window.VAL?.getAllVerifiedParts?.();
    const needCvpFetch = !opts.skipVerifiedParts && (!Array.isArray(valRows) || !valRows.length);
    const reqs = [
      fetchAllRows(LC_TABLE, "car_id"),
      fetchAllRows(PPI_TABLE, "id"),
    ];
    if (needCvpFetch) reqs.push(fetchAllRows(CVP_TABLE, "id"));
    const [lRes, pRes, cRes] = await Promise.all(reqs);
    if (lRes.error || pRes.error) { ready = false; return; }
    ready = true;
    for (const r of lRes.data || []) lcMap.set(r.car_id, r);
    for (const r of pRes.data || []) invMap.set(`${r.car_id}::${r.part_key}`, r);
    if (!opts.skipVerifiedParts) {
      if (Array.isArray(valRows) && valRows.length) populateCvpFromRows(valRows);
      else if (cRes && !cRes.error && cRes.data) populateCvpFromRows(cRes.data);
    }
  }

  function getPartInventory(carId, partKey) {
    return invMap.get(`${carId}::${partKey}`) || null;
  }

  function getCarInventoryMap(carId) {
    const m = new Map();
    const prefix = `${carId}::`;
    for (const [k, v] of invMap.entries()) {
      if (k.startsWith(prefix)) m.set(v.part_key, v);
    }
    return m;
  }

  function updatePartCache(carId, partKey, patch) {
    const key = `${carId}::${partKey}`;
    const cur = invMap.get(key);
    if (!cur) return false;
    invMap.set(key, { ...cur, ...patch });
    return true;
  }

  // Defensive upsert: automatically strips any column not yet migrated (e.g. setup6 / setup7)
  async function safeUpsert(table, rawRow, onConflict) {
    const payload = { ...rawRow };
    for (const col of missingCols[table]) delete payload[col];
    const maxAttempts = Object.keys(payload).length + 2;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const { data, error } = await ctx.sb.from(table).upsert(payload, { onConflict }).select("*").single();
      if (!error) {
        if (missingCols[table].size > 0 && !warnedMissingSchema.has(table)) {
          warnedMissingSchema.add(table);
          ctx.toast(`Some Yard OS columns are missing in "${table}" — run setup6_phase1_yard_os.sql & setup7_ux_consolidation.sql in Supabase to save all fields.`);
        }
        return { data, error: null };
      }
      const msg = String(error.message || "");
      const m = msg.match(/Could not find the '([^']+)' column/i) || msg.match(/column "([^"]+)" of relation/i);
      if (m && m[1] && Object.prototype.hasOwnProperty.call(payload, m[1])) {
        missingCols[table].add(m[1]);
        delete payload[m[1]];
        continue;
      }
      return { data: null, error };
    }
    return { data: null, error: new Error("Could not save record to " + table) };
  }

  const ymmSafe = c => [c.decoded?.year || c.decoded?.year_est, c.decoded?.make, c.decoded?.model].filter(Boolean).join(" ");
  const ownedCars = () => (ctx?.getCars() || []).filter(c => c.sheet_match?.yard_id);
  function trackedCars() {
    const cars = ctx?.getCars() || [];
    const invCarIds = new Set();
    for (const r of invMap.values()) if (r?.car_id) invCarIds.add(r.car_id);
    return cars.filter(c => c.sheet_match?.yard_id || lcMap.has(c.id) || invCarIds.has(c.id));
  }
  const findCar = carId => (ctx?.getCars() || []).find(c => c.id === carId) || null;

  function getStage(carId) {
    return normalizeStage(lcMap.get(carId)?.lifecycle_stage);
  }

  function getStageInfo(carId) {
    return STAGE_MAP[getStage(carId)] || STAGE_MAP.in_yard;
  }

  function matchStage(c) {
    if (!ready || !ctx?.isEditor?.() || stageFilter === "all") return true;
    if (!c) return false;
    if (!c.sheet_match?.yard_id && !lcMap.has(c.id)) return false;
    return getStage(c.id) === stageFilter;
  }

  function getWorkspace() {
    return workspace;
  }

  function buildWorkspaceHash(ws) {
    if (ws === "warehouse") {
      return whCarFilter && whCarFilter !== "all"
        ? `#warehouse?car=${encodeURIComponent(whCarFilter)}`
        : "#warehouse";
    }
    return `#${ws}`;
  }

  function syncWorkspaceHash(ws) {
    if (typeof history === "undefined" || typeof location === "undefined") return;
    const target = buildWorkspaceHash(ws);
    if (location.hash !== target) {
      try { history.replaceState(null, "", target); } catch {}
    }
  }

  function setWorkspace(ws, opts = {}) {
    const next = normalizeWorkspace(ws);
    workspace = next;
    hashInitialized = true;
    if (opts.car !== undefined) {
      whCarFilter = opts.car || "all";
    }
    if (opts.resetSearch !== false) {
      lcSearch = "";
    }
    try { localStorage.setItem("excel_v1_tab", workspace); } catch {}
    if (!opts.skipHash) {
      syncWorkspaceHash(workspace);
    }
    renderNav();
    if (!opts.skipCtxRender && workspace === "vehicles") {
      ctx?.render?.();
    }
  }

  function openWarehouseForCar(carId) {
    whCatFilter = "all";
    whCarFilter = carId || "all";
    partFilter = "active";
    lcSearch = "";
    setWorkspace("warehouse", { car: carId });
  }

  function isCarHash(pathPart) {
    if (!pathPart) return false;
    if (pathPart.toLowerCase().startsWith("car/")) return true;
    let decoded = pathPart;
    try { decoded = decodeURIComponent(pathPart); } catch {}
    const cars = ctx?.getCars?.() || [];
    return cars.some(c => c.id === pathPart || c.id === decoded);
  }

  function restoreSavedOrCurrentWorkspace() {
    let savedTab = null;
    try { savedTab = localStorage.getItem("excel_v1_tab"); } catch {}
    if (["vehicles", "warehouse", "pnl"].includes(savedTab)) {
      workspace = savedTab;
    } else if (savedTab === "catalog" || savedTab === "pipeline") {
      workspace = "vehicles";
    }
    return workspace;
  }

  function applyHash(isBoot = false) {
    if (typeof location === "undefined") return workspace;
    const raw = String(location.hash || "").replace(/^#/, "");
    const qIdx = raw.indexOf("?");
    const pathPart = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
    const queryPart = qIdx >= 0 ? raw.slice(qIdx + 1) : "";
    const lower = pathPart.toLowerCase();

    if (lower === "warehouse") {
      const params = new URLSearchParams(queryPart);
      const carParam = params.get("car");
      whCarFilter = carParam || "all";
      if (carParam) {
        whCatFilter = "all";
        partFilter = "active";
      }
      setWorkspace("warehouse", { skipHash: true, skipCtxRender: true });
      return "warehouse";
    }
    if (lower === "pnl") {
      setWorkspace("pnl", { skipHash: true, skipCtxRender: true });
      return "pnl";
    }
    if (lower === "vehicles" || lower === "catalog" || lower === "pipeline") {
      setWorkspace("vehicles", { skipHash: true, skipCtxRender: Boolean(isBoot) });
      return "vehicles";
    }
    if (isCarHash(pathPart)) {
      // Deep-link to a car (#car/ID or legacy #ID): keep current or saved workspace cleanly while openHash() opens the car
      if (isBoot || !hashInitialized) {
        hashInitialized = true;
        restoreSavedOrCurrentWorkspace();
      }
      renderNav();
      return workspace;
    }

    // No explicit workspace hash — on initial boot restore saved tab or smart-default
    if (isBoot || !hashInitialized) {
      hashInitialized = true;
      let savedTab = null;
      try { savedTab = localStorage.getItem("excel_v1_tab"); } catch {}
      if (["vehicles", "warehouse", "pnl"].includes(savedTab)) {
        workspace = savedTab;
      } else if (savedTab === "catalog" || savedTab === "pipeline") {
        workspace = "vehicles";
      } else {
        const hasActiveParts = ready && allParts().some(p => ["in_stock", "listed"].includes(p.part_status));
        workspace = hasActiveParts ? "warehouse" : "vehicles";
      }
      if (!raw) syncWorkspaceHash(workspace);
      renderNav();
      if (!isBoot && workspace === "vehicles") ctx?.render?.();
    }
    return workspace;
  }

  function cardActionHTML(c) {
    if (!ready || !ctx?.isEditor?.() || !c?.sheet_match?.yard_id) return "";
    const esc = ctx.esc;
    const st = getStageInfo(c.id);
    if (st.id === "in_yard") {
      return `<button type="button" class="ib pri lc-card-act" data-lcteardown="${esc(c.id)}">Dismantle &amp; Stock</button>`;
    }
    if (st.id === "stripped_stocked") {
      const stockedCount = getCarParts(c).filter(p => ["in_stock", "listed"].includes(p.part_status)).length;
      return `<button type="button" class="ib lc-card-act" data-lcwhcar="${esc(c.id)}">View Parts (${stockedCount}) &rarr;</button>`;
    }
    return "";
  }

  function getState(c) {
    const id = typeof c === "string" ? c : c.id;
    const car = typeof c === "string" ? findCar(id) : c;
    const r = lcMap.get(id);
    const acqCost = Number(r?.acquisition_cost_cad || 0);
    return {
      car_id: id,
      lifecycle_stage: normalizeStage(r?.lifecycle_stage),
      bay_or_spot: r?.bay_or_spot || car?.yard_spot || "",
      assigned_to: r?.assigned_to || "Unassigned",
      acquisition_cost_cad: acqCost,
      actual_labor_hrs: Number(r?.actual_labor_hrs || 0),
      recon_done: Array.isArray(r?.recon_done) ? r.recon_done : [],
      repair_spend_cad: Number(r?.repair_spend_cad || 0),
      ask_whole_cad: Number(r?.ask_whole_cad || 0),
      sold_whole_cad: Number(r?.sold_whole_cad || 0),
      sold_whole_hst_cad: Number(r?.sold_whole_hst_cad || 0),
      sold_whole_buyer: r?.sold_whole_buyer || "",
      sold_whole_channel: r?.sold_whole_channel || "",
      sold_whole_payment: r?.sold_whole_payment || "",
      sold_whole_at: r?.sold_whole_at || "",
      sold_whole_invoice: r?.sold_whole_invoice || "",
      hulk_scrap_cad: Number(r?.hulk_scrap_cad || 0),
      shop_notes: r?.shop_notes || "",
    };
  }

  function usedSkusForAll(excludeCarId = null) {
    const used = new Set();
    for (const r of invMap.values()) if (r?.sku) used.add(String(r.sku).toUpperCase());
    for (const c of (ctx?.getCars() || [])) {
      if (excludeCarId && c.id === excludeCarId) continue;
      const ve = window.VAL?.evalCar(c);
      if (!ve) continue;
      const idTag = skuTag(c.id);
      ve.parts.forEach((x, idx) => {
        const saved = invMap.get(`${c.id}::${x.b.part_key}`);
        used.add(String(saved?.sku || `EXC-${idTag}-${String(idx + 1).padStart(2, "0")}`).toUpperCase());
      });
    }
    return used;
  }

  function nextSku(carId, extraUsed) {
    const used = extraUsed || usedSkusForAll();
    const idTag = skuTag(carId);
    let seq = 1;
    while (seq < 9999) {
      const cand = `EXC-${idTag}-${String(seq).padStart(2, "0")}`;
      if (!used.has(cand.toUpperCase())) {
        used.add(cand.toUpperCase());
        return cand;
      }
      seq++;
    }
    return `EXC-${idTag}-${Date.now().toString().slice(-4)}`;
  }

  function nextInvoiceNo() {
    const yr = new Date().getFullYear();
    const re = new RegExp(`^EXC-${yr}-(\\d+)$`, "i");
    let maxN = 0;
    const scan = v => {
      if (!v) return;
      const m = String(v).trim().match(re);
      if (m) maxN = Math.max(maxN, parseInt(m[1], 10) || 0);
    };
    for (const r of invMap.values()) scan(r?.invoice_no);
    for (const r of lcMap.values()) scan(r?.sold_whole_invoice);
    return `EXC-${yr}-${String(maxN + 1).padStart(4, "0")}`;
  }

  function sanitizePartPhotos(arr) {
    if (!Array.isArray(arr)) return [];
    return arr
      .map(ph => {
        if (!ph) return null;
        const url = safeImgUrl(typeof ph === "string" ? ph : ph.url);
        if (!url) return null;
        return {
          path: typeof ph === "object" && ph.path ? String(ph.path) : "",
          url,
          added_at: typeof ph === "object" && ph.added_at ? String(ph.added_at) : "",
        };
      })
      .filter(Boolean);
  }

  function getCarParts(c, opts = {}) {
    if (!c) return [];
    const ve = window.VAL?.evalCar(c);
    const idTag = skuTag(c.id);
    const benchKeys = new Set();
    const out = [];

    const veBenchKeys = new Set((ve?.parts || []).map(x => x.b.part_key));
    const hasDoorSplitChildren = DOORS_SPLIT_KEYS.some(k => invMap.has(`${c.id}::${k}`) && k !== "door_fr");
    const hasBoxableSplitChildren = BOXABLE_SPLIT_KEYS.some(k => invMap.has(`${c.id}::${k}`));

    if (ve) {
      ve.parts.forEach((x, idx) => {
        const b = x.b;
        const saved = invMap.get(`${c.id}::${b.part_key}`);
        if (x.hit.kind === "major" && !saved) return;
        benchKeys.add(b.part_key);

        const isRetiredSplit =
          (saved?.part_status === "scrapped" && saved?.part_notes === SPLIT_NOTE) ||
          (b.part_key === "doors_rest" && hasDoorSplitChildren && (!saved || saved.part_status !== "sold")) ||
          (b.part_key === "boxable_bundle" && hasBoxableSplitChildren && (!saved || saved.part_status !== "sold"));

        if (isRetiredSplit && !opts.includeSplitRetired) return;

        out.push({
          sku: saved?.sku || `EXC-${idTag}-${String(idx + 1).padStart(2, "0")}`,
          car_id: c.id,
          carLabel: ymmSafe(c),
          part_key: b.part_key,
          part_name: saved?.part_name || b.part_name,
          category: saved?.category || inferCategory(b.part_key, b.part_name),
          pull_priority: b.pull_priority || "P2",
          is_custom: Boolean(saved?.is_custom),
          condition_grade: normalizeGrade(saved?.condition_grade || x.grade, b.part_key),
          oem_part_number: saved?.oem_part_number ?? (b.oem_part_number || ""),
          fits_models: saved?.fits_models?.length ? saved.fits_models : (b.fits_models || []),
          part_status: saved?.part_status ? normalizePartStatus(saved.part_status) : "on_car",
          warehouse_bin: saved?.warehouse_bin || "",
          ask_cad: Number(saved?.ask_cad != null ? saved.ask_cad : (x.mid || 0)),
          ns_comp_cad: Number(b.cp_ns_local_pin_cad || x.mid || 0),
          listed_channels: Array.isArray(saved?.listed_channels) ? saved.listed_channels : [],
          part_photos: sanitizePartPhotos(saved?.part_photos),
          stocked_at: saved?.stocked_at || saved?.updated_at || null,
          updated_at: saved?.updated_at || null,
          sold_cad: Number(saved?.sold_cad || 0),
          hst_cad: Number(saved?.hst_cad || 0),
          sold_channel: saved?.sold_channel || "",
          sold_buyer: saved?.sold_buyer || "",
          sold_at: saved?.sold_at || "",
          payment_method: saved?.payment_method || "",
          warranty_terms: saved?.warranty_terms || "",
          invoice_no: saved?.invoice_no || "",
          return_note: saved?.return_note || "",
          part_notes: saved?.part_notes || "",
          verified_status: saved?.verified_status || null,
          pricing_mode: saved?.pricing_mode || null,
          low_cad: saved?.low_cad != null ? Number(saved.low_cad) : null,
          high_cad: saved?.high_cad != null ? Number(saved.high_cad) : null,
          recommended_cad: saved?.recommended_cad != null ? Number(saved.recommended_cad) : null,
          donor_odometer_km: saved?.donor_odometer_km ?? (c.odometer_km || null),
          _saved: Boolean(saved),
        });
      });
    }

    // Include ALL V1 discrete audited parts & custom parts saved in invMap for this car
    for (const saved of invMap.values()) {
      if (saved.car_id !== c.id) continue;
      if (benchKeys.has(saved.part_key)) continue;
      if (saved.part_status === "scrapped" && saved.part_notes === SPLIT_NOTE && !opts.includeSplitRetired) continue;
      out.push({
        sku: saved.sku || nextSku(c.id),
        car_id: c.id,
        carLabel: ymmSafe(c),
        part_key: saved.part_key,
        part_name: saved.part_name || saved.part_key,
        category: saved.category || inferCategory(saved.part_key, saved.part_name),
        pull_priority: saved.part_key.startsWith("door_") ? "P2" : BOXABLE_SPLIT_KEYS.includes(saved.part_key) ? "P1" : (saved.is_custom ? "Custom" : "P2"),
        is_custom: Boolean(saved.is_custom),
        condition_grade: normalizeGrade(saved.condition_grade, saved.part_key),
        oem_part_number: saved.oem_part_number || "",
        fits_models: Array.isArray(saved.fits_models) && saved.fits_models.length ? saved.fits_models : [ymmSafe(c)].filter(Boolean),
        part_status: normalizePartStatus(saved.part_status || "in_stock"),
        warehouse_bin: saved.warehouse_bin || "",
        ask_cad: Number(saved.ask_cad || 0),
        ns_comp_cad: 0,
        listed_channels: Array.isArray(saved.listed_channels) ? saved.listed_channels : [],
        part_photos: sanitizePartPhotos(saved.part_photos),
        stocked_at: saved.stocked_at || saved.updated_at || null,
        updated_at: saved.updated_at || null,
        sold_cad: Number(saved.sold_cad || 0),
        hst_cad: Number(saved.hst_cad || 0),
        sold_channel: saved.sold_channel || "",
        sold_buyer: saved.sold_buyer || "",
        sold_at: saved.sold_at || "",
        payment_method: saved.payment_method || "",
        warranty_terms: saved.warranty_terms || "",
        invoice_no: saved.invoice_no || "",
        return_note: saved.return_note || "",
        part_notes: saved.part_notes || "",
        verified_status: saved.verified_status || null,
        pricing_mode: saved.pricing_mode || null,
        low_cad: saved.low_cad != null ? Number(saved.low_cad) : null,
        high_cad: saved.high_cad != null ? Number(saved.high_cad) : null,
        recommended_cad: saved.recommended_cad != null ? Number(saved.recommended_cad) : null,
        donor_odometer_km: saved.donor_odometer_km ?? (c.odometer_km || null),
        _saved: true,
      });
    }

    return out;
  }

  function hasUnsplitBundles(c) {
    return getCarParts(c).filter(p =>
      (p.part_key === "doors_rest" || p.part_key === "boxable_bundle") &&
      p.part_status !== "sold" && p.part_status !== "scrapped"
    );
  }

  function allParts() {
    const out = [];
    for (const c of trackedCars()) {
      const parts = getCarParts(c);
      if (c.sheet_match?.yard_id) out.push(...parts);
      else out.push(...parts.filter(p => p._saved));
    }
    return out;
  }

  function metrics(c) {
    const st = getState(c);
    const ve = window.VAL?.evalCar(c);
    const cp = getCarParts(c).filter(p => p.part_status !== "scrapped");
    const total = cp.length || 1;
    const pulled = cp.filter(p => ["in_stock", "listed", "sold"].includes(p.part_status));
    const stocked = cp.filter(p => ["in_stock", "listed"].includes(p.part_status));
    const unlisted = cp.filter(p => p.part_status === "in_stock");
    const listed = cp.filter(p => p.part_status === "listed");
    const sold = cp.filter(p => p.part_status === "sold");
    const soldPartsCash = sold.reduce((s, p) => s + Number(p.sold_cad || 0), 0);
    const soldPartsHst = sold.reduce((s, p) => s + Number(p.hst_cad || 0), 0);
    const stockedValue = stocked.reduce((s, p) => s + Number(p.ask_cad || 0), 0);
    const laborRate = getLaborRate();
    const laborCost = round2(st.actual_labor_hrs * laborRate);
    const grossSales = round2(soldPartsCash + st.sold_whole_cad + st.hulk_scrap_cad);
    const totalDirectCosts = round2(st.acquisition_cost_cad + st.repair_spend_cad + laborCost);
    const realizedCash = round2(grossSales - totalDirectCosts);
    const totalHst = round2(soldPartsHst + st.sold_whole_hst_cad);
    const estBest = ve ? ve.bestCash : 0;
    const recPath = ve ? (ve.verdict === "test" ? "Test → Flip" : ve.verdict === "flip" ? "Flip Whole" : ve.verdict === "crush" ? "Crush" : "Dismantle") : "Unpriced";

    let progPct = 0, progLabel = "Untouched at Excel Towing";
    if (st.lifecycle_stage === "stripped_stocked") {
      const denom = pulled.length || total;
      progPct = Math.round((sold.length / denom) * 100);
      progLabel = `${unlisted.length} unlisted · ${listed.length} listed · ${sold.length} sold`;
    } else if (st.lifecycle_stage === "recon_repair" || st.lifecycle_stage === "ready_for_sale") {
      progPct = Math.round((st.recon_done.length / RECON_STEPS.length) * 100);
      progLabel = st.lifecycle_stage === "ready_for_sale"
        ? `MVI Done · Listed ${st.ask_whole_cad ? CAD(st.ask_whole_cad) : ""}`
        : `MVI / Repair ${progPct}% (${st.recon_done.length}/${RECON_STEPS.length} steps)`;
    } else if (st.lifecycle_stage === "closed_sold") {
      progPct = 100;
      progLabel = `Closed · Net ${CAD(realizedCash)}`;
    } else if (st.lifecycle_stage === "crushed") {
      progPct = 100;
      progLabel = `Crushed · Scrap ${CAD(st.hulk_scrap_cad)}`;
    } else if (st.lifecycle_stage === "crush_queued") {
      progPct = 20;
      progLabel = `Crush Queue (est. ${CAD(ve?.scrapWhole || 400)})`;
    }
    return {
      st, ve, cp, total, pulled, stocked, unlisted, listed, sold,
      soldPartsCash, soldPartsHst, stockedValue, laborCost, grossSales,
      totalDirectCosts, realizedCash, totalHst, estBest, recPath, progPct, progLabel,
    };
  }

  async function saveLifecycle(carId, patch) {
    const cur = getState(carId);
    const prevStage = cur.lifecycle_stage;
    const nextStage = normalizeStage(patch.lifecycle_stage ?? cur.lifecycle_stage);
    const row = {
      car_id: carId,
      lifecycle_stage: nextStage,
      bay_or_spot: patch.bay_or_spot !== undefined ? patch.bay_or_spot : (cur.bay_or_spot || null),
      assigned_to: patch.assigned_to !== undefined ? patch.assigned_to : (cur.assigned_to && cur.assigned_to !== "Unassigned" ? cur.assigned_to : null),
      acquisition_cost_cad: patch.acquisition_cost_cad !== undefined ? Number(patch.acquisition_cost_cad || 0) : cur.acquisition_cost_cad,
      actual_labor_hrs: patch.actual_labor_hrs !== undefined ? Number(patch.actual_labor_hrs || 0) : cur.actual_labor_hrs,
      recon_done: patch.recon_done !== undefined ? patch.recon_done : cur.recon_done,
      repair_spend_cad: patch.repair_spend_cad !== undefined ? Number(patch.repair_spend_cad || 0) : cur.repair_spend_cad,
      ask_whole_cad: patch.ask_whole_cad !== undefined ? Number(patch.ask_whole_cad || 0) : cur.ask_whole_cad,
      sold_whole_cad: patch.sold_whole_cad !== undefined ? Number(patch.sold_whole_cad || 0) : cur.sold_whole_cad,
      sold_whole_hst_cad: patch.sold_whole_hst_cad !== undefined ? Number(patch.sold_whole_hst_cad || 0) : cur.sold_whole_hst_cad,
      sold_whole_buyer: patch.sold_whole_buyer !== undefined ? patch.sold_whole_buyer : (cur.sold_whole_buyer || null),
      sold_whole_channel: patch.sold_whole_channel !== undefined ? patch.sold_whole_channel : (cur.sold_whole_channel || null),
      sold_whole_payment: patch.sold_whole_payment !== undefined ? patch.sold_whole_payment : (cur.sold_whole_payment || null),
      sold_whole_at: patch.sold_whole_at !== undefined ? patch.sold_whole_at : (cur.sold_whole_at || null),
      sold_whole_invoice: patch.sold_whole_invoice !== undefined ? patch.sold_whole_invoice : (cur.sold_whole_invoice || null),
      hulk_scrap_cad: patch.hulk_scrap_cad !== undefined ? Number(patch.hulk_scrap_cad || 0) : cur.hulk_scrap_cad,
      shop_notes: patch.shop_notes !== undefined ? patch.shop_notes : cur.shop_notes,
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await safeUpsert(LC_TABLE, row, "car_id");
    if (error) { ctx.toast(ctx.why(error)); return false; }
    lcMap.set(carId, { ...row, ...data });
    if (row.lifecycle_stage !== prevStage) {
      ctx.syncCarStage?.(carId, mapToCarStage(row.lifecycle_stage));
    }
    return true;
  }

  function carResetImpact(carId) {
    const st = getState(carId);
    const savedRows = [...invMap.values()].filter(r => r.car_id === carId);
    const activeSaved = savedRows.filter(r => !(r.part_status === "scrapped" && r.part_notes === SPLIT_NOTE));
    const stockedOrCustom = activeSaved.filter(r => r.is_custom || ["in_stock", "listed", "sold"].includes(normalizePartStatus(r.part_status)));
    const soldParts = activeSaved.filter(r => r.part_status === "sold");
    const soldPartsRev = soldParts.reduce((s, r) => s + Number(r.sold_cad || 0), 0);
    const hasAssigned = Boolean(st.assigned_to && st.assigned_to !== "Unassigned");
    const hasData =
      activeSaved.length > 0 ||
      stockedOrCustom.length > 0 ||
      soldParts.length > 0 ||
      st.recon_done.length > 0 ||
      hasAssigned ||
      st.sold_whole_cad > 0 ||
      st.hulk_scrap_cad > 0 ||
      st.repair_spend_cad > 0 ||
      st.actual_labor_hrs > 0;
    return {
      hasData,
      st,
      savedCount: activeSaved.length,
      stockedOrCustom: stockedOrCustom.length,
      soldParts: soldParts.length,
      soldPartsRev,
      reconCount: st.recon_done.length,
      hasAssigned,
    };
  }

  function promptResetToInYard(carId, onDone) {
    const esc = ctx.esc;
    const car = findCar(carId);
    const imp = carResetImpact(carId);
    const bullets = [];
    if (imp.stockedOrCustom) bullets.push(`<b>${imp.stockedOrCustom}</b> stocked / custom part record${imp.stockedOrCustom === 1 ? "" : "s"}`);
    else if (imp.savedCount) bullets.push(`<b>${imp.savedCount}</b> saved part record${imp.savedCount === 1 ? "" : "s"}`);
    if (imp.soldParts) bullets.push(`<b>${imp.soldParts}</b> logged part sale${imp.soldParts === 1 ? "" : "s"} (${CAD(imp.soldPartsRev)})`);
    if (imp.st.sold_whole_cad > 0) bullets.push(`Whole-car sale of <b>${CAD(imp.st.sold_whole_cad)}</b>`);
    if (imp.st.hulk_scrap_cad > 0) bullets.push(`Scrap hulk ticket of <b>${CAD(imp.st.hulk_scrap_cad)}</b>`);
    if (imp.st.repair_spend_cad > 0) bullets.push(`Repair spend of <b>${CAD(imp.st.repair_spend_cad)}</b>`);
    if (imp.st.actual_labor_hrs > 0) bullets.push(`Logged teardown / shop labor of <b>${imp.st.actual_labor_hrs} hrs</b>`);
    if (imp.reconCount > 0) bullets.push(`<b>${imp.reconCount}</b> completed MVI / repair checklist step${imp.reconCount === 1 ? "" : "s"}`);
    if (imp.hasAssigned) bullets.push(`Assigned to <b>${esc(imp.st.assigned_to)}</b>`);

    let rd = document.getElementById("lcResetDlg");
    if (!rd) {
      rd = document.createElement("dialog");
      rd.id = "lcResetDlg";
      rd.className = "small";
      document.body.appendChild(rd);
    }
    rd.innerHTML = `<h2 style="margin:0;font-size:18px;color:var(--bad)">Reset Vehicle to In Yard?</h2>
      <p style="margin:4px 0 8px;font-size:13px;color:var(--mute)"><b>${esc(carId)}</b>${car ? " · " + esc(ymmSafe(car)) : ""}</p>
      <div class="lc-warn-box">
        <p style="margin:0 0 6px;font-weight:700;font-size:13px">This will permanently clear all workflow &amp; financial records for this vehicle:</p>
        <ul style="margin:0;padding-left:18px;font-size:12.5px;display:grid;gap:3px">${bullets.map(b => `<li>${b}</li>`).join("")}</ul>
      </div>
      <div class="row" style="justify-content:flex-end;margin-top:14px">
        <button type="button" class="ib" id="lcRstNo">Cancel</button>
        <button type="button" class="ib del" id="lcRstOk">Reset to In Yard</button>
      </div>`;
    rd.showModal();
    const cancel = () => { rd.close(); onDone ? onDone() : renderNav(); };
    rd.oncancel = e => { e.preventDefault(); cancel(); };
    rd.querySelector("#lcRstNo").onclick = cancel;
    rd.querySelector("#lcRstOk").onclick = async () => {
      const okBtn = rd.querySelector("#lcRstOk");
      okBtn.disabled = true;
      const ok = await commitStage(carId, "in_yard", true, onDone);
      if (!ok) {
        okBtn.disabled = false;
        return;
      }
      rd.close();
    };
  }

  async function commitStage(carId, nextStageRaw, confirmedReset = false, onDone, opts = {}) {
    const prevStage = getStage(carId);
    const nextStage = normalizeStage(nextStageRaw);
    const patch = { lifecycle_stage: nextStage };
    if (nextStage === "in_yard" && confirmedReset) {
      patch.bay_or_spot = null;
      patch.assigned_to = null;
      patch.actual_labor_hrs = 0;
      patch.recon_done = [];
      patch.repair_spend_cad = 0;
      patch.sold_whole_cad = 0;
      patch.sold_whole_hst_cad = 0;
      patch.sold_whole_buyer = null;
      patch.sold_whole_channel = null;
      patch.sold_whole_payment = null;
      patch.sold_whole_at = null;
      patch.sold_whole_invoice = null;
      patch.hulk_scrap_cad = 0;
      // V1.0 safe reset: revert pulled/sold/scrapped parts back to 'on_car' instead of wiping audited catalog!
      const { error: resetErr } = await ctx.sb.from(PPI_TABLE).update({
        part_status: "on_car",
        warehouse_bin: null,
        listed_channels: [],
        stocked_at: null,
        sold_cad: 0,
        hst_cad: 0,
        sold_channel: null,
        sold_buyer: null,
        sold_at: null,
        payment_method: null,
        invoice_no: null,
        updated_at: new Date().toISOString(),
      }).eq("car_id", carId).neq("part_status", "on_car");
      if (resetErr) {
        ctx.toast(ctx.why(resetErr));
        return false;
      }
      for (const [k, r] of invMap.entries()) {
        if (r.car_id === carId && r.part_status !== "on_car") {
          invMap.set(k, { ...r, part_status: "on_car", warehouse_bin: null, listed_channels: [], stocked_at: null, sold_cad: 0, hst_cad: 0, sold_channel: null, sold_buyer: null, sold_at: null });
        }
      }
    }
    const ok = await saveLifecycle(carId, patch);
    if (ok) {
      const lbl = (STAGE_MAP[nextStage] || STAGE_MAP.in_yard).short;
      if (!confirmedReset && !opts.skipUndo && prevStage !== nextStage) {
        ctx.toast(`Stage: ${lbl}`, "Undo", () => commitStage(carId, prevStage, false, onDone, { skipUndo: true }));
      } else {
        ctx.toast(`Moved to ${lbl}`);
      }
      if (onDone) onDone();
      else { renderNav(); ctx.render?.(); }
    }
    return ok;
  }

  async function setStage(carId, nextStageRaw, onDone) {
    if (!ready) return ctx.toast("Yard OS lifecycle tables are still loading — try again in a moment.");
    const nextStage = normalizeStage(nextStageRaw);
    if (nextStage === "in_yard") {
      const imp = carResetImpact(carId);
      if (imp.hasData) return promptResetToInYard(carId, onDone);
      return commitStage(carId, "in_yard", true, onDone);
    }
    const curSt = getState(carId);
    if (curSt.sold_whole_cad > 0 && nextStage !== "closed_sold") {
      const car = findCar(carId);
      return promptRefund(
        { _wholeCar: true, car_id: carId, carLabel: car ? ymmSafe(car) : "", ...curSt },
        nextStage,
        onDone
      );
    }
    return commitStage(carId, nextStage, false, onDone);
  }

  async function savePart(partObj, patch, opts = {}) {
    if (!ready) { ctx.toast("Yard OS lifecycle tables are still loading — try again in a moment."); return false; }
    const car = findCar(partObj.car_id);
    const key = `${partObj.car_id}::${partObj.part_key}`;
    const latest = invMap.get(key) || partObj;
    const base = { ...partObj, ...latest };
    const has = k => Object.prototype.hasOwnProperty.call(patch, k);
    const nextStatus = normalizePartStatus(has("part_status") ? patch.part_status : (base.part_status || "in_stock"));
    const rawOdo = has("donor_odometer_km") ? patch.donor_odometer_km : (base.donor_odometer_km ?? car?.odometer_km ?? null);
    const nowIso = new Date().toISOString();
    const nextStockedAt = has("stocked_at")
      ? patch.stocked_at
      : (base.stocked_at || (["in_stock", "listed", "sold"].includes(nextStatus) ? nowIso : null));
    const nextPhotos = sanitizePartPhotos(has("part_photos") ? patch.part_photos : base.part_photos);

    const row = {
      sku: has("sku") ? patch.sku : (base.sku || partObj.sku),
      car_id: partObj.car_id,
      part_key: partObj.part_key,
      part_name: has("part_name") ? patch.part_name : (base.part_name || partObj.part_name),
      is_custom: has("is_custom") ? Boolean(patch.is_custom) : Boolean(base.is_custom),
      category: has("category") ? patch.category : (base.category || inferCategory(partObj.part_key, base.part_name || partObj.part_name)),
      condition_grade: has("condition_grade") ? patch.condition_grade : (base.condition_grade || "A · Clean (0-1u)"),
      donor_odometer_km: clampOdometer(rawOdo),
      oem_part_number: has("oem_part_number") ? (patch.oem_part_number || null) : (base.oem_part_number || null),
      fits_models: has("fits_models") ? (patch.fits_models || []) : (base.fits_models || partObj.fits_models || []),
      part_status: nextStatus,
      warehouse_bin: has("warehouse_bin") ? (patch.warehouse_bin || null) : (base.warehouse_bin || null),
      ask_cad: has("ask_cad") ? Number(patch.ask_cad || 0) : Number(base.ask_cad || 0),
      listed_channels: has("listed_channels") ? (patch.listed_channels || []) : (base.listed_channels || []),
      part_photos: nextPhotos,
      stocked_at: nextStockedAt,
      sold_cad: has("sold_cad") ? Number(patch.sold_cad || 0) : Number(base.sold_cad || 0),
      hst_cad: has("hst_cad") ? Number(patch.hst_cad || 0) : Number(base.hst_cad || 0),
      sold_channel: has("sold_channel") ? patch.sold_channel : (base.sold_channel || null),
      sold_buyer: has("sold_buyer") ? patch.sold_buyer : (base.sold_buyer || null),
      sold_at: has("sold_at") ? patch.sold_at : (base.sold_at || null),
      payment_method: has("payment_method") ? patch.payment_method : (base.payment_method || null),
      warranty_terms: has("warranty_terms") ? patch.warranty_terms : (base.warranty_terms || null),
      invoice_no: has("invoice_no") ? patch.invoice_no : (base.invoice_no || null),
      return_note: has("return_note") ? patch.return_note : (base.return_note || null),
      part_notes: has("part_notes") ? patch.part_notes : (base.part_notes || null),
      updated_at: nowIso,
    };
    const { data, error } = await safeUpsert(PPI_TABLE, row, "car_id,part_key");
    if (error) { ctx.toast(ctx.why(error)); return false; }
    const merged = { ...row, ...data };
    invMap.set(key, merged);
    // Auto-advance untouched car directly to stripped_stocked when any part is stocked/listed/sold
    if (!opts.skipAutoAdvance) {
      const curSt = getState(partObj.car_id);
      if (curSt.lifecycle_stage === "in_yard" && ["in_stock", "listed", "sold"].includes(nextStatus)) {
        await saveLifecycle(partObj.car_id, { lifecycle_stage: "stripped_stocked" });
      }
    }
    return true;
  }

  function expandBundleSpecs(bundleKey, rawTotal) {
    const total = Math.max(0, Math.round(Number(rawTotal || 0)));
    if (bundleKey === "doors_rest") {
      const each = Math.round(total / 3);
      const rem = Math.max(0, total - each * 2);
      return [
        { key: "door_fl", name: "Door, Front LH", cat: "Body & Doors", ask: each },
        { key: "door_rl", name: "Door, Rear LH",  cat: "Body & Doors", ask: each },
        { key: "door_rr", name: "Door, Rear RH",  cat: "Body & Doors", ask: rem },
      ];
    }
    if (bundleKey === "boxable_bundle") {
      const w = Math.round(total * 0.34);
      const tl = Math.round(total * 0.13);
      const tr = Math.round(total * 0.13);
      const ml = Math.round(total * 0.11);
      const mr = Math.round(total * 0.11);
      const rad = Math.max(0, total - (w + tl + tr + ml + mr));
      return [
        { key: "wheels_set",   name: "Wheels (Set of 4)", cat: "Wheels & Tires", ask: w },
        { key: "taillight_lh", name: "Taillight LH",      cat: "Lighting",       ask: tl },
        { key: "taillight_rh", name: "Taillight RH",      cat: "Lighting",       ask: tr },
        { key: "mirror_lh",    name: "Mirror LH",         cat: "Body & Doors",   ask: ml },
        { key: "mirror_rh",    name: "Mirror RH",         cat: "Body & Doors",   ask: mr },
        { key: "radio_screen", name: "Radio / Screen",    cat: "Interior & SRS", ask: rad },
      ];
    }
    return [];
  }

  async function splitBundles(c, onDone) {
    if (!ready) return ctx.toast("Yard OS lifecycle tables are still loading — try again in a moment.");
    if (splittingCars.has(c.id)) return;
    const bundles = hasUnsplitBundles(c);
    if (!bundles.length) return ctx.toast("No un-split bundles on this vehicle.");
    splittingCars.add(c.id);
    try {
      const existingKeys = new Set(getCarParts(c, { includeSplitRetired: true }).map(p => p.part_key));
      const usedSkus = usedSkusForAll();
      const targetStatus = getState(c).lifecycle_stage === "in_yard" ? "on_car" : "in_stock";
      let created = 0;
      let failed = 0;

      for (const b of bundles) {
        const specs = expandBundleSpecs(b.part_key, b.ask_cad);
        let allChildrenOk = true;
        for (const sp of specs) {
          const key = existingKeys.has(sp.key) ? `${sp.key}_custom` : sp.key;
          existingKeys.add(key);
          const sku = nextSku(c.id, usedSkus);
          const ok = await savePart({
            sku,
            car_id: c.id,
            part_key: key,
            part_name: sp.name,
            is_custom: true,
            category: sp.cat,
            condition_grade: "A · Clean (0-1u)",
            oem_part_number: "",
            fits_models: b.fits_models || [ymmSafe(c)].filter(Boolean),
            part_status: targetStatus,
            ask_cad: sp.ask,
            listed_channels: [],
            sold_cad: 0,
            hst_cad: 0,
            donor_odometer_km: c.odometer_km || null,
          }, { is_custom: true, part_status: targetStatus, ask_cad: sp.ask, category: sp.cat, condition_grade: "A · Clean (0-1u)" });
          if (ok) created++;
          else { allChildrenOk = false; failed++; }
        }
        if (allChildrenOk && specs.length) {
          await savePart(b, { part_status: "scrapped", part_notes: SPLIT_NOTE, ask_cad: 0, listed_channels: [] });
        }
      }
      if (failed > 0) {
        ctx.toast(`Split partially completed (${created} created, ${failed} failed) — please retry.`);
      } else {
        ctx.toast(`Split into ${created} individual parts`);
      }
      onDone ? onDone() : renderNav();
    } finally {
      splittingCars.delete(c.id);
    }
  }

  function buildTeardownCandidates(car) {
    const ve = window.VAL?.evalCar(car);
    const items = [];
    const seen = new Set();
    const fallbackFits = [ymmSafe(car)].filter(Boolean);

    if (ve) {
      ve.parts.forEach((x, idx) => {
        const b = x.b;
        const saved = invMap.get(`${car.id}::${b.part_key}`);
        if (x.hit.kind === "major" && !saved) return;

        if (b.part_key === "doors_rest" || b.part_key === "boxable_bundle") {
          if (saved?.part_status === "sold") return;
          const bundleManuallyScrapped = saved?.part_status === "scrapped" && saved?.part_notes !== SPLIT_NOTE;
          const bundleAsk = saved?.ask_cad != null ? saved.ask_cad : (x.mid || 0);
          const bundleFits = saved?.fits_models?.length ? saved.fits_models : (b.fits_models?.length ? b.fits_models : fallbackFits);
          const specs = expandBundleSpecs(b.part_key, bundleAsk);
          for (const sp of specs) {
            if (seen.has(sp.key)) continue;
            seen.add(sp.key);
            const ex = invMap.get(`${car.id}::${sp.key}`);
            const isSold = ex?.part_status === "sold";
            const defaultChecked = ex ? ex.part_status !== "scrapped" : !bundleManuallyScrapped;
            items.push({
              part_key: sp.key,
              part_name: ex?.part_name || sp.name,
              category: ex?.category || sp.cat,
              ask_cad: Math.max(0, Math.round(Number(ex?.ask_cad != null ? ex.ask_cad : sp.ask))),
              condition_grade: normalizeGrade(ex?.condition_grade || "A · Clean (0-1u)", sp.key),
              oem_part_number: ex?.oem_part_number || "",
              fits_models: ex?.fits_models?.length ? ex.fits_models : bundleFits,
              is_custom: true,
              is_bench: false,
              checked: defaultChecked,
              already_sold: isSold,
              existing_sku: ex?.sku || null,
            });
          }
          return;
        }

        if (seen.has(b.part_key)) return;
        seen.add(b.part_key);
        const isSold = saved?.part_status === "sold";
        const idTag = skuTag(car.id);
        items.push({
          part_key: b.part_key,
          part_name: saved?.part_name || b.part_name,
          category: saved?.category || inferCategory(b.part_key, b.part_name),
          ask_cad: Math.max(0, Math.round(Number(saved?.ask_cad != null ? saved.ask_cad : (x.mid || 0)))),
          condition_grade: normalizeGrade(saved?.condition_grade || x.grade, b.part_key),
          oem_part_number: saved?.oem_part_number ?? (b.oem_part_number || ""),
          fits_models: saved?.fits_models?.length ? saved.fits_models : (b.fits_models?.length ? b.fits_models : fallbackFits),
          is_custom: Boolean(saved?.is_custom),
          is_bench: true,
          checked: saved?.part_status !== "scrapped",
          already_sold: isSold,
          existing_sku: saved?.sku || `EXC-${idTag}-${String(idx + 1).padStart(2, "0")}`,
        });
      });
    }

    // Include any existing saved custom parts for this car without duplicating keys
    for (const saved of invMap.values()) {
      if (saved.car_id !== car.id) continue;
      if (saved.part_key === "doors_rest" || saved.part_key === "boxable_bundle") continue;
      if (saved.part_status === "scrapped" && saved.part_notes === SPLIT_NOTE) continue;
      if (seen.has(saved.part_key)) continue;
      seen.add(saved.part_key);
      items.push({
        part_key: saved.part_key,
        part_name: saved.part_name || saved.part_key,
        category: saved.category || inferCategory(saved.part_key, saved.part_name),
        ask_cad: Math.max(0, Math.round(Number(saved.ask_cad || 0))),
        condition_grade: normalizeGrade(saved.condition_grade, saved.part_key),
        oem_part_number: saved.oem_part_number || "",
        fits_models: Array.isArray(saved.fits_models) && saved.fits_models.length ? saved.fits_models : fallbackFits,
        is_custom: true,
        is_bench: false,
        checked: saved.part_status !== "scrapped",
        already_sold: saved.part_status === "sold",
        existing_sku: saved.sku || null,
      });
    }

    return items;
  }

  // Shared Whole-Car Teardown Form renderer (used both inline in #dlg and standalone in #lcTeardownDlg)
  function renderTeardownFormHTML(car, st, isInline = false) {
    const esc = ctx.esc;
    const vinStr = car.vin?.v || "No VIN";
    const engStr = car.spec?.engine_code || car.decoded?.engine || "—";
    const trnStr = car.spec?.transmission_code || car.decoded?.transmission || "—";
    const pntStr = [car.paint_code, car.colour].filter(Boolean).join(" ") || "—";
    const extraChips = TEARDOWN_EXTRA_PRESETS.map(name =>
      HOLLANDER_PRESETS.find(x => x.name === name) || { name, cat: inferCategory(name, name), ask: 150 }
    );

    return `
      <form class="lc-td-form" data-tdform="1">
        ${isInline ? `
          <div class="lc-inline-td-hdr">
            <button type="button" class="ib" data-tdcancel="1">&larr; Back to Car</button>
            <div>
              <h3>Whole-Car Teardown &amp; Parts Intake</h3>
              <p class="hint" style="margin:2px 0 0"><b>${esc(car.id)}</b> &middot; ${esc(ymmSafe(car))} &middot; <span class="mono">${esc(vinStr)}</span> &middot; ${esc(engStr)} &middot; ${esc(trnStr)} &middot; ${esc(pntStr)}</p>
            </div>
          </div>
        ` : `
          <div class="lc-td-top">
            <h2>Whole-Car Teardown &amp; Parts Intake</h2>
            <p class="hint" style="margin:3px 0 0"><b>${esc(car.id)}</b> &middot; ${esc(ymmSafe(car))} &middot; <span class="mono">${esc(vinStr)}</span> &middot; ${esc(engStr)} &middot; ${esc(trnStr)} &middot; ${esc(pntStr)}</p>
          </div>
        `}

        <div class="lc-td-meta">
          <label><span>Stripped By</span>
            <select name="assigned_to">${MECHANICS.map(name => `<option value="${esc(name)}" ${name === (st.assigned_to || "Unassigned") ? "selected" : ""}>${esc(name)}</option>`).join("")}</select>
          </label>
          <label><span>Teardown Hours</span>
            <input name="actual_labor_hrs" type="number" inputmode="decimal" step="0.5" min="0" value="${st.actual_labor_hrs || ""}" placeholder="e.g. 6">
          </label>
          <label><span>Donor Odometer (km)</span>
            <input name="donor_odometer_km" type="number" inputmode="numeric" min="0" max="5000000" value="${esc(clampOdometer(car.odometer_km) ?? "")}" placeholder="Optional">
          </label>
          <label><span>Hulk Scrap Ticket ($)</span>
            <input name="hulk_scrap_cad" type="number" inputmode="decimal" min="0" step="any" value="${st.hulk_scrap_cad || ""}" placeholder="Optional">
          </label>
        </div>

        <div class="lc-hdrrow" style="margin:0">
          <div>
            <strong style="font-size:13.5px">Select Parts to Stock in Warehouse</strong>
            <span class="hint" data-tdsummary="1" style="margin:0 0 0 8px"></span>
          </div>
          <div class="row" style="gap:6px">
            <button type="button" class="ib" data-tdall="1" style="height:30px;font-size:12px;padding:0 10px">Select All</button>
            <button type="button" class="ib" data-tdnone="1" style="height:30px;font-size:12px;padding:0 10px">Uncheck All</button>
          </div>
        </div>

        <div class="lc-td-list" data-tdlist="1"></div>

        <div class="lc-td-addrow">
          <div style="font-size:12px;font-weight:700;color:var(--mute)">+ Add Extra Part to Batch</div>
          <div class="lc-presets" aria-label="Quick extra part presets">
            ${extraChips.map((pr, idx) => `<button type="button" class="lc-preset" data-tdpr="${idx}">+ ${esc(pr.name)}</button>`).join("")}
          </div>
          <div class="lc-td-addinputs">
            <input type="text" data-tdextraname="1" placeholder="Extra part name (e.g. Subframe, Radiator)" aria-label="Extra part name">
            <input type="number" data-tdextraask="1" inputmode="decimal" min="0" step="any" placeholder="Ask $" aria-label="Extra part ask price">
            <button type="button" class="ib" data-tdextraadd="1">Add</button>
          </div>
        </div>

        <div class="lc-td-foot">
          <button type="button" class="ib" data-tdcancel="1">${isInline ? "Cancel" : "Cancel"}</button>
          <button type="submit" class="ib pri" data-tdsubmit="1">Stock Parts into Warehouse</button>
        </div>
      </form>`;
  }

  function bindTeardownForm(root, car, st, onCancel, onSuccess) {
    if (!root) return;
    const esc = ctx.esc;
    const items = buildTeardownCandidates(car);
    const seenKeys = new Set(items.map(it => it.part_key));
    const extraChips = TEARDOWN_EXTRA_PRESETS.map(name =>
      HOLLANDER_PRESETS.find(x => x.name === name) || { name, cat: inferCategory(name, name), ask: 150 }
    );

    const form = root.querySelector("[data-tdform]");
    const listEl = root.querySelector("[data-tdlist]");
    const sumEl = root.querySelector("[data-tdsummary]");
    const submitBtn = root.querySelector("[data-tdsubmit]");

    function updateSummary() {
      const checked = items.filter(it => it.checked && !it.already_sold);
      const estAsk = checked.reduce((s, it) => s + Math.max(0, Number(it.ask_cad || 0)), 0);
      if (sumEl) sumEl.textContent = `${checked.length} part${checked.length === 1 ? "" : "s"} · ${CAD(estAsk)} est. ask`;
      if (submitBtn) submitBtn.textContent = `Stock ${checked.length} Part${checked.length === 1 ? "" : "s"} into Warehouse`;
    }

    function renderRows() {
      if (!listEl) return;
      if (!items.length) {
        listEl.innerHTML = `<div class="hint" style="padding:14px;text-align:center">No preset parts found for this vehicle yet — tap a quick preset chip or add parts below.</div>`;
        updateSummary();
        return;
      }
      listEl.innerHTML = items.map((it, idx) => `
        <div class="lc-td-row${it.checked ? "" : " unchecked"}" data-tdidx="${idx}">
          <label class="lc-td-chk">
            <input type="checkbox" data-tdck="${idx}" ${it.checked ? "checked" : ""} ${it.already_sold ? "disabled" : ""}>
            <span class="lc-td-name">
              <b>${esc(it.part_name)}</b>
              <span class="chip">${esc(it.category)}</span>
              ${it.already_sold ? `<span class="chip good">Already Sold</span>` : ""}
            </span>
          </label>
          <input class="lc-in sm num" type="number" inputmode="decimal" min="0" step="any" data-tdask="${idx}" value="${it.ask_cad || ""}" placeholder="Ask $" aria-label="Ask price for ${esc(it.part_name)}" ${it.already_sold ? "disabled" : ""}>
          <select class="lc-qsel lc-grd-sel" data-tdgrd="${idx}" aria-label="ARA Grade for ${esc(it.part_name)}" ${it.already_sold ? "disabled" : ""}>${ARA_GRADES.map(g => `<option value="${esc(g)}" ${g === it.condition_grade ? "selected" : ""}>${esc(g)}</option>`).join("")}</select>
          <input class="lc-in" type="text" data-tdoem="${idx}" value="${esc(it.oem_part_number)}" placeholder="OEM #" aria-label="OEM number for ${esc(it.part_name)}" ${it.already_sold ? "disabled" : ""}>
        </div>`).join("");

      listEl.querySelectorAll("[data-tdck]").forEach(cb => cb.onchange = () => {
        const i = +cb.dataset.tdck;
        items[i].checked = cb.checked;
        cb.closest(".lc-td-row")?.classList.toggle("unchecked", !cb.checked);
        updateSummary();
      });
      listEl.querySelectorAll("[data-tdask]").forEach(inp => inp.oninput = () => {
        const i = +inp.dataset.tdask;
        items[i].ask_cad = Math.max(0, Number(inp.value || 0));
        updateSummary();
      });
      listEl.querySelectorAll("[data-tdgrd]").forEach(sel => sel.onchange = () => {
        items[+sel.dataset.tdgrd].condition_grade = sel.value;
      });
      listEl.querySelectorAll("[data-tdoem]").forEach(inp => inp.oninput = () => {
        items[+inp.dataset.tdoem].oem_part_number = inp.value.trim();
      });
      updateSummary();
    }

    function appendExtraPart(name, ask, catOpt) {
      const cleanName = String(name || "").trim();
      if (!cleanName) return;
      const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 24) || "part";
      let key = `custom_${slug}`;
      let suffix = 2;
      while (seenKeys.has(key) || invMap.has(`${car.id}::${key}`)) {
        key = `custom_${slug}_${suffix++}`;
      }
      seenKeys.add(key);
      items.push({
        part_key: key,
        part_name: cleanName,
        category: catOpt || inferCategory(key, cleanName),
        ask_cad: Math.max(0, Math.round(Number(ask || 0))),
        condition_grade: "A · Clean (0-1u)",
        oem_part_number: "",
        fits_models: [ymmSafe(car)].filter(Boolean),
        is_custom: true,
        is_bench: false,
        checked: true,
        already_sold: false,
        existing_sku: null,
      });
      renderRows();
      if (listEl) listEl.scrollTop = listEl.scrollHeight;
    }

    renderRows();

    root.querySelector("[data-tdall]")?.addEventListener("click", () => {
      items.forEach(it => { if (!it.already_sold) it.checked = true; });
      renderRows();
    });
    root.querySelector("[data-tdnone]")?.addEventListener("click", () => {
      items.forEach(it => { if (!it.already_sold) it.checked = false; });
      renderRows();
    });
    root.querySelectorAll("[data-tdpr]").forEach(b => b.onclick = () => {
      const pr = extraChips[+b.dataset.tdpr];
      if (!pr) return;
      appendExtraPart(pr.name, pr.ask, pr.cat);
    });
    const extraNameIn = root.querySelector("[data-tdextraname]");
    const extraAskIn = root.querySelector("[data-tdextraask]");
    const addExtra = () => {
      const nm = extraNameIn?.value.trim();
      if (!nm) { extraNameIn?.focus(); return; }
      appendExtraPart(nm, extraAskIn?.value || 0);
      if (extraNameIn) extraNameIn.value = "";
      if (extraAskIn) extraAskIn.value = "";
      extraNameIn?.focus();
    };
    root.querySelector("[data-tdextraadd]")?.addEventListener("click", addExtra);
    [extraNameIn, extraAskIn].filter(Boolean).forEach(inp => inp.onkeydown = e => {
      if (e.key === "Enter") { e.preventDefault(); addExtra(); }
    });
    root.querySelectorAll("[data-tdcancel]").forEach(b => b.onclick = () => onCancel?.());

    if (form) form.onsubmit = async e => {
      e.preventDefault();
      if (tearingDownCars.has(car.id)) return;
      const toStock = items.filter(it => it.checked && !it.already_sold);
      if (!toStock.length) {
        ctx.toast("Select at least 1 part to stock, or move the vehicle to Crush Queue.");
        return;
      }

      tearingDownCars.add(car.id);
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = `Stocking ${toStock.length} parts…`;
      }

      try {
        const fd = new FormData(e.target);
        const assignedRaw = String(fd.get("assigned_to") || "Unassigned");
        const assigned_to = assignedRaw === "Unassigned" ? null : assignedRaw;
        const actual_labor_hrs = Math.max(0, Number(fd.get("actual_labor_hrs") || 0));
        const donor_odometer_km = clampOdometer(fd.get("donor_odometer_km"));
        const hulkRaw = fd.get("hulk_scrap_cad");
        const hulk_scrap_cad = hulkRaw !== "" && hulkRaw != null ? Math.max(0, Number(hulkRaw || 0)) : st.hulk_scrap_cad;

        const usedSkus = usedSkusForAll(car.id);
        const reservedBenchSkuByKey = new Map();
        for (const it of items) {
          if (it.is_bench && it.existing_sku) {
            const up = String(it.existing_sku).toUpperCase();
            if (!usedSkus.has(up)) {
              reservedBenchSkuByKey.set(it.part_key, it.existing_sku);
              usedSkus.add(up);
            }
          }
        }
        const ve = window.VAL?.evalCar(car);
        const nowIso = new Date().toISOString();

        // 1. Upsert checked parts -> in_stock (preserving listed status/channels & stocked_at), unchecked benchmark -> scrapped
        let stockedCount = 0;
        let failedCount = 0;
        const failedKeys = new Set();
        for (const it of items) {
          if (it.already_sold) continue;
          const existing = invMap.get(`${car.id}::${it.part_key}`);
          if (it.checked) {
            const keepListed = Boolean(existing && normalizePartStatus(existing.part_status) === "listed");
            const nextPartStatus = keepListed ? "listed" : "in_stock";
            const nextListedChannels = keepListed && Array.isArray(existing.listed_channels) ? existing.listed_channels : [];
            const sku = existing?.sku || reservedBenchSkuByKey.get(it.part_key) || nextSku(car.id, usedSkus);
            const stocked_at = existing?.stocked_at || nowIso;
            const ok = await savePart({
              sku,
              car_id: car.id,
              part_key: it.part_key,
              part_name: it.part_name,
              is_custom: it.is_custom,
              category: it.category,
              condition_grade: it.condition_grade,
              oem_part_number: it.oem_part_number,
              fits_models: it.fits_models,
              part_status: nextPartStatus,
              ask_cad: it.ask_cad,
              listed_channels: nextListedChannels,
              donor_odometer_km,
              stocked_at,
            }, {
              sku,
              part_name: it.part_name,
              is_custom: it.is_custom,
              category: it.category,
              condition_grade: it.condition_grade,
              oem_part_number: it.oem_part_number || null,
              fits_models: it.fits_models,
              part_status: nextPartStatus,
              ask_cad: it.ask_cad,
              listed_channels: nextListedChannels,
              donor_odometer_km,
              stocked_at,
              part_notes: existing?.part_notes === "Skipped at teardown" ? null : (existing?.part_notes || null),
            }, { skipAutoAdvance: true });
            if (ok) stockedCount++;
            else {
              failedCount++;
              failedKeys.add(it.part_key);
            }
          } else if (it.is_bench || existing) {
            const sku = existing?.sku || reservedBenchSkuByKey.get(it.part_key) || nextSku(car.id, usedSkus);
            await savePart({
              sku,
              car_id: car.id,
              part_key: it.part_key,
              part_name: it.part_name,
              is_custom: it.is_custom,
              category: it.category,
              condition_grade: it.condition_grade,
              fits_models: it.fits_models,
              donor_odometer_km,
            }, {
              part_status: "scrapped",
              part_notes: "Skipped at teardown",
              listed_channels: [],
            }, { skipAutoAdvance: true });
          }
        }

        if (stockedCount === 0 && failedCount > 0) {
          if (submitBtn) submitBtn.disabled = false;
          updateSummary();
          return;
        }

        // 2. ONLY retire bundle rows (doors_rest / boxable_bundle) AFTER child upserts succeed
        for (const bKey of ["doors_rest", "boxable_bundle"]) {
          const bundleChildKeys = bKey === "doors_rest" ? DOORS_SPLIT_KEYS : BOXABLE_SPLIT_KEYS;
          if (bundleChildKeys.some(k => failedKeys.has(k))) continue;
          const savedBundle = invMap.get(`${car.id}::${bKey}`);
          const benchBundle = ve?.parts?.find(x => x.b.part_key === bKey);
          if ((savedBundle || benchBundle) && savedBundle?.part_status !== "sold") {
            const sku = savedBundle?.sku || nextSku(car.id, usedSkus);
            await savePart({
              sku,
              car_id: car.id,
              part_key: bKey,
              part_name: savedBundle?.part_name || benchBundle?.b?.part_name || bKey,
              is_custom: false,
              fits_models: savedBundle?.fits_models || benchBundle?.b?.fits_models || [],
            }, {
              part_status: "scrapped",
              part_notes: SPLIT_NOTE,
              ask_cad: 0,
              listed_channels: [],
            }, { skipAutoAdvance: true });
          }
        }

        // 3. Move vehicle to stripped_stocked while preserving acquisition_cost_cad & shop_notes
        const lcOk = await saveLifecycle(car.id, {
          lifecycle_stage: "stripped_stocked",
          assigned_to,
          actual_labor_hrs,
          hulk_scrap_cad,
        });

        if (!lcOk) {
          if (submitBtn) submitBtn.disabled = false;
          updateSummary();
          return;
        }

        ctx.toast(
          failedCount > 0
            ? `Dismantled ${car.id} — ${stockedCount} parts stocked (${failedCount} failed)`
            : `Dismantled ${car.id} — ${stockedCount} part${stockedCount === 1 ? "" : "s"} stocked in Parts Warehouse`
        );
        onSuccess?.();
      } finally {
        tearingDownCars.delete(car.id);
      }
    };
  }

  function openWholeCarTeardown(car, onDone) {
    if (!ready) return ctx.toast("Yard OS lifecycle tables are still loading — try again in a moment.");
    if (!car) return;
    if (tearingDownCars.has(car.id)) return;
    const st = getState(car);

    let dlg = document.getElementById("lcTeardownDlg");
    if (!dlg) {
      dlg = document.createElement("dialog");
      dlg.id = "lcTeardownDlg";
      document.body.appendChild(dlg);
    }
    dlg.className = "small lc-td-dlg";
    dlg.innerHTML = renderTeardownFormHTML(car, st, false);
    dlg.showModal();

    const closeDlg = () => dlg.close();
    dlg.oncancel = e => { e.preventDefault(); closeDlg(); };
    bindTeardownForm(dlg, car, st, closeDlg, () => {
      dlg.close();
      if (onDone) onDone();
      else { renderNav(); if (workspace === "vehicles") ctx.render?.(); }
    });
  }

  // Compress uploaded part photo via <canvas> (max 1200px JPEG 0.82)
  async function compressPartPhoto(file) {
    const maxPx = 1200;
    const quality = 0.82;
    let width = 0, height = 0, drawSource = null, cleanup = null;

    if (typeof createImageBitmap === "function") {
      try {
        const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
        width = bmp.width;
        height = bmp.height;
        drawSource = bmp;
        cleanup = () => bmp.close();
      } catch {}
    }
    if (!drawSource) {
      const objUrl = URL.createObjectURL(file);
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Could not decode image"));
        el.src = objUrl;
      });
      width = img.naturalWidth || img.width;
      height = img.naturalHeight || img.height;
      drawSource = img;
      cleanup = () => URL.revokeObjectURL(objUrl);
    }

    try {
      const scale = Math.min(1, maxPx / Math.max(width || 1, height || 1));
      const cv = document.createElement("canvas");
      cv.width = Math.max(1, Math.round(width * scale));
      cv.height = Math.max(1, Math.round(height * scale));
      cv.getContext("2d").drawImage(drawSource, 0, 0, cv.width, cv.height);
      const dataUrl = cv.toDataURL("image/jpeg", quality);
      const blob = await new Promise(resolve => cv.toBlob(b => resolve(b), "image/jpeg", quality));
      return { blob, dataUrl };
    } finally {
      try { cleanup?.(); } catch {}
    }
  }

  function openPartEditDrawer(partObj, onDone) {
    if (!ready) return ctx.toast("Yard OS lifecycle tables are still loading — try again in a moment.");
    if (!partObj) return;
    const esc = ctx.esc;
    const key = `${partObj.car_id}::${partObj.part_key}`;
    const latest = invMap.get(key) || partObj;
    const part = { ...partObj, ...latest };
    part.part_status = normalizePartStatus(part.part_status);
    part.condition_grade = normalizeGrade(part.condition_grade, part.part_key);
    part.listed_channels = Array.isArray(part.listed_channels) ? [...part.listed_channels] : [];
    part.part_photos = sanitizePartPhotos(part.part_photos);

    let draftChannels = [...part.listed_channels];
    let draftPhotos = part.part_photos.map(ph => ({ ...ph }));
    const prevStatus = part.part_status;
    const prevChannels = [...part.listed_channels];
    const days = daysInStock(part);
    const isSold = part.part_status === "sold";

    let dlg = document.getElementById("lcPartEditDlg");
    if (!dlg) {
      dlg = document.createElement("dialog");
      dlg.id = "lcPartEditDlg";
      document.body.appendChild(dlg);
    }
    dlg.className = "lc-drawer";

    const statusOptions = [
      ...(part.part_status === "on_car" ? [{ id: "on_car", label: "On Car (Not Dismantled)" }] : []),
      { id: "in_stock", label: "In Stock (Unlisted)" },
      { id: "listed",   label: "Listed (Ads Live)" },
      { id: "scrapped", label: "Damaged / Bad" },
    ];

    dlg.innerHTML = `
      <form id="lcPartEditForm" class="lc-drawer-form">
        <div class="lc-drawer-hdr">
          <div class="lc-drawer-title">
            <h2>${esc(part.part_name)}</h2>
            <div class="lc-drawer-sub">
              <span class="mono">${esc(part.sku)}</span>
              <span>&middot;</span>
              <span>${esc(part.car_id)}${part.carLabel ? " &middot; " + esc(part.carLabel) : ""}</span>
              ${part.part_status !== "on_car" ? `<span class="lc-age-chip${days >= 30 ? " stale" : ""}">${days}d${days >= 30 ? " &middot; Stale" : ""}</span>` : ""}
            </div>
          </div>
          <button type="button" class="ib lc-drawer-x" id="lcEdClose" aria-label="Close part editor">&times;</button>
        </div>

        <div class="lc-drawer-body">
          ${isSold ? `<div class="lc-warn-box amber">This part is marked <b>Sold (${CAD(part.sold_cad)})</b>. Use Refund to return it to stock, or update notes &amp; photos below.</div>` : ""}

          <div class="lc-drawer-sec">
            <label class="lc-drawer-lbl">
              <span>Ask Price (CAD)</span>
              <div class="lc-ask-row">
                <input name="ask_cad" id="lcEdAsk" type="number" inputmode="decimal" step="any" min="0" value="${part.ask_cad || ""}" placeholder="e.g. 250" ${isSold ? "disabled" : ""}>
                ${!isSold ? `<button type="button" class="ib lc-drop10-btn" id="lcEdDrop10" title="Drop ask price by 10% (rounded to $5)">-10% Drop</button>` : ""}
              </div>
              <div id="lcEdComp">${compDeltaHTML(part)}</div>
            </label>
          </div>

          <div class="lc-dlg-grid2">
            <label><span>Status</span>
              <select name="part_status" id="lcEdStatus" ${isSold ? "disabled" : ""}>
                ${isSold
                  ? `<option value="sold" selected>Sold</option>`
                  : statusOptions.map(st => `<option value="${st.id}" ${st.id === part.part_status ? "selected" : ""}>${esc(st.label)}</option>`).join("")}
              </select>
            </label>
            <label><span>ARA Condition Grade</span>
              <select name="condition_grade" id="lcEdGrade">
                ${ARA_GRADES.map(g => `<option value="${esc(g)}" ${g === part.condition_grade ? "selected" : ""}>${esc(g)}</option>`).join("")}
              </select>
            </label>
          </div>

          <div class="lc-dlg-grid2">
            <label><span>Stamped OEM #</span>
              <input name="oem_part_number" id="lcEdOem" type="text" value="${esc(part.oem_part_number || "")}" placeholder="e.g. 92101-F2000">
            </label>
            <label><span>Donor Odometer (km)</span>
              <input name="donor_odometer_km" id="lcEdOdo" type="number" inputmode="numeric" min="0" max="5000000" value="${esc(clampOdometer(part.donor_odometer_km) ?? "")}" placeholder="Optional">
            </label>
          </div>

          <div class="lc-drawer-sec">
            <div class="lc-drawer-seclbl">Ad Channels (FB / Kijiji / CP / eBay)</div>
            <div class="lc-chs" id="lcEdChannels">
              ${AD_CHANNELS.map(ch =>
                `<button type="button" class="lc-chpill" data-edch="${ch.id}" aria-pressed="${draftChannels.includes(ch.id)}" title="${esc(ch.full)}">${esc(ch.label)}</button>`
              ).join("")}
            </div>
          </div>

          <div class="lc-drawer-sec">
            <div class="lc-drawer-sechdr">
              <div class="lc-drawer-seclbl">Part Photos <em id="lcEdPhCnt">(${draftPhotos.length})</em></div>
              <button type="button" class="ib lc-pphoto-add" id="lcEdAddPhoto">+ Add Part Photo</button>
              <input type="file" id="lcEdPhotoIn" accept="image/*" multiple hidden>
            </div>
            <div class="lc-pphotos" id="lcEdPhotos"></div>
          </div>

          <label><span>Part Notes</span>
            <textarea name="part_notes" id="lcEdNotes" rows="3" placeholder="Tabs, lens clarity, paint code, tested status...">${esc(part.part_notes || "")}</textarea>
          </label>
        </div>

        <div class="lc-drawer-foot">
          <button type="button" class="lc-copybtn" id="lcEdCopy">Copy Ad</button>
          ${!isSold ? `<button type="button" class="ib" id="lcEdSell">Log Sale</button>` : `<button type="button" class="lc-refbtn" id="lcEdRefund">Refund</button>`}
          <button type="submit" class="ib pri" id="lcEdSave">Save Changes</button>
        </div>
      </form>`;

    dlg.showModal();

    const form = dlg.querySelector("#lcPartEditForm");
    const askIn = dlg.querySelector("#lcEdAsk");
    const compEl = dlg.querySelector("#lcEdComp");
    const statusSel = dlg.querySelector("#lcEdStatus");
    const chWrap = dlg.querySelector("#lcEdChannels");
    const phWrap = dlg.querySelector("#lcEdPhotos");
    const phCnt = dlg.querySelector("#lcEdPhCnt");
    const photoIn = dlg.querySelector("#lcEdPhotoIn");
    const addPhotoBtn = dlg.querySelector("#lcEdAddPhoto");

    const close = () => dlg.close();
    dlg.oncancel = e => { e.preventDefault(); close(); };
    dlg.onclick = e => { if (e.target === dlg) close(); };
    dlg.querySelector("#lcEdClose").onclick = close;

    const refreshComp = () => {
      if (!compEl) return;
      const val = Math.max(0, Number(askIn?.value || 0));
      compEl.innerHTML = compDeltaHTML({ ...part, ask_cad: val });
    };
    if (askIn) askIn.oninput = refreshComp;

    const drop10Btn = dlg.querySelector("#lcEdDrop10");
    if (drop10Btn && askIn) {
      drop10Btn.onclick = () => {
        const curAsk = Math.max(0, Number(askIn.value || part.ask_cad || 0));
        if (!(curAsk > 0)) return ctx.toast("Enter an ask price first.");
        const raw = Math.floor((curAsk * 0.9) / 5) * 5;
        const dropped = curAsk <= 10 ? Math.max(1, Math.floor(curAsk * 0.9)) : Math.max(5, Math.min(curAsk - 5, raw));
        askIn.value = String(dropped);
        refreshComp();
        ctx.toast(`Ask dropped 10% -> ${CAD(dropped)} (click Save Changes)`);
      };
    }

    const syncChannelPills = () => {
      chWrap?.querySelectorAll("[data-edch]").forEach(btn => {
        btn.setAttribute("aria-pressed", String(draftChannels.includes(btn.dataset.edch)));
      });
    };

    chWrap?.querySelectorAll("[data-edch]").forEach(btn => btn.onclick = () => {
      const ch = btn.dataset.edch;
      const turningOn = !draftChannels.includes(ch);
      draftChannels = turningOn ? [...draftChannels, ch] : draftChannels.filter(x => x !== ch);
      syncChannelPills();
      if (!isSold && statusSel) {
        if (turningOn && (statusSel.value === "in_stock" || statusSel.value === "on_car" || statusSel.value === "scrapped")) {
          statusSel.value = "listed";
        } else if (!turningOn && draftChannels.length === 0 && statusSel.value === "listed") {
          statusSel.value = "in_stock";
        }
      }
    });

    if (statusSel && !isSold) {
      statusSel.onchange = () => {
        if (statusSel.value === "in_stock" || statusSel.value === "scrapped") {
          draftChannels = [];
          syncChannelPills();
        }
      };
    }

    function renderPhotos() {
      if (phCnt) phCnt.textContent = `(${draftPhotos.length})`;
      if (!phWrap) return;
      if (!draftPhotos.length) {
        phWrap.innerHTML = `<div class="hint" style="margin:0;font-size:12px">No part-specific photos yet. Add close-up bench shots for FB Marketplace / Kijiji ads.</div>`;
        return;
      }
      phWrap.innerHTML = draftPhotos.map((ph, idx) => `
        <div class="lc-pphoto-tile" data-phidx="${idx}">
          <a class="lc-pphoto-img" href="${esc(ph.url)}" target="_blank" rel="noopener" title="Open full size">
            <img src="${esc(ph.url)}" alt="${esc(part.part_name)} photo ${idx + 1}">
            ${idx === 0 ? `<em class="lc-pphoto-cov">Cover</em>` : ""}
          </a>
          <div class="lc-pphoto-acts">
            ${idx > 0 ? `<button type="button" class="lc-pphoto-btn" data-phcov="${idx}" title="Set as cover photo">Cover</button>` : `<span class="lc-pphoto-lbl">Primary</span>`}
            <a class="lc-pphoto-btn" href="${esc(ph.url)}" download="${esc(part.sku)}-${idx + 1}.jpg" title="Download photo">Save</a>
            <button type="button" class="lc-pphoto-btn del" data-phrm="${idx}" aria-label="Remove photo ${idx + 1}">&times;</button>
          </div>
        </div>`).join("");

      phWrap.querySelectorAll("[data-phcov]").forEach(b => b.onclick = () => {
        const i = +b.dataset.phcov;
        if (i > 0 && i < draftPhotos.length) {
          const [picked] = draftPhotos.splice(i, 1);
          draftPhotos.unshift(picked);
          renderPhotos();
        }
      });
      phWrap.querySelectorAll("[data-phrm]").forEach(b => b.onclick = () => {
        const i = +b.dataset.phrm;
        if (i >= 0 && i < draftPhotos.length) {
          draftPhotos.splice(i, 1);
          renderPhotos();
        }
      });
    }
    renderPhotos();

    if (addPhotoBtn && photoIn) {
      addPhotoBtn.onclick = () => { photoIn.value = ""; photoIn.click(); };
      photoIn.onchange = async () => {
        const files = [...(photoIn.files || [])];
        if (!files.length) return;
        addPhotoBtn.disabled = true;
        addPhotoBtn.textContent = `Uploading ${files.length}…`;
        let added = 0;
        try {
          for (let i = 0; i < files.length; i++) {
            const f = files[i];
            if (!f.type.startsWith("image/")) continue;
            const { blob, dataUrl } = await compressPartPhoto(f);
            const path = `parts/${skuTag(part.car_id)}-${String(part.part_key).replace(/[^a-z0-9_-]/gi, "_")}-${Date.now()}-${i}.jpg`;
            let finalUrl = dataUrl;
            let finalPath = path;
            try {
              if (blob && ctx?.sb?.storage?.from) {
                const upRes = await ctx.sb.storage.from("photos").upload(path, blob, { contentType: "image/jpeg", cacheControl: "31536000" });
                if (!upRes?.error) {
                  const pub = ctx.sb.storage.from("photos").getPublicUrl(path);
                  const pubUrl = pub?.data?.publicUrl;
                  if (pubUrl && safeImgUrl(pubUrl)) finalUrl = pubUrl;
                } else {
                  finalPath = "";
                }
              } else {
                finalPath = "";
              }
            } catch {
              finalPath = "";
            }
            draftPhotos.push({ path: finalPath, url: finalUrl, added_at: new Date().toISOString() });
            added++;
          }
          renderPhotos();
          if (added) ctx.toast(`Added ${added} part photo${added === 1 ? "" : "s"} — click Save Changes`);
        } catch (err) {
          ctx.toast("Could not read photo: " + (err?.message || err));
        } finally {
          addPhotoBtn.disabled = false;
          addPhotoBtn.textContent = "+ Add Part Photo";
        }
      };
    }

    const collectDraft = () => ({
      ...part,
      ask_cad: isSold ? part.ask_cad : Math.max(0, Number(askIn?.value || 0)),
      part_status: isSold ? "sold" : normalizePartStatus(statusSel?.value || part.part_status),
      condition_grade: dlg.querySelector("#lcEdGrade")?.value || part.condition_grade,
      oem_part_number: String(dlg.querySelector("#lcEdOem")?.value || "").trim(),
      donor_odometer_km: clampOdometer(dlg.querySelector("#lcEdOdo")?.value),
      listed_channels: [...draftChannels],
      part_photos: draftPhotos.map(x => ({ ...x })),
      part_notes: String(dlg.querySelector("#lcEdNotes")?.value || "").trim(),
    });

    dlg.querySelector("#lcEdCopy").onclick = () => copyPartAd(collectDraft());

    const sellBtn = dlg.querySelector("#lcEdSell");
    if (sellBtn) sellBtn.onclick = async () => {
      const saveBtn = dlg.querySelector("#lcEdSave");
      sellBtn.disabled = true;
      if (saveBtn) saveBtn.disabled = true;
      const draft = collectDraft();
      const nextChannels = (draft.part_status === "in_stock" || draft.part_status === "scrapped") ? [] : draft.listed_channels;
      const draftPatch = {
        ask_cad: draft.ask_cad,
        oem_part_number: draft.oem_part_number || null,
        condition_grade: draft.condition_grade,
        donor_odometer_km: draft.donor_odometer_km,
        part_notes: draft.part_notes || null,
        part_photos: draft.part_photos,
        listed_channels: nextChannels,
        part_status: draft.part_status,
      };
      const ok = await savePart(part, draftPatch);
      if (!ok) {
        sellBtn.disabled = false;
        if (saveBtn) saveBtn.disabled = false;
        return;
      }
      const savedLatest = invMap.get(key) || {};
      const updatedPart = {
        ...draft,
        ...savedLatest,
        part_status: normalizePartStatus(savedLatest.part_status || draft.part_status),
        condition_grade: normalizeGrade(savedLatest.condition_grade || draft.condition_grade, part.part_key),
        listed_channels: Array.isArray(savedLatest.listed_channels) ? savedLatest.listed_channels : nextChannels,
        part_photos: sanitizePartPhotos(savedLatest.part_photos ?? draft.part_photos),
      };
      dlg.close();
      promptSale(updatedPart, onDone);
    };

    const refBtn = dlg.querySelector("#lcEdRefund");
    if (refBtn) refBtn.onclick = () => {
      dlg.close();
      promptRefund(part, "in_stock", onDone);
    };

    form.onsubmit = async e => {
      e.preventDefault();
      const saveBtn = dlg.querySelector("#lcEdSave");
      saveBtn.disabled = true;
      const draft = collectDraft();
      const nextChannels = (draft.part_status === "in_stock" || draft.part_status === "scrapped") ? [] : draft.listed_channels;
      const patch = {
        ask_cad: draft.ask_cad,
        part_status: draft.part_status,
        condition_grade: draft.condition_grade,
        oem_part_number: draft.oem_part_number || null,
        donor_odometer_km: draft.donor_odometer_km,
        listed_channels: nextChannels,
        part_photos: draft.part_photos,
        part_notes: draft.part_notes || null,
      };
      const ok = await savePart(part, patch);
      if (!ok) {
        saveBtn.disabled = false;
        return;
      }
      dlg.close();
      if (!isSold && draft.part_status === "scrapped" && prevStatus !== "scrapped") {
        ctx.toast("Marked Damaged / Bad", "Undo", async () => {
          if (await savePart(part, { part_status: prevStatus, listed_channels: prevChannels })) {
            ctx.toast("Restored part to warehouse");
            onDone ? onDone() : renderNav();
          }
        });
      } else {
        ctx.toast(`Saved ${part.part_name}`);
      }
      onDone ? onDone() : renderNav();
    };
  }

  function openAddPartModal(carOrNull, onDone) {
    if (!ready) return ctx.toast("Yard OS lifecycle tables are still loading — try again in a moment.");
    const esc = ctx.esc;
    const cars = ownedCars().sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
    if (!carOrNull && !cars.length) return ctx.toast("Add an In-Sheet vehicle first.");

    let dlg = document.getElementById("lcAddPartDlg");
    if (!dlg) {
      dlg = document.createElement("dialog");
      dlg.id = "lcAddPartDlg";
      dlg.className = "small";
      document.body.appendChild(dlg);
    }

    dlg.innerHTML = `<h2 style="margin:0;font-size:18px">+ Add Individual Part</h2>
      <p style="margin:2px 0 8px;font-size:12.5px;color:var(--mute)">${carOrNull ? `Donor: <b>${esc(carOrNull.id)} · ${esc(ymmSafe(carOrNull))}</b>` : "Pick a donor vehicle and Hollander quick-preset or custom part."}</p>
      <div class="lc-presets" aria-label="Hollander Quick-Pick Presets">
        ${HOLLANDER_PRESETS.map((pr, idx) => `<button type="button" class="lc-preset" data-lcpr="${idx}">${esc(pr.name)}</button>`).join("")}
      </div>
      <form id="lcAddPartF" class="lc-dlg-form">
        ${carOrNull ? `<input type="hidden" name="car_id" value="${esc(carOrNull.id)}">` : `
          <label><span>Donor Vehicle</span>
            <select name="car_id" required>${cars.map(c => `<option value="${esc(c.id)}">${esc(c.id)} · ${esc(ymmSafe(c))}</option>`).join("")}</select>
          </label>`}
        <label><span>Part Name *</span>
          <input name="part_name" required placeholder="e.g. Catalytic Converter, Door Front LH">
        </label>
        <div class="lc-dlg-grid2">
          <label><span>Category</span>
            <select name="category">${PART_CATEGORIES.map(cat => `<option value="${esc(cat)}">${esc(cat)}</option>`).join("")}</select>
          </label>
          <label><span>ARA Condition Grade</span>
            <select name="grade">${ARA_GRADES.map(g => `<option value="${esc(g)}">${esc(g)}</option>`).join("")}</select>
          </label>
        </div>
        <div class="lc-dlg-grid2">
          <label><span>Ask Price (CAD)</span>
            <input name="ask_cad" type="number" inputmode="decimal" step="any" min="0" placeholder="e.g. 350">
          </label>
          <label><span>Initial Status</span>
            <select name="status">
              <option value="in_stock" selected>In Stock (Unlisted)</option>
              <option value="listed">Listed (Ads Live)</option>
            </select>
          </label>
        </div>
        <label><span>Stamped OEM #</span>
          <input name="oem" placeholder="Optional OEM #">
        </label>
        <label><span>Notes</span>
          <input name="notes" placeholder="Paint code, trim, damage notes...">
        </label>
        <div class="row" style="justify-content:flex-end;margin-top:4px">
          <button type="button" class="ib" id="lcAddNo">Cancel</button>
          <button class="ib pri" id="lcAddOk">Add Part</button>
        </div>
      </form>`;

    dlg.showModal();
    const form = dlg.querySelector("#lcAddPartF");
    dlg.querySelectorAll("[data-lcpr]").forEach(b => b.onclick = () => {
      const pr = HOLLANDER_PRESETS[+b.dataset.lcpr];
      if (!pr) return;
      form.elements.part_name.value = pr.name;
      form.elements.category.value = pr.cat;
      form.elements.ask_cad.value = pr.ask;
      dlg.querySelectorAll("[data-lcpr]").forEach(x => x.setAttribute("aria-pressed", String(x === b)));
      form.elements.ask_cad.focus();
    });
    const cancel = () => dlg.close();
    dlg.oncancel = e => { e.preventDefault(); cancel(); };
    dlg.querySelector("#lcAddNo").onclick = cancel;
    form.onsubmit = async e => {
      e.preventDefault();
      const fd = new FormData(form);
      const targetCarId = String(fd.get("car_id") || "");
      const targetCar = findCar(targetCarId);
      const partName = String(fd.get("part_name") || "").trim();
      if (!targetCarId || !partName) return;
      const slug = partName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 24) || "part";
      let partKey = `custom_${slug}`;
      let suffix = 2;
      while (invMap.has(`${targetCarId}::${partKey}`)) {
        partKey = `custom_${slug}_${suffix++}`;
      }
      const sku = nextSku(targetCarId);
      const ask = Math.max(0, Number(fd.get("ask_cad") || 0));
      const status = normalizePartStatus(String(fd.get("status") || "in_stock"));
      const btn = dlg.querySelector("#lcAddOk");
      btn.disabled = true;
      const ok = await savePart({
        sku,
        car_id: targetCarId,
        part_key: partKey,
        part_name: partName,
        is_custom: true,
        category: String(fd.get("category") || "Other"),
        condition_grade: String(fd.get("grade") || "A · Clean (0-1u)"),
        oem_part_number: String(fd.get("oem") || "").trim(),
        fits_models: targetCar ? [ymmSafe(targetCar)].filter(Boolean) : [],
        part_status: status,
        ask_cad: ask,
        listed_channels: [],
        sold_cad: 0,
        hst_cad: 0,
        part_notes: String(fd.get("notes") || "").trim(),
        donor_odometer_km: targetCar?.odometer_km || null,
        stocked_at: new Date().toISOString(),
      }, { is_custom: true, part_status: status, stocked_at: new Date().toISOString() });
      if (!ok) {
        btn.disabled = false;
        return;
      }
      dlg.close();
      ctx.toast(`Added ${partName} (${sku})`);
      onDone ? onDone() : renderNav();
    };
  }

  async function clearPartAds(p, onDone) {
    const ok = await savePart(p, { listed_channels: [] });
    if (ok) {
      ctx.toast("Ads marked taken down ✓");
      onDone ? onDone() : renderNav();
    }
  }

  async function copyPartAd(p) {
    const lines = [
      `${p.carLabel || p.car_id} — ${p.part_name}${p.ask_cad > 0 ? ` (${CAD(p.ask_cad)} CAD)` : ""}`,
      "",
      `Condition: ${p.condition_grade || "A · Clean (0-1u)"}`,
    ];
    if (p.oem_part_number) lines.push(`Stamped OEM #: ${p.oem_part_number}`);
    if (Array.isArray(p.fits_models) && p.fits_models.length) {
      lines.push(`Fits / Cross-Model Interchange: ${p.fits_models.join(", ")}`);
    }
    if (p.donor_odometer_km) {
      lines.push(`Donor Odometer: ${Number(p.donor_odometer_km).toLocaleString("en-CA")} km`);
    }
    lines.push(`Stock SKU: ${p.sku}`);
    lines.push("");
    lines.push("Excel Auto Salvage — Halifax, NS. Local Halifax pickup or Maritime shipping available. Message with your year/make/model or VIN to confirm fitment.");
    const text = lines.join("\n");

    let copied = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch {}
    }
    if (!copied) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
        const openDlgs = document.querySelectorAll("dialog[open]");
        const hostEl = openDlgs.length ? openDlgs[openDlgs.length - 1] : document.body;
        hostEl.appendChild(ta);
        ta.select();
        copied = document.execCommand("copy");
        ta.remove();
      } catch {}
    }
    ctx.toast(copied ? "Listing ad copied — paste into FB Marketplace or Kijiji" : "Could not copy ad — check browser clipboard permissions.");
  }

  function promptRefund(target, nextStatusOpt, onDone) {
    const esc = ctx.esc;
    const isWhole = Boolean(target._wholeCar);
    let fdlg = document.getElementById("lcRefundDlg");
    if (!fdlg) {
      fdlg = document.createElement("dialog");
      fdlg.id = "lcRefundDlg";
      fdlg.className = "small";
      document.body.appendChild(fdlg);
    }
    const itemTitle = isWhole ? `${target.car_id} · ${target.carLabel} (Whole Vehicle)` : `${target.part_name} (${target.sku})`;
    const origPrice = isWhole ? target.sold_whole_cad : target.sold_cad;
    const origHst = isWhole ? target.sold_whole_hst_cad : target.hst_cad;
    const origInv = isWhole ? target.sold_whole_invoice : target.invoice_no;
    const defaultNext = normalizePartStatus(nextStatusOpt || "in_stock");
    const wholeTargetStage = isWhole && nextStatusOpt && STAGE_MAP[normalizeStage(nextStatusOpt)] ? normalizeStage(nextStatusOpt) : "ready_for_sale";

    fdlg.innerHTML = `<h2 style="margin:0;font-size:18px">Refund / Return Sale</h2>
      <p style="margin:3px 0 8px;font-size:13px;color:var(--mute)"><b>${esc(itemTitle)}</b></p>
      <div class="lc-warn-box">
        <div style="font-size:12.5px">
          ${origInv ? `Invoice <b>${esc(origInv)}</b> · ` : ""}Original Pre-Tax: <b>${CAD2(origPrice)}</b>${origHst > 0 ? ` + HST <b>${CAD2(origHst)}</b>` : ""}
        </div>
        <div style="font-size:12px;color:var(--mute);margin-top:3px">Confirming zeroes sale revenue &amp; HST cleanly from P&amp;L and clears invoice data${isWhole ? ` (moves vehicle to <b>${esc((STAGE_MAP[wholeTargetStage] || STAGE_MAP.ready_for_sale).short)}</b>)` : ""}.</div>
      </div>
      <div class="lc-reasons">
        ${REFUND_REASONS.map(r => `<button type="button" class="lc-preset" data-lcr="${esc(r)}">${esc(r)}</button>`).join("")}
      </div>
      <form id="lcRefF" class="lc-dlg-form">
        <label><span>Return / Void Reason</span>
          <input name="reason" placeholder="e.g. Defective / 30-day warranty, Wrong fitment, Logged by mistake">
        </label>
        ${isWhole ? "" : `
          <label><span>Return Part To Status</span>
            <select name="nextStatus">
              ${PART_STATUSES.filter(s => s.id !== "sold").map(s => `<option value="${s.id}" ${s.id === defaultNext ? "selected" : ""}>${esc(s.label)}</option>`).join("")}
            </select>
          </label>`}
        <div class="row" style="justify-content:flex-end;margin-top:4px">
          <button type="button" class="ib" id="lcRefNo">Cancel</button>
          <button class="ib del" id="lcRefOk">Confirm Refund</button>
        </div>
      </form>`;
    fdlg.showModal();
    const form = fdlg.querySelector("#lcRefF");
    fdlg.querySelectorAll("[data-lcr]").forEach(b => b.onclick = () => {
      form.elements.reason.value = b.dataset.lcr;
      form.elements.reason.focus();
    });
    const cancel = () => { fdlg.close(); onDone ? onDone() : renderNav(); };
    fdlg.oncancel = e => { e.preventDefault(); cancel(); };
    fdlg.querySelector("#lcRefNo").onclick = cancel;
    form.onsubmit = async e => {
      e.preventDefault();
      const data = new FormData(form);
      const reason = String(data.get("reason") || "").trim() || "Refunded / returned";
      const refBtn = fdlg.querySelector("#lcRefOk");
      refBtn.disabled = true;
      let ok = false;
      if (isWhole) {
        const curNotes = getState(target.car_id).shop_notes;
        const noteLine = `[Refund ${todayISO()}] ${reason}`;
        ok = await saveLifecycle(target.car_id, {
          lifecycle_stage: wholeTargetStage,
          sold_whole_cad: 0,
          sold_whole_hst_cad: 0,
          sold_whole_buyer: null,
          sold_whole_channel: null,
          sold_whole_payment: null,
          sold_whole_at: null,
          sold_whole_invoice: null,
          shop_notes: curNotes ? `${curNotes}\n${noteLine}` : noteLine,
        });
      } else {
        const nextSt = normalizePartStatus(String(data.get("nextStatus") || defaultNext));
        ok = await savePart(target, {
          part_status: nextSt,
          listed_channels: [],
          sold_cad: 0,
          hst_cad: 0,
          sold_channel: null,
          sold_buyer: null,
          sold_at: null,
          payment_method: null,
          invoice_no: null,
          warranty_terms: null,
          return_note: reason,
        });
      }
      if (!ok) {
        refBtn.disabled = false;
        return;
      }
      fdlg.close();
      ctx.toast("Sale refunded & removed from P&L");
      onDone ? onDone() : renderNav();
    };
  }

  function promptSale(p, onDone) {
    openSaleModal({ kind: "part", p }, onDone);
  }

  function promptWholeSale(c, onDone) {
    openSaleModal({ kind: "whole", c }, onDone);
  }

  function openSaleModal(cfg, onDone) {
    const esc = ctx.esc;
    const isWhole = cfg.kind === "whole";
    const car = isWhole ? cfg.c : findCar(cfg.p.car_id);
    const st = car ? getState(car) : null;
    const defaultPrice = isWhole ? (st?.ask_whole_cad || st?.sold_whole_cad || "") : (cfg.p.ask_cad || "");
    const defaultWarranty = isWhole
      ? "As-Is / Core / Final Sale"
      : (cfg.p.part_key === "engine" || cfg.p.part_key === "transmission")
        ? "90-Day Drivetrain Warranty"
        : "30-Day Standard Replacement";
    const previewInvNo = nextInvoiceNo();
    const activeAds = !isWhole && Array.isArray(cfg.p.listed_channels) ? cfg.p.listed_channels : [];

    let sd = document.getElementById("lcSaleDlg");
    if (!sd) {
      sd = document.createElement("dialog");
      sd.id = "lcSaleDlg";
      sd.className = "small";
      document.body.appendChild(sd);
    }

    sd.innerHTML = `<h2 style="margin:0;font-size:18px">${isWhole ? "Log Whole Vehicle Sale" : "Log Part Sale"}</h2>
      <p style="margin:2px 0 8px;font-size:13px;color:var(--mute)">
        <b>${esc(isWhole ? `${car.id} · ${ymmSafe(car)}` : cfg.p.part_name)}</b>
        ${isWhole ? "" : ` · <span class="mono">${esc(cfg.p.sku)}</span> (${esc(cfg.p.carLabel)})`}
        <br><span class="mono" style="font-size:11.5px">Invoice # ${esc(previewInvNo)}</span>
      </p>
      ${activeAds.length ? `<div class="lc-takedown" style="margin-bottom:8px">Active ads on: <b>${esc(activeAds.join(", "))}</b> — remember to take down after sale!</div>` : ""}
      <form id="lcSaleF" class="lc-dlg-form">
        <label><span>Pre-Tax Sale Price (CAD) *</span>
          <input name="price" type="number" inputmode="decimal" step="any" min="0.01" required value="${esc(defaultPrice)}" placeholder="e.g. 650">
        </label>
        <label class="ck" style="min-height:34px;margin:0">
          <input type="checkbox" name="chargeHst" checked>
          <span>Charge 14% Nova Scotia HST</span>
        </label>
        <div class="lc-hst-box" id="lcHstCalc"></div>
        <div class="lc-dlg-grid2">
          <label><span>Payment Method</span>
            <select name="payment">${PAYMENT_METHODS.map(pm => `<option value="${esc(pm)}">${esc(pm)}</option>`).join("")}</select>
          </label>
          <label><span>Sales Channel</span>
            <select name="channel">${SALE_CHANNELS.map(ch => `<option value="${esc(ch)}">${esc(ch)}</option>`).join("")}</select>
          </label>
        </div>
        <label><span>Buyer / Shop Name</span>
          <input name="buyer" value="${esc(isWhole && st?.sold_whole_buyer ? st.sold_whole_buyer : "Halifax Walk-In Buyer")}" placeholder="e.g. Steele Collision / John Smith">
        </label>
        <label><span>Warranty Terms</span>
          <select name="warranty">${WARRANTY_TERMS.map(w => `<option value="${esc(w)}" ${w === defaultWarranty ? "selected" : ""}>${esc(w)}</option>`).join("")}</select>
        </label>
        <div class="row" style="justify-content:flex-end;margin-top:6px;gap:8px;flex-wrap:wrap">
          <button type="button" class="ib" id="lcSaleNo">Cancel</button>
          <button type="submit" class="ib" id="lcSaleOk" data-print="0">Confirm Sale</button>
          <button type="submit" class="ib pri" id="lcSalePrint" data-print="1">Confirm &amp; Print Receipt &#128424;</button>
        </div>
      </form>`;

    sd.showModal();
    const form = sd.querySelector("#lcSaleF");
    const pIn = form.elements.price;
    const hstCb = form.elements.chargeHst;
    const calcEl = sd.querySelector("#lcHstCalc");
    let wantPrint = false;

    const updateTotals = () => {
      const sub = round2(Math.max(0, Number(pIn.value || 0)));
      const hst = hstCb.checked ? round2(sub * NS_HST_RATE) : 0;
      const tot = round2(sub + hst);
      calcEl.innerHTML = `<span>Subtotal: <b>${CAD2(sub)}</b></span><span>NS HST (14%): <b>${CAD2(hst)}</b></span><span class="tot">Total: <b>${CAD2(tot)}</b></span>`;
    };
    updateTotals();
    pIn.oninput = updateTotals;
    hstCb.onchange = updateTotals;
    if (pIn) { pIn.focus(); pIn.select(); }

    sd.querySelector("#lcSaleOk").onclick = () => { wantPrint = false; };
    sd.querySelector("#lcSalePrint").onclick = () => { wantPrint = true; };

    const cancel = () => { sd.close(); onDone ? onDone() : renderNav(); };
    sd.oncancel = e => { e.preventDefault(); cancel(); };
    sd.querySelector("#lcSaleNo").onclick = cancel;

    form.onsubmit = async e => {
      e.preventDefault();
      const fd = new FormData(form);
      const sub = round2(Number(fd.get("price") || 0));
      if (!(sub > 0)) {
        ctx.toast("Enter a pre-tax sale price greater than $0.00.");
        pIn?.focus();
        return;
      }
      const hst = hstCb.checked ? round2(sub * NS_HST_RATE) : 0;
      const payment = String(fd.get("payment") || "E-Transfer");
      const channel = String(fd.get("channel") || "Halifax Walk-In / Shop");
      const buyer = String(fd.get("buyer") || "Halifax Walk-In Buyer").trim() || "Halifax Walk-In Buyer";
      const warranty = String(fd.get("warranty") || defaultWarranty);
      const dateStr = todayISO();
      const invNo = nextInvoiceNo();
      const shouldPrint = e.submitter ? e.submitter.dataset.print === "1" : wantPrint;
      const preWin = shouldPrint ? window.open("", "_blank", "width=840,height=920") : null;

      const okBtn = sd.querySelector("#lcSaleOk");
      const prBtn = sd.querySelector("#lcSalePrint");
      okBtn.disabled = true;
      prBtn.disabled = true;

      let ok = false;
      let receiptObj = null;
      try {
        if (isWhole) {
          ok = await saveLifecycle(car.id, {
            lifecycle_stage: "closed_sold",
            sold_whole_cad: sub,
            sold_whole_hst_cad: hst,
            sold_whole_payment: payment,
            sold_whole_channel: channel,
            sold_whole_buyer: buyer,
            sold_whole_at: dateStr,
            sold_whole_invoice: invNo,
          });
          receiptObj = {
            invoice_no: invNo,
            date: dateStr,
            buyer,
            channel,
            payment_method: payment,
            warranty_terms: warranty,
            car_id: car.id,
            carLabel: ymmSafe(car),
            vin: car.vin?.v || "—",
            odometer_km: car.odometer_km || null,
            sku: car.id,
            part_name: `Complete Vehicle — ${ymmSafe(car)}`,
            oem_part_number: "Whole Unit",
            condition_grade: "As-Is Salvage / Whole",
            subtotal: sub,
            hst,
            total: round2(sub + hst),
          };
        } else {
          ok = await savePart(cfg.p, {
            part_status: "sold",
            sold_cad: sub,
            hst_cad: hst,
            payment_method: payment,
            sold_channel: channel,
            sold_buyer: buyer,
            warranty_terms: warranty,
            invoice_no: invNo,
            sold_at: dateStr,
            return_note: null,
          });
          receiptObj = {
            invoice_no: invNo,
            date: dateStr,
            buyer,
            channel,
            payment_method: payment,
            warranty_terms: warranty,
            car_id: cfg.p.car_id,
            carLabel: cfg.p.carLabel,
            vin: car?.vin?.v || "—",
            odometer_km: cfg.p.donor_odometer_km || car?.odometer_km || null,
            sku: cfg.p.sku,
            part_name: cfg.p.part_name,
            oem_part_number: cfg.p.oem_part_number || "—",
            condition_grade: cfg.p.condition_grade || "A · Clean (0-1u)",
            subtotal: sub,
            hst,
            total: round2(sub + hst),
          };
        }
      } catch (err) {
        ok = false;
        ctx.toast(ctx.why ? ctx.why(err) : String(err?.message || err));
      }

      if (!ok) {
        try { preWin?.close(); } catch {}
        okBtn.disabled = false;
        prBtn.disabled = false;
        return;
      }
      sd.close();
      if (activeAds.length) {
        ctx.toast(`Sold ${CAD2(sub + hst)}! Take down ads: ${activeAds.join(", ")}`, "Ads Taken Down ✓", () => clearPartAds(cfg.p, onDone));
      } else {
        ctx.toast(`Logged ${invNo}: ${CAD2(sub + hst)}`);
      }
      onDone ? onDone() : renderNav();
      if (shouldPrint && receiptObj) printInvoice(receiptObj, preWin);
    };
  }

  function printInvoice(sale, preOpenedWin) {
    const esc = ctx.esc;
    const w = preOpenedWin || window.open("", "_blank", "width=840,height=920");
    if (!w) return ctx.toast("Popup blocked — allow popups to print receipt.");
    const odoStr = sale.odometer_km ? `${Number(sale.odometer_km).toLocaleString("en-CA")} km` : "Unverified";
    const sub = round2(sale.subtotal ?? sale.sold_cad ?? 0);
    const hst = round2(sale.hst ?? sale.hst_cad ?? 0);
    const tot = round2(sale.total ?? (sub + hst));
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Invoice ${esc(sale.invoice_no || "Receipt")} — Excel Auto Salvage</title>
<style>
  *{box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#141416;margin:0;padding:28px;background:#fff;line-height:1.45}
  .sheet{max-width:740px;margin:0 auto;border:1.5px solid #141416;border-radius:10px;padding:28px}
  .top{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #141416;padding-bottom:14px;margin-bottom:18px;gap:16px}
  .brand h1{margin:0;font-size:22px;letter-spacing:-.02em}
  .brand p{margin:3px 0 0;font-size:12.5px;color:#555}
  .invmeta{text-align:right;font-size:12.5px}
  .invmeta b{display:block;font-size:17px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:18px}
  .card{background:#f7f6f2;border:1px solid #dddad2;border-radius:8px;padding:11px 13px;font-size:12.5px}
  .card h3{margin:0 0 6px;font-size:10.5px;text-transform:uppercase;letter-spacing:.06em;color:#666}
  .card b{font-size:14px}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  table{width:100%;border-collapse:collapse;margin-bottom:18px;font-size:13px}
  th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#555;border-bottom:1.5px solid #141416;padding:8px 6px}
  td{padding:10px 6px;border-bottom:1px solid #e4e2dc;vertical-align:top}
  th.num,td.num{text-align:right;font-variant-numeric:tabular-nums}
  .totals{width:280px;margin-left:auto;border:1px solid #dddad2;border-radius:8px;padding:10px 14px;background:#faf9f6;font-size:13.5px}
  .totals div{display:flex;justify-content:space-between;padding:4px 0}
  .totals .grand{border-top:1.5px solid #141416;margin-top:6px;padding-top:8px;font-size:16px;font-weight:800}
  .warranty{margin-top:20px;border:1px solid #d4d1c8;border-radius:8px;padding:12px 14px;background:#fbfaf7;font-size:11.5px;color:#333}
  .warranty h4{margin:0 0 5px;font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:#141416}
  .sig{margin-top:22px;display:grid;grid-template-columns:1fr 1fr;gap:28px;font-size:11.5px;color:#555}
  .sig div{border-top:1px solid #999;padding-top:5px}
  @media print{body{padding:0}.sheet{border:0;padding:8px}}
</style></head><body>
<div class="sheet">
  <div class="top">
    <div class="brand">
      <h1>EXCEL AUTO SALVAGE</h1>
      <p>Halifax, Nova Scotia · B3K 1A1 · Used OEM Auto Parts &amp; Salvage</p>
    </div>
    <div class="invmeta">
      <b>${esc(sale.invoice_no || "RECEIPT")}</b>
      <div>Date: ${esc(sale.date || todayISO())}</div>
      <div>Payment: ${esc(sale.payment_method || "—")}</div>
      <div>Channel: ${esc(sale.channel || "—")}</div>
    </div>
  </div>
  <div class="grid2">
    <div class="card">
      <h3>Bill To / Buyer</h3>
      <b>${esc(sale.buyer || "Halifax Walk-In Buyer")}</b>
    </div>
    <div class="card">
      <h3>Donor Vehicle</h3>
      <b>${esc(sale.car_id || "")}${sale.carLabel ? " · " + esc(sale.carLabel) : ""}</b><br>
      VIN: <span class="mono">${esc(sale.vin || "—")}</span><br>
      Odometer: ${esc(odoStr)}
    </div>
  </div>
  <table>
    <thead><tr><th>SKU</th><th>Description &amp; Stamped OEM #</th><th>ARA Grade</th><th class="num">Amount (CAD)</th></tr></thead>
    <tbody>
      <tr>
        <td class="mono">${esc(sale.sku || "—")}</td>
        <td><b>${esc(sale.part_name || "Used OEM Part")}</b><br><small>OEM #: <span class="mono">${esc(sale.oem_part_number || "Verify on part")}</span></small></td>
        <td>${esc(sale.condition_grade || "A · Clean (0-1u)")}</td>
        <td class="num"><b>${esc(CAD2(sub))}</b></td>
      </tr>
    </tbody>
  </table>
  <div class="totals">
    <div><span>Subtotal</span><span>${esc(CAD2(sub))}</span></div>
    <div><span>NS HST (14%)</span><span>${esc(CAD2(hst))}</span></div>
    <div class="grand"><span>Total Paid (CAD)</span><span>${esc(CAD2(tot))}</span></div>
  </div>
  <div class="warranty">
    <h4>Salvage Warranty &amp; Return Terms — ${esc(sale.warranty_terms || "30-Day Standard Replacement")}</h4>
    <p style="margin:0">Used OEM mechanical and body parts carry a standard <b>30-day replacement warranty</b> (or 90-day drivetrain warranty if specified above) from invoice date unless sold <b>As-Is / Core / Final Sale</b>. Electrical modules, ECMs, computers, sensors, airbags, and cut sheet metal are <b>non-returnable</b> once installed or opened. Labor, fluids, towing, and diagnostic charges are not covered. Original invoice and unaltered Excel Auto Salvage paint/heat-tab marks are strictly required for any warranty exchange. Buyer is responsible for verifying stamped OEM part number and final vehicle fitment.</p>
  </div>
  <div class="sig">
    <div>Customer Signature / Acknowledgment</div>
    <div>Excel Auto Salvage Authorized Representative</div>
  </div>
</div>
<script>window.onload=function(){setTimeout(function(){window.print();},180);};</script>
</body></html>`;
    w.document.open();
    w.document.write(html);
    w.document.close();
  }

  function printManifest(c) {
    const esc = ctx.esc;
    const w = window.open("", "_blank");
    if (!w) return ctx.toast("Popup blocked — allow popups to print manifest.");
    const m = metrics(c);
    const ordered = [...m.cp].sort((a, b) => (Number(b.ask_cad || 0) - Number(a.ask_cad || 0)) || a.sku.localeCompare(b.sku));
    const odoStr = c.odometer_km ? `${Number(c.odometer_km).toLocaleString("en-CA")} km` : "Unverified";
    const stockTotal = ordered.filter(p => p.part_status !== "sold").reduce((s, p) => s + Number(p.ask_cad || 0), 0);
    const soldTotal = ordered.filter(p => p.part_status === "sold").reduce((s, p) => s + Number(p.sold_cad || 0), 0);
    const totalsStr = `${ordered.length} parts · Stock ${CAD(stockTotal)} · Sold ${CAD(soldTotal)}`;
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Whole-Car Parts Manifest — ${esc(c.id)} ${esc(ymmSafe(c))}</title>
<style>
  *{box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#111;margin:0;padding:22px;background:#fff}
  .hdr{border:2px solid #111;border-radius:8px;padding:14px 16px;margin-bottom:14px}
  .hdrtop{display:flex;justify-content:space-between;align-items:baseline;gap:12px;border-bottom:1.5px solid #111;padding-bottom:8px;margin-bottom:10px}
  .hdrtop h1{margin:0;font-size:19px}.hdrtop span{font-size:12px;font-weight:700;text-transform:uppercase}
  .specs{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;font-size:12px}
  .specs div span{display:block;font-size:10px;text-transform:uppercase;color:#555;font-weight:700}
  .specs div b{font-size:13px}.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  table{width:100%;border-collapse:collapse;font-size:12px}
  th{text-align:left;background:#111;color:#fff;padding:7px 8px;font-size:10.5px;text-transform:uppercase;letter-spacing:.04em}
  td{border:1px solid #222;padding:7px 8px;vertical-align:top}
  th.num,td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
  .foot{margin-top:14px;display:flex;justify-content:space-between;font-size:12px;border-top:1px solid #999;padding-top:8px;gap:12px}
  @media print{body{padding:0}}
</style></head><body>
<div class="hdr">
  <div class="hdrtop">
    <h1>WHOLE-CAR PARTS MANIFEST &amp; TAG SHEET &middot; ${esc(c.id)} — ${esc(ymmSafe(c))}</h1>
    <span>Excel Auto Salvage &middot; ${esc(todayISO())}</span>
  </div>
  <div class="specs">
    <div><span>VIN</span><b class="mono">${esc(c.vin?.v || "Not read")}</b></div>
    <div><span>Engine / Code</span><b>${esc(c.spec?.engine_code || c.decoded?.engine || "—")}</b></div>
    <div><span>Trans / Code</span><b>${esc(c.spec?.transmission_code || c.decoded?.transmission || "—")}</b></div>
    <div><span>Paint / Colour</span><b>${esc([c.paint_code, c.colour].filter(Boolean).join(" · ") || "—")}</b></div>
    <div><span>Odometer</span><b>${esc(odoStr)}</b></div>
    <div><span>Stripped By</span><b>${esc(m.st.assigned_to || "Unassigned")}</b></div>
    <div><span>Teardown Hours</span><b>${esc(m.st.actual_labor_hrs || 0)} hrs</b></div>
    <div><span>Status</span><b>${esc(getStageInfo(c.id).short)} (${esc(totalsStr)})</b></div>
  </div>
</div>
<table>
  <thead><tr><th>SKU</th><th>Part Name</th><th>Stamped OEM #</th><th>ARA Grade</th><th class="num">Ask CAD</th><th>Fits Models</th><th>Status</th><th>Notes</th></tr></thead>
  <tbody>
    ${ordered.map(p => `<tr>
      <td class="mono"><b>${esc(p.sku)}</b></td>
      <td><b>${esc(p.part_name)}</b><br><small style="color:#555">${esc(p.category || "")}</small></td>
      <td class="mono">${esc(p.oem_part_number || "")}</td>
      <td>${esc(p.condition_grade || "")}</td>
      <td class="num"><b>${esc(p.part_status === "sold" ? `Sold ${CAD(p.sold_cad)}` : CAD(p.ask_cad))}</b></td>
      <td>${esc((p.fits_models || []).slice(0, 4).join(", ") || "—")}</td>
      <td>${esc(partStatusLabel(p.part_status))}</td>
      <td>${esc(p.part_notes || "")}</td>
    </tr>`).join("")}
  </tbody>
</table>
<div class="foot">
  <span>Notes: ${esc(m.st.shop_notes || "Tag each part with SKU, confirm stamped OEM #, and mark paint/heat-tab before storage.")}</span>
  <span>Sign-Off: ______________________</span>
</div>
<script>window.onload=function(){setTimeout(function(){window.print();},180);};</script>
</body></html>`;
    w.document.open();
    w.document.write(html);
    w.document.close();
  }

  function compDeltaHTML(p) {
    if (p.pricing_mode === "range_recommended" && p.low_cad != null && p.high_cad != null) {
      return `<div class="lc-comp-hint">CP Range ${CAD(p.low_cad)}&ndash;${CAD(p.high_cad)} &middot; Rec ${CAD(p.recommended_cad || p.ask_cad)}</div>`;
    }
    if (p.pricing_mode === "fixed_verified") {
      return `<div class="lc-comp-hint" style="color:var(--good)">Visually verified &middot; Fixed CAD</div>`;
    }
    if (!p.ns_comp_cad || p.ns_comp_cad <= 0) return "";
    const diffPct = Math.round(((p.ask_cad - p.ns_comp_cad) / p.ns_comp_cad) * 100);
    const delta = diffPct === 0 ? "" : ` <em class="${diffPct > 0 ? "up" : "dn"}">${diffPct > 0 ? "+" : ""}${diffPct}%</em>`;
    return `<div class="lc-comp-hint">NS comp ${CAD(p.ns_comp_cad)}${delta}</div>`;
  }

  function partThumbHTML(p) {
    const esc = ctx.esc;
    const photos = sanitizePartPhotos(p.part_photos);
    if (photos.length) {
      return `<div class="lc-wh-thumb"><img loading="lazy" src="${esc(photos[0].url)}" alt="">${photos.length > 0 ? `<span class="lc-wh-phcnt">${photos.length}</span>` : ""}</div>`;
    }
    const car = findCar(p.car_id);
    const h = car && ctx?.hero ? ctx.hero(car) : null;
    const src = h && ctx?.img ? ctx.img(h, "thumb") : "";
    if (src) {
      return `<div class="lc-wh-thumb"><img loading="lazy" src="${esc(src)}" alt=""></div>`;
    }
    return `<div class="lc-wh-thumb lc-wh-noph" aria-hidden="true">&#128295;</div>`;
  }

  function partBadgesHTML(p) {
    const esc = ctx.esc;
    const days = daysInStock(p);
    const showAge = p.part_status === "in_stock" || p.part_status === "listed";
    const vMode = p.pricing_mode === "fixed_verified"
      ? `<span class="lc-wh-badge" style="background:var(--good-bg);color:var(--good);font-weight:600">Verified &middot; ${esc(p.verified_status || "Likely good")}</span>`
      : p.pricing_mode === "range_recommended"
        ? `<span class="lc-wh-badge" style="background:var(--warn-bg);color:var(--warn);font-weight:600">${esc(p.verified_status || "Untested")} &middot; Range</span>`
        : "";
    return `<div class="lc-wh-badges">
      ${vMode}
      <span class="lc-wh-badge mono">${p.oem_part_number ? esc(p.oem_part_number) : "No OEM #"}</span>
      <span class="lc-wh-badge">${esc(p.condition_grade)}</span>
      ${showAge ? `<span class="lc-age-chip${days >= 30 ? " stale" : ""}">${days}d${days >= 30 ? " &middot; Stale" : ""}</span>` : ""}
    </div>`;
  }

  function readOnlyStatusChannelsHTML(p) {
    const esc = ctx.esc;
    const active = Array.isArray(p.listed_channels) ? p.listed_channels : [];
    const key = `${esc(p.car_id)}::${esc(p.part_key)}`;
    const statusPill = `<span class="lc-pst-pill pst-${esc(p.part_status)}">${esc(partStatusLabel(p.part_status))}</span>`;
    if (p.part_status === "sold" && active.length) {
      return `${statusPill}<div class="lc-takedown"><span>Take down ads: <b>${esc(active.join(", "))}</b></span><button type="button" class="lc-td-btn" data-lcclrads="${key}">Ads Taken Down &#10003;</button></div>`;
    }
    if (active.length) {
      return `${statusPill}<div class="lc-ch-badges">${active.map(ch => `<span class="lc-ch-tag">${esc(ch)}</span>`).join("")}</div>`;
    }
    return statusPill;
  }

  function renderPartActionCell(p, opts = {}) {
    const esc = ctx.esc;
    const key = `${esc(p.car_id)}::${esc(p.part_key)}`;
    if (p.part_status === "sold") {
      return `<div class="lc-actrow">
        <button type="button" class="lc-invbtn" data-lcreceipt="${key}" title="Print Invoice / Receipt">Receipt &#128424;</button>
        <button type="button" class="lc-refbtn" data-lcrefund="${key}">Refund</button>
      </div>`;
    }
    if (p.part_status === "scrapped") {
      return `<div class="lc-actrow">
        <button type="button" class="ib" style="height:30px;font-size:12px;padding:0 10px" data-lcedit="${key}">Edit</button>
      </div>`;
    }
    if (p.part_status === "on_car" && opts.isWarehouse) {
      return `<div class="lc-actrow">
        <button type="button" class="ib" style="height:30px;font-size:12px;padding:0 10px" data-lcedit="${key}">Edit</button>
        <button type="button" class="lc-copybtn" data-lccopyad="${key}" title="Copy ready-to-paste FB Marketplace / Kijiji listing ad">Copy Ad</button>
        <button type="button" class="ib pri" style="height:30px;font-size:12px;padding:0 10px" data-lcteardown="${esc(p.car_id)}">Dismantle Car</button>
      </div>`;
    }
    return `<div class="lc-actrow">
      <button type="button" class="ib" style="height:30px;font-size:12px;padding:0 10px" data-lcedit="${key}">Edit</button>
      <button type="button" class="lc-copybtn" data-lccopyad="${key}" title="Copy ready-to-paste FB Marketplace / Kijiji listing ad">Copy Ad</button>
      <button type="button" class="ib pri" style="height:30px;font-size:12px;padding:0 10px" data-lcsell="${key}">Log Sale</button>
    </div>`;
  }

  function isGonePart(p) {
    if (!p) return true;
    const vs = String(p.verified_status || "").trim().toLowerCase();
    if (vs === "gone") return true;
    if (p.pricing_mode === "gone_zero") return true;
    return false;
  }

  function isSellableCatalogPart(p) {
    if (!p) return false;
    const st = normalizePartStatus(p.part_status);
    if (st !== "in_stock" && st !== "listed" && st !== "on_car") return false;
    if (isGonePart(p)) return false;
    const carStage = getStage(p.car_id);
    if (carStage === "crushed" || carStage === "closed_sold") return false;
    return true;
  }

  function tokenizeQuery(rawQuery) {
    return String(rawQuery || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  }

  function partSearchHaystack(p, carById) {
    const car = carById ? carById.get(p.car_id) : findCar(p.car_id);
    const raw = [
      p.sku,
      p.car_id,
      p.carLabel,
      p.part_name,
      p.part_key,
      p.category,
      p.oem_part_number,
      p.condition_grade,
      p.verified_status,
      ...(Array.isArray(p.fits_models) ? p.fits_models : []),
      ...(Array.isArray(p.listed_channels) ? p.listed_channels : []),
      car?.decoded?.trim,
      car?.vin?.v,
      car?.spec?.engine_code,
      car?.colour,
    ].filter(Boolean).join(" ").toLowerCase();
    const extras = [];
    if (raw.includes("headlamp")) extras.push("headlight");
    else if (raw.includes("headlight")) extras.push("headlamp");
    if (raw.includes("tail lamp") || raw.includes("taillamp")) extras.push("taillight");
    else if (raw.includes("taillight")) extras.push("tail lamp taillamp");
    if (raw.includes("decklid") || raw.includes("liftgate") || raw.includes("tailgate")) extras.push("trunk hatch");
    if (raw.includes("rims") || raw.includes("wheels")) extras.push("wheel rim alloy");
    if (/\becm\b|\becu\b/.test(raw)) extras.push("computer ecm ecu");
    if (raw.includes("catalytic")) extras.push("cat converter");
    return extras.length ? `${raw} ${extras.join(" ")}` : raw;
  }

  // ---- Unified "Buyer Call" Instant Global Search ----
  function renderBuyerDrop(rawQuery) {
    const drop = document.getElementById("lcBuyerDrop");
    if (!drop) return;
    const esc = ctx.esc;
    const q = String(rawQuery || "").trim();
    if (q.length < 2) {
      drop.hidden = true;
      drop.innerHTML = "";
      return;
    }
    const tokens = tokenizeQuery(q);
    if (!tokens.length) {
      drop.hidden = true;
      drop.innerHTML = "";
      return;
    }

    const carsList = ctx?.getCars() || [];
    const carById = new Map(carsList.map(c => [c.id, c]));
    const ownedCarIds = new Set(ownedCars().map(c => c.id));
    const partsAll = allParts();

    const stockAll = [];
    const catalogAll = [];
    let allCarsMatchCount = 0;

    const ownedCount = ownedCarIds.size;
    for (const p of partsAll) {
      const st = normalizePartStatus(p.part_status);
      const carStage = getStage(p.car_id);
      const carRetired = carStage === "crushed" || carStage === "closed_sold";
      const isStock = (st === "in_stock" || st === "listed") && !carRetired;
      const isCatalogAvail = ownedCarIds.has(p.car_id) && st === "on_car" && !isGonePart(p) && !carRetired;
      const isAllCars = isSellableCatalogPart(p);
      if (!isStock && !isCatalogAvail && !isAllCars) continue;
      const hay = partSearchHaystack(p, carById);
      if (!tokens.every(t => hay.includes(t))) continue;
      if (isAllCars) allCarsMatchCount++;
      if (isStock) stockAll.push(p);
      else if (isCatalogAvail) catalogAll.push(p);
    }

    // Section 1: IN STOCK NOW (Parts Warehouse) — top 10 matches
    stockAll.sort((a, b) => (b.ask_cad - a.ask_cad) || a.sku.localeCompare(b.sku));
    const stockHits = stockAll.slice(0, 10);

    // Section 2: AVAILABLE ON IN-SHEET CARS (Audited Catalog) — top 12 matches
    catalogAll.sort((a, b) =>
      (Number(b.ask_cad || b.recommended_cad || 0) - Number(a.ask_cad || a.recommended_cad || 0)) ||
      a.car_id.localeCompare(b.car_id, undefined, { numeric: true }) ||
      a.part_name.localeCompare(b.part_name)
    );
    const catalogHits = catalogAll.slice(0, 12);

    const stockSec = stockHits.length ? `
      <div class="lc-bd-sec">
        <div class="lc-bd-hdr">IN STOCK NOW (Parts Warehouse) <em>${stockAll.length}</em></div>
        ${stockHits.map(p => {
          const key = `${esc(p.car_id)}::${esc(p.part_key)}`;
          const days = daysInStock(p);
          return `<div class="lc-bd-item" data-bdstockrow="${key}">
            ${partThumbHTML(p)}
            <div class="lc-bd-info">
              <div class="lc-bd-top"><b>${esc(p.part_name)}</b><span class="lc-bd-price">${CAD(p.ask_cad)}</span></div>
              <div class="lc-bd-meta">
                <span class="mono">${esc(p.sku)}</span>
                <span>${esc(p.car_id)} &middot; ${esc(p.carLabel)}</span>
                ${p.oem_part_number ? `<span class="mono">${esc(p.oem_part_number)}</span>` : ""}
                <span>${esc(p.condition_grade)}</span>
                <span class="lc-age-chip${days >= 30 ? " stale" : ""}">${days}d${days >= 30 ? " &middot; Stale" : ""}</span>
              </div>
            </div>
            <div class="lc-bd-acts">
              <button type="button" class="lc-copybtn" data-bdcopy="${key}">Copy Ad</button>
              <button type="button" class="ib" style="height:28px;font-size:11.5px;padding:0 9px" data-bdedit="${key}">Edit</button>
            </div>
          </div>`;
        }).join("")}
      </div>` : "";

    const catalogSec = catalogHits.length ? `
      <div class="lc-bd-sec">
        <div class="lc-bd-hdr">AVAILABLE ON IN-SHEET CARS (${ownedCount} Audited) <em>${catalogAll.length}</em></div>
        ${catalogHits.map(p => {
          const estCad = Number(p.ask_cad || p.recommended_cad || 0);
          const priceTag = estCad > 0
            ? `<span class="lc-bd-price est">Est. ${CAD(estCad)}</span>`
            : (p.low_cad != null && p.high_cad != null ? `<span class="lc-bd-price est">${CAD(p.low_cad)}&ndash;${CAD(p.high_cad)}</span>` : "");
          const verBadge = p.pricing_mode === "fixed_verified"
            ? `<span class="lc-wh-badge" style="background:var(--good-bg);color:var(--good);font-weight:650">${esc(p.verified_status || "Likely good")}</span>`
            : (p.pricing_mode === "range_recommended" || p.verified_status)
              ? `<span class="lc-wh-badge" style="background:var(--warn-bg);color:var(--warn);font-weight:650">${esc(p.verified_status || "Untested")}</span>`
              : "";
          const stInfo = getStageInfo(p.car_id);
          return `<div class="lc-bd-item" data-bdcarrow="${esc(p.car_id)}">
            ${partThumbHTML(p)}
            <div class="lc-bd-info">
              <div class="lc-bd-top"><b>${esc(p.part_name)}</b>${priceTag}</div>
              <div class="lc-bd-meta">
                <span><b>${esc(p.car_id)}</b> &middot; ${esc(p.carLabel)}</span>
                ${verBadge}
                <span class="lc-wh-badge">${esc(p.condition_grade)}</span>
                ${p.oem_part_number ? `<span class="lc-wh-badge mono">${esc(p.oem_part_number)}</span>` : ""}
                <span class="lc-sbadge st-${esc(stInfo.id)}">${esc(stInfo.short)}</span>
              </div>
            </div>
            <div class="lc-bd-acts">
              <button type="button" class="ib" style="height:28px;font-size:11.5px;padding:0 9px" data-bdcar="${esc(p.car_id)}">Open Car</button>
              <button type="button" class="ib pri" style="height:28px;font-size:11.5px;padding:0 9px" data-bdtd="${esc(p.car_id)}">Dismantle &amp; Stock</button>
            </div>
          </div>`;
        }).join("")}
      </div>` : "";

    const viewAllFooter = allCarsMatchCount > 0 ? `
      <div style="padding:6px 4px 2px;border-top:1px solid var(--line);margin-top:4px">
        <button type="button" class="ib pri" data-bdviewall="1" style="width:100%;height:34px;font-size:12.5px;justify-content:center">View all ${allCarsMatchCount} matching part${allCarsMatchCount === 1 ? "" : "s"} across In-Sheet cars &rarr;</button>
      </div>` : "";

    drop.innerHTML = (stockSec || catalogSec)
      ? `${stockSec}${catalogSec}${viewAllFooter}`
      : `<div class="lc-bd-empty">No stocked parts or catalog parts across In-Sheet cars match &ldquo;${esc(q)}&rdquo;.</div>`;
    drop.hidden = false;

    const findStock = key => {
      const idx = key.indexOf("::");
      if (idx < 0) return null;
      const cid = key.slice(0, idx), pk = key.slice(idx + 2);
      return stockHits.find(x => x.car_id === cid && x.part_key === pk) || null;
    };

    const onBuyerPartDone = () => {
      renderNav();
      if (workspace === "vehicles") ctx?.render?.();
    };

    const viewAllBtn = drop.querySelector("[data-bdviewall]");
    if (viewAllBtn) viewAllBtn.onclick = e => {
      e.stopPropagation();
      drop.hidden = true;
      partFilter = "all_cars";
      whCatFilter = "all";
      whCarFilter = "all";
      lcSearch = q;
      setWorkspace("warehouse", { resetSearch: false });
    };

    drop.querySelectorAll("[data-bdstockrow]").forEach(row => row.onclick = e => {
      if (e.target.closest("button, a")) return;
      const p = findStock(row.dataset.bdstockrow);
      drop.hidden = true;
      if (p) openPartEditDrawer(p, onBuyerPartDone);
    });
    drop.querySelectorAll("[data-bdcarrow]").forEach(row => row.onclick = e => {
      if (e.target.closest("button, a")) return;
      drop.hidden = true;
      const car = findCar(row.dataset.bdcarrow);
      if (car) ctx?.openCarTab?.(car, "Summary");
    });
    drop.querySelectorAll("[data-bdcopy]").forEach(b => b.onclick = e => {
      e.stopPropagation();
      const p = findStock(b.dataset.bdcopy);
      drop.hidden = true;
      if (p) copyPartAd(p);
    });
    drop.querySelectorAll("[data-bdedit]").forEach(b => b.onclick = e => {
      e.stopPropagation();
      const p = findStock(b.dataset.bdedit);
      drop.hidden = true;
      if (p) openPartEditDrawer(p, onBuyerPartDone);
    });
    drop.querySelectorAll("[data-bdcar]").forEach(b => b.onclick = e => {
      e.stopPropagation();
      drop.hidden = true;
      openCarLifecycle(b.dataset.bdcar);
    });
    drop.querySelectorAll("[data-bdtd]").forEach(b => b.onclick = e => {
      e.stopPropagation();
      drop.hidden = true;
      const car = findCar(b.dataset.bdtd);
      if (car) openWholeCarTeardown(car);
    });
  }

  function renderStageBar() {
    const on = Boolean(ctx?.isEditor()) && ready && workspace === "vehicles";
    let bar = document.getElementById("lcStageBar");
    if (!on) {
      if (bar) bar.hidden = true;
      return;
    }
    const owned = ownedCars();
    const counts = Object.fromEntries(STAGES.map(s => [s.id, 0]));
    for (const c of owned) {
      const stId = getStage(c.id);
      if (counts[stId] != null) counts[stId]++;
    }
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "lcStageBar";
      bar.className = "wrap lc-stagebar";
      const gridEl = document.getElementById("grid");
      if (gridEl) gridEl.insertAdjacentElement("beforebegin", bar);
      else document.querySelector(".bar")?.insertAdjacentElement("afterend", bar);
    }
    bar.hidden = false;
    bar.innerHTML = `
      <div class="lc-flowbar" aria-label="Vehicle lifecycle workflow">
        <span class="lc-flowstep"><em>1</em> In Yard</span>
        <span class="lc-flowarrow" aria-hidden="true">&rarr;</span>
        <span class="lc-flowbranch">Dismantle &rarr; <b>Parts Stocked</b> &middot; Flip &rarr; <b>MVI / Listed Whole</b> &middot; Scrap &rarr; <b>Crush</b></span>
        <span class="lc-flowarrow" aria-hidden="true">&rarr;</span>
        <span class="lc-flowstep"><em>3</em> Sold / Crushed</span>
      </div>
      <div class="lc-pills" role="group" aria-label="Filter vehicles by lifecycle stage">
        <button type="button" class="val-tpill" data-lcsf="all" aria-pressed="${stageFilter === "all"}">All (${owned.length})</button>
        ${STAGES.map(s => `<button type="button" class="val-tpill" data-lcsf="${s.id}" aria-pressed="${stageFilter === s.id}">${s.short} (${counts[s.id]})</button>`).join("")}
      </div>`;
    bar.querySelectorAll("[data-lcsf]").forEach(b => b.onclick = () => {
      stageFilter = b.dataset.lcsf;
      if (typeof ctx?.render === "function") ctx.render();
      else {
        renderStageBar();
        renderWorkspace();
      }
    });
  }

  function renderNav() {
    const on = Boolean(ctx?.isEditor());
    document.body.classList.toggle("has-lc", on);
    if (!on) {
      document.getElementById("lcNavBar")?.remove();
      document.getElementById("lcStageBar")?.remove();
      document.getElementById("lcHost")?.remove();
      document.body.classList.remove("lc-mode", "lc-kanban-mode");
      return;
    }

    // Auto-resolve initial workspace on first ready render if applyHash hasn't been called explicitly
    if (ready && !hashInitialized) {
      hashInitialized = true;
      const raw = typeof location !== "undefined" ? String(location.hash || "").replace(/^#/, "") : "";
      const qIdx = raw.indexOf("?");
      const pathPart = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
      const lower = pathPart.toLowerCase();
      const queryPart = qIdx >= 0 ? raw.slice(qIdx + 1) : "";
      if (lower === "warehouse") {
        const carParam = new URLSearchParams(queryPart).get("car");
        if (carParam) { whCarFilter = carParam; whCatFilter = "all"; partFilter = "active"; }
        workspace = "warehouse";
      } else if (lower === "pnl") {
        workspace = "pnl";
      } else if (lower === "vehicles" || lower === "catalog" || lower === "pipeline") {
        workspace = "vehicles";
      } else if (isCarHash(pathPart)) {
        restoreSavedOrCurrentWorkspace();
      } else {
        let savedTab = null;
        try { savedTab = localStorage.getItem("excel_v1_tab"); } catch {}
        if (["vehicles", "warehouse", "pnl"].includes(savedTab)) {
          workspace = savedTab;
        } else if (savedTab === "catalog" || savedTab === "pipeline") {
          workspace = "vehicles";
        } else {
          const hasActiveParts = allParts().some(p => ["in_stock", "listed"].includes(p.part_status));
          workspace = hasActiveParts ? "warehouse" : "vehicles";
        }
        if (!raw) syncWorkspaceHash(workspace);
      }
    }

    workspace = normalizeWorkspace(workspace);
    const owned = ownedCars();
    const cars = trackedCars();
    const parts = allParts();
    const activeWh = parts.filter(p => ["in_stock", "listed"].includes(p.part_status)).length;
    const salesCnt = parts.filter(p => p.part_status === "sold").length + cars.filter(c => getState(c).sold_whole_cad > 0).length;

    let bar = document.getElementById("lcNavBar");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "lcNavBar";
      bar.className = "lc-navwrap";
      document.querySelector("header")?.insertAdjacentElement("afterend", bar);
      bar.innerHTML = `<div class="wrap"><div class="lc-nav-inner">
        <div class="lc-nav" role="tablist">
          <button type="button" role="tab" data-lcnav="vehicles" aria-selected="${workspace === "vehicles"}">Vehicles <em>${owned.length}</em></button>
          <button type="button" role="tab" data-lcnav="warehouse" aria-selected="${workspace === "warehouse"}">Parts Warehouse <em>${activeWh}</em></button>
          <button type="button" role="tab" data-lcnav="pnl" aria-selected="${workspace === "pnl"}">P&amp;L &amp; Sales <em>${salesCnt}</em></button>
        </div>
        <div class="lc-buyer-wrap">
          <input id="lcBuyerSearch" type="search" autocomplete="off" placeholder="Buyer call lookup: 2019 Elantra headlight, Kona, OEM #..." aria-label="Buyer call instant search">
          <div id="lcBuyerDrop" hidden></div>
        </div>
      </div></div>`;
      bar.querySelectorAll("[data-lcnav]").forEach(b => b.onclick = () => {
        setWorkspace(b.dataset.lcnav);
      });
      const buyerIn = bar.querySelector("#lcBuyerSearch");
      if (buyerIn) {
        buyerIn.oninput = () => {
          clearTimeout(buyerDebounce);
          buyerDebounce = setTimeout(() => renderBuyerDrop(buyerIn.value), 80);
        };
        buyerIn.onfocus = () => {
          if (buyerIn.value.trim().length >= 2) renderBuyerDrop(buyerIn.value);
        };
        buyerIn.onkeydown = e => {
          if (e.key === "Escape") {
            const drop = document.getElementById("lcBuyerDrop");
            if (drop) drop.hidden = true;
            buyerIn.blur();
          }
        };
      }
    } else {
      // Update tab selection & counts in place without disrupting #lcBuyerSearch focus!
      const counts = { vehicles: owned.length, warehouse: activeWh, pnl: salesCnt };
      bar.querySelectorAll("[data-lcnav]").forEach(b => {
        const id = b.dataset.lcnav;
        b.setAttribute("aria-selected", String(id === workspace));
        const em = b.querySelector("em");
        if (em && counts[id] != null) em.textContent = String(counts[id]);
      });
    }

    renderStageBar();
    renderWorkspace();
  }

  function renderVehiclesKanban(host) {
    const esc = ctx.esc;
    const cars = typeof ctx?.getFilteredCars === "function"
      ? ctx.getFilteredCars().filter(c => c.sheet_match?.yard_id)
      : ownedCars().filter(c => matchStage(c));
    const hasClosed = cars.some(c => getStage(c.id) === "closed_sold");
    const hasCrushed = cars.some(c => getStage(c.id) === "crushed");
    const cols = ["in_yard", "stripped_stocked", "recon_repair", "ready_for_sale", "crush_queued"];
    if (stageFilter === "closed_sold" || (stageFilter === "all" && hasClosed)) cols.push("closed_sold");
    if (stageFilter === "crushed" || (stageFilter === "all" && hasCrushed)) cols.push("crushed");
    host.innerHTML = `<div class="lc-kanban">${cols.map(sid => {
      const items = cars
        .filter(c => getStage(c.id) === sid)
        .sort((a, b) => metrics(b).estBest - metrics(a).estBest);
      const fillCls = sid === "recon_repair" || sid === "ready_for_sale"
        ? "recon"
        : sid === "crush_queued" || sid === "crushed"
          ? "crush"
          : sid === "stripped_stocked"
            ? "stock"
            : sid === "closed_sold"
              ? "sold"
              : "work";
      return `<div class="lc-kcol"><div class="lc-khead"><span class="lc-sbadge st-${esc(sid)}">${(STAGE_MAP[sid] || STAGE_MAP.in_yard).short}</span><em>${items.length}</em></div>
        ${items.slice(0, sid === "in_yard" ? 16 : 50).map(c => {
          const m = metrics(c);
          const quickBtn = sid === "in_yard"
            ? `<button type="button" class="ib pri" style="height:28px;font-size:11.5px;padding:0 9px;width:100%" data-lcteardown="${esc(c.id)}">Dismantle &amp; Stock</button>`
            : sid === "stripped_stocked"
              ? `<button type="button" class="ib" style="height:28px;font-size:11.5px;padding:0 9px;width:100%" data-lcwhcar="${esc(c.id)}">View Parts (${m.stocked.length}) &rarr;</button>`
              : "";
          return `<div class="lc-kcard" tabindex="0" role="button" data-lcopen="${esc(c.id)}"><b>${esc(c.id)} &middot; ${esc(ymmSafe(c))}</b><small>${esc(m.progLabel)}${m.st.assigned_to && m.st.assigned_to !== "Unassigned" ? " · " + esc(m.st.assigned_to) : ""}</small>
            <div class="lc-ptrack"><div class="lc-pfill ${fillCls}" style="width:${sid === "stripped_stocked" ? Math.max(15, m.progPct) : m.progPct}%"></div></div>
            <div style="display:flex;justify-content:space-between;font-size:11.5px;font-weight:700"><span style="color:${m.realizedCash < 0 ? "var(--bad)" : "var(--good)"}">Net ${CAD(m.realizedCash)}</span><span style="color:var(--info)">Est ${CAD(m.estBest)}</span></div>
            ${quickBtn ? `<div style="margin-top:2px">${quickBtn}</div>` : ""}
          </div>`;
        }).join("")}
        ${sid === "in_yard" && items.length > 16 ? `<small style="text-align:center;color:var(--mute)">+${items.length - 16} more (use Cards/Table)</small>` : ""}</div>`;
    }).join("")}</div>`;

    host.querySelectorAll("[data-lcopen]").forEach(el => {
      el.onclick = e => {
        if (e.target.closest("button,select,input,a")) return;
        openCarLifecycle(el.dataset.lcopen);
      };
      el.onkeydown = e => {
        if ((e.key === "Enter" || e.key === " ") && !e.target.closest("select,input,button")) {
          e.preventDefault();
          openCarLifecycle(el.dataset.lcopen);
        }
      };
    });
  }

  function renderWarehouseResults(host, parts) {
    const esc = ctx.esc;
    const q = lcSearch.trim().toLowerCase();
    const tokens = tokenizeQuery(q);
    const carById = new Map((ctx?.getCars() || []).map(c => [c.id, c]));
    const whPool = parts.filter(p => p.part_status !== "on_car");
    const activeTotal = whPool.filter(p => ["in_stock", "listed"].includes(p.part_status)).length;
    const sourcePool = partFilter === "all_cars" ? parts.filter(p => isSellableCatalogPart(p)) : whPool;

    const rows = sourcePool.filter(p => {
      if (partFilter === "active" && !["in_stock", "listed"].includes(p.part_status)) return false;
      else if (partFilter === "unlisted" && p.part_status !== "in_stock") return false;
      else if (partFilter === "listed" && p.part_status !== "listed") return false;
      else if (partFilter === "stale" && !(["in_stock", "listed"].includes(p.part_status) && daysInStock(p) >= 30)) return false;
      else if (partFilter === "sold" && p.part_status !== "sold") return false;
      else if (partFilter === "scrapped" && p.part_status !== "scrapped") return false;
      if (whCatFilter !== "all" && p.category !== whCatFilter) return false;
      if (whCarFilter !== "all" && p.car_id !== whCarFilter) return false;
      if (tokens.length) {
        const hay = partSearchHaystack(p, carById);
        if (!tokens.every(t => hay.includes(t))) return false;
      }
      return true;
    }).sort((a, b) => (b.ask_cad - a.ask_cad) || a.sku.localeCompare(b.sku));

    const bodyEl = host.querySelector("#lcBody");
    if (!bodyEl) return;

    if (!rows.length) {
      if (partFilter === "active" && activeTotal === 0 && whCatFilter === "all" && whCarFilter === "all" && !q) {
        bodyEl.innerHTML = `<div class="box" style="text-align:center;padding:34px 20px">
          <h3 style="margin:0 0 6px;font-size:16px">Your Parts Warehouse Is Empty</h3>
          <p class="hint" style="margin:0 auto 14px;max-width:480px">Strip a car in one shot to stock every good part into your unified Parts Warehouse, or browse all audited parts across In-Sheet cars.</p>
          <div class="row" style="justify-content:center;gap:8px">
            <button type="button" class="ib pri" id="lcEmptyAllCars">Browse All In-Sheet Cars Catalog</button>
            <button type="button" class="ib" id="lcEmptyGoVeh">Go to Vehicles &rarr; Dismantle</button>
            <button type="button" class="ib" id="lcEmptyAddPart">+ Add Part</button>
          </div>
        </div>`;
        bodyEl.querySelector("#lcEmptyAllCars").onclick = () => {
          partFilter = "all_cars";
          renderWorkspace();
        };
        bodyEl.querySelector("#lcEmptyGoVeh").onclick = () => {
          stageFilter = "in_yard";
          setWorkspace("vehicles");
        };
        bodyEl.querySelector("#lcEmptyAddPart").onclick = () => openAddPartModal(null);
      } else {
        const hasFilters = whCatFilter !== "all" || whCarFilter !== "all" || Boolean(q);
        bodyEl.innerHTML = `<div class="box" style="text-align:center;color:var(--mute);padding:32px">
          <div>No parts in this view right now.</div>
          ${hasFilters ? `<button type="button" class="ib" id="lcEmptyClear" style="margin-top:10px">&times; Clear Filters</button>` : ""}
        </div>`;
        const clr = bodyEl.querySelector("#lcEmptyClear");
        if (clr) clr.onclick = () => {
          whCatFilter = "all";
          whCarFilter = "all";
          lcSearch = "";
          syncWorkspaceHash("warehouse");
          renderWorkspace();
        };
      }
      return;
    }

    const overNote = rows.length > 150
      ? `<p class="hint" style="margin:8px 2px 0;text-align:center">Showing 150 of ${rows.length} matching parts — type in search or pick a Category / Car to narrow results</p>`
      : "";

    // STRICTLY READ-ONLY ROWS (ZERO live <input> or <select> controls — tap Edit for Drawer!)
    bodyEl.innerHTML = `<div class="twrap lc-ptwrap"><table class="inv val-tbl lc-ptbl lc-ro-tbl"><thead><tr><th>SKU &amp; Part</th><th>Donor &amp; Fits</th><th>OEM # &middot; Grade &middot; Age</th><th>Status &amp; Ads</th><th class="num">Ask / Sold</th><th>Actions</th></tr></thead>
      <tbody>${rows.slice(0, 150).map(p => {
        const key = `${esc(p.car_id)}::${esc(p.part_key)}`;
        return `<tr class="lc-part-row" data-lcrow="${key}">
          <td class="lc-pt-head">
            <div class="lc-pt-thumbrow">
              ${partThumbHTML(p)}
              <div class="lc-pt-title">
                <div class="lc-pt-subrow"><span class="mono" style="font-size:11px;color:var(--mute)">${esc(p.sku)}</span><span class="chip" style="font-size:10.5px;padding:1px 6px">${esc(p.category)}</span></div>
                <div style="font-weight:700">${esc(p.part_name)}</div>
              </div>
            </div>
            <div class="lc-pt-mprice">${p.part_status === "sold" ? `<b style="color:var(--good)">${CAD(p.sold_cad)}</b>` : `<b>${CAD(p.ask_cad)}</b>`}</div>
          </td>
          <td class="lc-pt-donor">
            <button type="button" class="ib" style="height:28px;font-size:11.5px;padding:0 8px;margin-bottom:4px" data-lcopen="${esc(p.car_id)}">${esc(p.car_id)} &middot; ${esc(p.carLabel)}</button>
            <div class="val-icm">${p.fits_models.slice(0, 3).map(f => `<span class="cross" style="font-size:10.5px">${esc(f)}</span>`).join("")}</div>
          </td>
          <td class="lc-pt-meta" data-lbl="Details">${partBadgesHTML(p)}</td>
          <td class="lc-pt-st" data-lbl="Status &amp; Ads">${readOnlyStatusChannelsHTML(p)}</td>
          <td class="num lc-pt-ask${p.part_status === "sold" ? " is-sold" : ""}" data-lbl="${p.part_status === "sold" ? "Sold" : "Ask ($)"}">${p.part_status === "sold"
            ? `<b style="color:var(--good)">${CAD(p.sold_cad)}</b>${p.hst_cad > 0 ? `<small>+${CAD2(p.hst_cad)} HST</small>` : ""}<small>${esc(p.sold_channel)}</small>`
            : `<b>${CAD(p.ask_cad)}</b>${compDeltaHTML(p)}`}</td>
          <td class="lc-pt-act">${renderPartActionCell(p, { isWarehouse: true })}</td>
        </tr>`;
      }).join("")}</tbody></table></div>${overNote}`;
    bindPartControls(bodyEl, sourcePool);
  }

  function buildSalesLedger(cars, parts) {
    const entries = [];
    for (const p of parts) {
      if (p.part_status !== "sold") continue;
      const car = findCar(p.car_id);
      const sub = round2(p.sold_cad);
      const hst = round2(p.hst_cad);
      entries.push({
        id: `${p.car_id}::${p.part_key}`,
        kind: "part",
        part: p,
        invoice_no: p.invoice_no || "—",
        date: p.sold_at || "",
        sku: p.sku,
        item: p.part_name,
        car_id: p.car_id,
        carLabel: p.carLabel,
        vin: car?.vin?.v || "—",
        odometer_km: p.donor_odometer_km || car?.odometer_km || null,
        oem_part_number: p.oem_part_number || "—",
        condition_grade: p.condition_grade || "A · Clean (0-1u)",
        buyer: p.sold_buyer || "Halifax Walk-In Buyer",
        channel: p.sold_channel || "Halifax Walk-In / Shop",
        payment_method: p.payment_method || "—",
        warranty_terms: p.warranty_terms || "30-Day Standard Replacement",
        subtotal: sub,
        hst,
        total: round2(sub + hst),
        activeAds: Array.isArray(p.listed_channels) ? p.listed_channels : [],
      });
    }
    for (const c of cars) {
      const st = getState(c);
      if (st.sold_whole_cad <= 0) continue;
      const sub = round2(st.sold_whole_cad);
      const hst = round2(st.sold_whole_hst_cad);
      entries.push({
        id: c.id,
        kind: "whole",
        car: c,
        st,
        invoice_no: st.sold_whole_invoice || "—",
        date: st.sold_whole_at || "",
        sku: c.id,
        item: `Whole Vehicle — ${ymmSafe(c)}`,
        car_id: c.id,
        carLabel: ymmSafe(c),
        vin: c.vin?.v || "—",
        odometer_km: c.odometer_km || null,
        oem_part_number: "Whole Unit",
        condition_grade: "Whole Vehicle",
        buyer: st.sold_whole_buyer || "Halifax Local Buyer",
        channel: st.sold_whole_channel || "Halifax Walk-In / Shop",
        payment_method: st.sold_whole_payment || "—",
        warranty_terms: "As-Is / Core / Final Sale",
        subtotal: sub,
        hst,
        total: round2(sub + hst),
        activeAds: [],
      });
    }
    return entries.sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.invoice_no || "").localeCompare(a.invoice_no || ""));
  }

  function inDateRange(dateStr, range) {
    if (range === "all") return true;
    if (!dateStr) return false;
    const today = todayISO();
    if (range === "today") return dateStr === today;
    if (range === "month") return dateStr.slice(0, 7) === today.slice(0, 7);
    if (range === "week") {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      start.setDate(start.getDate() - 6);
      const startISO = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")}-${String(start.getDate()).padStart(2, "0")}`;
      return dateStr >= startISO && dateStr <= today;
    }
    return true;
  }

  function exportSalesCsv(entries) {
    const cell = v => {
      let s = String(v ?? "");
      if (/^[\s\t\r\n]*[=+\-@]|^[\t\r]/.test(s)) s = "'" + s;
      return `"${s.replace(/"/g, '""')}"`;
    };
    const headers = ["Invoice #", "Date", "Type", "SKU", "Item", "Donor Unit", "Donor Vehicle", "VIN", "Buyer", "Channel", "Payment", "Warranty", "Subtotal CAD", "NS HST (14%) CAD", "Total CAD"];
    const lines = [headers.map(cell).join(",")];
    for (const e of entries) {
      lines.push([
        e.invoice_no, e.date, e.kind === "whole" ? "Whole Car" : "Part", e.sku, e.item, e.car_id, e.carLabel, e.vin,
        e.buyer, e.channel, e.payment_method, e.warranty_terms, e.subtotal.toFixed(2), e.hst.toFixed(2), e.total.toFixed(2),
      ].map(cell).join(","));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `excel-auto-sales-${todayISO()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    ctx.toast(`Exported ${entries.length} sale${entries.length === 1 ? "" : "s"} to CSV`);
  }

  function renderPnlResults(host, cars, allLedger) {
    const esc = ctx.esc;
    const q = lcSearch.trim().toLowerCase();
    const filtered = allLedger.filter(e => {
      if (!inDateRange(e.date, pnlRange)) return false;
      if (q) {
        const hay = [e.invoice_no, e.date, e.sku, e.item, e.car_id, e.carLabel, e.buyer, e.channel, e.payment_method, e.oem_part_number].join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const bodyEl = host.querySelector("#lcBody");
    if (!bodyEl) return;

    const filtSub = round2(filtered.reduce((s, e) => s + e.subtotal, 0));
    const filtHst = round2(filtered.reduce((s, e) => s + e.hst, 0));
    const filtTot = round2(filtered.reduce((s, e) => s + e.total, 0));

    const activeC = cars.filter(c => {
      const m = metrics(c);
      return m.st.lifecycle_stage !== "in_yard" || m.grossSales > 0 || m.totalDirectCosts > 0;
    });
    const pRev = allLedger.filter(e => e.kind === "part").reduce((s, e) => s + e.subtotal, 0);
    const fRev = allLedger.filter(e => e.kind === "whole").reduce((s, e) => s + e.subtotal, 0);
    const sRev = cars.reduce((s, c) => s + getState(c).hulk_scrap_cad, 0);
    const acqCost = cars.reduce((s, c) => s + getState(c).acquisition_cost_cad, 0);
    const rCost = cars.reduce((s, c) => s + getState(c).repair_spend_cad, 0);
    const labRate = getLaborRate();
    const lCost = round2(cars.reduce((s, c) => s + getState(c).actual_labor_hrs * labRate, 0));
    const maxR = Math.max(pRev, fRev, sRev, acqCost, rCost, lCost, 1000);

    bodyEl.innerHTML = `
      <div class="box">
        <div class="lc-hdrrow">
          <h3>Sales Ledger (${filtered.length} ${filtered.length === 1 ? "Sale" : "Sales"} &middot; Sub ${CAD2(filtSub)} &middot; HST ${CAD2(filtHst)} &middot; Total ${CAD2(filtTot)})</h3>
          <button type="button" class="ib" id="lcExpCsv" style="height:32px;font-size:12px" ${filtered.length ? "" : "disabled"}>Export Sales CSV</button>
        </div>
        ${filtered.length ? `<div class="twrap lc-ledger-wrap" style="border:0"><table class="inv val-tbl lc-ledger-tbl">
          <thead><tr><th>Invoice #</th><th>Date</th><th>Item / Donor Car</th><th>Buyer</th><th>Channel &amp; Pay</th><th class="num">Subtotal</th><th class="num">HST</th><th class="num">Total</th><th>Action</th></tr></thead>
          <tbody>${filtered.map(e => `<tr>
            <td class="lc-lg-inv"><span class="mono" style="font-weight:700;font-size:12px">${esc(e.invoice_no)}</span></td>
            <td class="lc-lg-date">${esc(e.date || "—")}</td>
            <td class="lc-lg-item">
              <div style="font-weight:700">${esc(e.item)}</div>
              <small><button type="button" class="tid" style="font-size:11.5px;padding:0;text-align:left" data-lcopen="${esc(e.car_id)}">${esc(e.car_id)} &middot; ${esc(e.carLabel)}</button></small>
              ${e.activeAds.length ? `<div class="lc-takedown" style="margin-top:4px"><span>Take down ads: <b>${esc(e.activeAds.join(", "))}</b></span><button type="button" class="lc-td-btn" data-lcclrads="${esc(e.id)}">Ads Taken Down &#10003;</button></div>` : ""}
            </td>
            <td class="lc-lg-buyer" data-lbl="Buyer">${esc(e.buyer)}</td>
            <td class="lc-lg-meta" data-lbl="Channel"><div>${esc(e.channel)}</div><small style="color:var(--mute)">${esc(e.payment_method)}</small></td>
            <td class="num lc-lg-money" data-lbl="Subtotal">${CAD2(e.subtotal)}</td>
            <td class="num lc-lg-money" data-lbl="HST">${CAD2(e.hst)}</td>
            <td class="num lc-lg-money" data-lbl="Total" style="color:var(--good)"><b>${CAD2(e.total)}</b></td>
            <td class="lc-lg-act"><div class="lc-actrow">
              <button type="button" class="lc-invbtn" data-lclgrec="${esc(e.id)}">Receipt &#128424;</button>
              <button type="button" class="lc-refbtn" data-lclgref="${esc(e.id)}">Refund</button>
            </div></td>
          </tr>`).join("")}</tbody>
        </table></div>` : `<p class="hint" style="margin:6px 0 0">No sales logged in this date range yet. Log any part sale or whole-car flip to populate invoices, HST &amp; CSV ledger.</p>`}
      </div>

      <div class="lc-bays">
        <div class="box"><h3>Active &amp; Closed Vehicles P&amp;L (${activeC.length})</h3>
          ${activeC.length ? `<div class="twrap lc-pnlwrap" style="border:0"><table class="inv val-tbl lc-pnltbl"><thead><tr><th>Vehicle</th><th>Stage</th><th class="num">Gross</th><th class="num">Costs</th><th class="num">Net Profit</th></tr></thead>
            <tbody>${activeC.map(c => {
              const m = metrics(c);
              return `<tr data-lcopen="${esc(c.id)}">
                <td class="lc-pnl-car"><b>${esc(c.id)} &middot; ${esc(ymmSafe(c))}</b><small>${m.st.actual_labor_hrs ? `${m.st.actual_labor_hrs}h labor · ` : ""}Stock ${CAD(m.stockedValue)}</small></td>
                <td class="lc-pnl-st"><span class="lc-sbadge st-${esc(m.st.lifecycle_stage)}">${(STAGE_MAP[m.st.lifecycle_stage] || STAGE_MAP.in_yard).short}</span></td>
                <td class="num lc-pnl-m" data-lbl="Gross">${CAD(m.grossSales)}</td>
                <td class="num lc-pnl-m" data-lbl="Costs" style="color:var(--bad)">${m.totalDirectCosts ? "-" + CAD(m.totalDirectCosts) : "—"}</td>
                <td class="num lc-pnl-m" data-lbl="Net Profit" style="color:${m.realizedCash < 0 ? "var(--bad)" : "var(--good)"}"><b>${CAD(m.realizedCash)}</b></td>
              </tr>`;
            }).join("")}</tbody></table></div>` : `<p class="hint">All cars are currently untouched <b>In Yard ($0)</b>. Dismantle a car to stock parts, log a flip, or record a sale to populate live P&amp;L.</p>`}</div>
        <div class="box"><h3>Revenue &amp; Direct Cost Breakdown (CAD)</h3>
          <div class="lc-chbar">
            <div><span>Parts Sold</span><div class="tr"><i style="width:${pRev / maxR * 100}%;background:var(--good)"></i></div><b>${CAD(pRev)}</b></div>
            <div><span>Whole Flips</span><div class="tr"><i style="width:${fRev / maxR * 100}%;background:var(--info)"></i></div><b>${CAD(fRev)}</b></div>
            <div><span>Scrap Tickets</span><div class="tr"><i style="width:${sRev / maxR * 100}%;background:#666"></i></div><b>${CAD(sRev)}</b></div>
            <div><span>Acquisition</span><div class="tr"><i style="width:${acqCost / maxR * 100}%;background:#b45309"></i></div><b style="color:var(--bad)">-${CAD(acqCost)}</b></div>
            <div><span>Repair Spend</span><div class="tr"><i style="width:${rCost / maxR * 100}%;background:var(--bad)"></i></div><b style="color:var(--bad)">-${CAD(rCost)}</b></div>
            <div><span>Labor (@$${labRate}/h)</span><div class="tr"><i style="width:${lCost / maxR * 100}%;background:#7c2d12"></i></div><b style="color:var(--bad)">-${CAD(lCost)}</b></div>
          </div></div>
      </div>`;

    const expBtn = bodyEl.querySelector("#lcExpCsv");
    if (expBtn) expBtn.onclick = () => exportSalesCsv(filtered);
    bodyEl.querySelectorAll("[data-lcopen]").forEach(el => el.onclick = () => openCarLifecycle(el.dataset.lcopen));
    bodyEl.querySelectorAll("[data-lcclrads]").forEach(b => b.onclick = () => {
      const ent = filtered.find(x => x.id === b.dataset.lcclrads);
      if (ent?.part) clearPartAds(ent.part);
    });
    bodyEl.querySelectorAll("[data-lclgrec]").forEach(b => b.onclick = () => {
      const ent = filtered.find(x => x.id === b.dataset.lclgrec);
      if (ent) printInvoice(ent);
    });
    bodyEl.querySelectorAll("[data-lclgref]").forEach(b => b.onclick = () => {
      const ent = filtered.find(x => x.id === b.dataset.lclgref);
      if (!ent) return;
      if (ent.kind === "whole") promptRefund({ _wholeCar: true, car_id: ent.car_id, carLabel: ent.carLabel, ...ent.st });
      else promptRefund(ent.part, "in_stock");
    });
  }

  function renderWorkspace() {
    const isEd = Boolean(ctx?.isEditor());
    const isLc = workspace !== "vehicles" && isEd;
    const isKanban = workspace === "vehicles" && isEd && ready && ctx?.getView?.() === "kanban";
    document.body.classList.toggle("lc-mode", isLc);
    document.body.classList.toggle("lc-kanban-mode", isKanban);
    document.querySelectorAll("#lcNavBar [data-lcnav]").forEach(b => b.setAttribute("aria-selected", String(b.dataset.lcnav === workspace)));

    let host = document.getElementById("lcHost");
    if (!isLc && !isKanban) {
      if (host) host.hidden = true;
      return;
    }
    if (!host) {
      host = document.createElement("div");
      host.id = "lcHost";
      host.className = "wrap lc-host";
      document.getElementById("grid")?.insertAdjacentElement("afterend", host);
    }
    host.hidden = false;
    const esc = ctx.esc;

    if (!ready) {
      host.innerHTML = `<div class="box" style="margin-top:16px"><h3>Parts-Shop Lifecycle &amp; Warehouse OS</h3>
        <p class="hint" style="margin:0">Lifecycle and Parts Warehouse tables are loading or unavailable.</p></div>`;
      return;
    }

    if (isKanban) {
      renderVehiclesKanban(host);
      return;
    }

    const cars = trackedCars();
    let netProfit = 0, grossSales = 0, totalHst = 0, directCosts = 0, stockVal = 0, stockCnt = 0, unlistedCnt = 0;
    let dismantledCnt = 0, inYardCnt = 0, yardBase = 0, mviCnt = 0, listedWholeCnt = 0, crushCnt = 0;

    for (const c of cars) {
      const m = metrics(c);
      netProfit += m.realizedCash;
      grossSales += m.grossSales;
      totalHst += m.totalHst;
      directCosts += m.totalDirectCosts;
      stockVal += m.stockedValue;
      stockCnt += m.stocked.length;
      unlistedCnt += m.unlisted.length;
      if (m.st.lifecycle_stage === "stripped_stocked") dismantledCnt++;
      else if (m.st.lifecycle_stage === "in_yard") {
        inYardCnt++;
        yardBase += Math.max(m.ve?.scrapWhole || 0, m.ve?.netDismantle || 0);
      } else if (m.st.lifecycle_stage === "recon_repair") mviCnt++;
      else if (m.st.lifecycle_stage === "ready_for_sale") listedWholeCnt++;
      else if (m.st.lifecycle_stage === "crush_queued") crushCnt++;
    }

    const allLedger = workspace === "pnl" ? buildSalesLedger(cars, allParts()) : [];
    const rangedLedger = workspace === "pnl" ? allLedger.filter(e => inDateRange(e.date, pnlRange)) : [];
    const rangeSub = round2(rangedLedger.reduce((s, e) => s + e.subtotal, 0));
    const rangeHst = round2(rangedLedger.reduce((s, e) => s + e.hst, 0));
    const rangeLbl = pnlRange === "today" ? "Today" : pnlRange === "week" ? "Last 7 Days" : pnlRange === "month" ? "This Month" : "All-Time";

    const kpiHTML = workspace === "pnl" ? `<div class="lc-kpis">
      <div class="lc-kpi acc"><b class="${netProfit < 0 ? "lc-pnl-neg" : "lc-pnl-pos"}">${CAD(netProfit)}</b><span>True Net Profit (All-Time)</span><small>Sales &minus; Acq &minus; Repair &minus; Labor</small></div>
      <div class="lc-kpi"><b>${pnlRange === "all" ? CAD(grossSales) : CAD2(rangeSub)}</b><span>${pnlRange === "all" ? "Gross Sales (All-Time)" : `Sales (${rangeLbl})`}</span><small>${pnlRange === "all" ? "Parts + flips + scrap" : `${rangedLedger.length} pre-tax sale${rangedLedger.length === 1 ? "" : "s"}`}</small></div>
      <div class="lc-kpi"><b style="color:var(--info)">${CAD2(pnlRange === "all" ? totalHst : rangeHst)}</b><span>NS HST (${rangeLbl})</span><small>14% remittance liability</small></div>
      <div class="lc-kpi"><b style="color:var(--bad)">${CAD(directCosts)}</b><span>Direct Costs (All-Time)</span><small>Acq + repairs + labor</small></div>
      <div class="lc-kpi"><b class="lc-kpi-stockval" style="color:var(--teal,#0e676a)">${CAD(stockVal)}</b><span>Parts Warehouse Value</span><small>${stockCnt} parts in warehouse</small></div>
    </div>` : `<div class="lc-kpis">
      <div class="lc-kpi acc"><b class="${netProfit < 0 ? "lc-pnl-neg" : "lc-pnl-pos"}">${CAD(netProfit)}</b><span>True Net Profit</span><small>Gross ${CAD(grossSales)} &minus; Costs ${CAD(directCosts)}</small></div>
      <div class="lc-kpi"><b class="lc-kpi-stockval" style="color:var(--teal,#0e676a)">${CAD(stockVal)}</b><span>Parts In Warehouse</span><small>${stockCnt} parts &middot; ${unlistedCnt} unlisted</small></div>
      <div class="lc-kpi"><b>${dismantledCnt} <small style="display:inline;color:var(--mute)">cars</small></b><span>Dismantled Cars</span><small>${dismantledCnt} stocked in warehouse</small></div>
      <div class="lc-kpi"><b>${inYardCnt} <small style="display:inline;color:var(--mute)">cars</small></b><span>In Yard (To Decide)</span><small>${CAD(yardBase)} baseline</small></div>
      <div class="lc-kpi"><b>${mviCnt + listedWholeCnt + crushCnt} <small style="display:inline;color:var(--mute)">cars</small></b><span>Flip &amp; Crush</span><small>${mviCnt} MVI &middot; ${listedWholeCnt} Listed &middot; ${crushCnt} Crush</small></div>
    </div>`;

    if (workspace === "warehouse") {
      const parts = allParts();
      const whPool = parts.filter(p => p.part_status !== "on_car");
      const allCarsPool = parts.filter(p => isSellableCatalogPart(p));
      const deadAdParts = whPool.filter(p => p.part_status === "sold" && p.listed_channels.length > 0);
      const scopedPool = whPool.filter(p => {
        if (whCatFilter !== "all" && p.category !== whCatFilter) return false;
        if (whCarFilter !== "all" && p.car_id !== whCarFilter) return false;
        return true;
      });
      const scopedAllCars = allCarsPool.filter(p => {
        if (whCatFilter !== "all" && p.category !== whCatFilter) return false;
        if (whCarFilter !== "all" && p.car_id !== whCarFilter) return false;
        return true;
      });
      const cnt = id => {
        if (id === "all_cars") return scopedAllCars.length;
        if (id === "active") return scopedPool.filter(p => ["in_stock", "listed"].includes(p.part_status)).length;
        if (id === "unlisted") return scopedPool.filter(p => p.part_status === "in_stock").length;
        if (id === "stale") return scopedPool.filter(p => ["in_stock", "listed"].includes(p.part_status) && daysInStock(p) >= 30).length;
        return scopedPool.filter(p => p.part_status === id).length;
      };

      const donorCounts = new Map();
      const donorSource = partFilter === "all_cars" ? allCarsPool : whPool;
      for (const p of donorSource) {
        if (p.part_status === "scrapped") continue;
        donorCounts.set(p.car_id, (donorCounts.get(p.car_id) || 0) + 1);
      }
      if (whCarFilter !== "all" && !donorCounts.has(whCarFilter)) {
        donorCounts.set(whCarFilter, 0);
      }
      const donorOptions = [...donorCounts.entries()]
        .map(([carId, count]) => ({ carId, car: findCar(carId), count }))
        .sort((a, b) => a.carId.localeCompare(b.carId, undefined, { numeric: true }));

      const hasFilters = whCatFilter !== "all" || whCarFilter !== "all" || Boolean(lcSearch.trim());
      const takedownBar = deadAdParts.length
        ? `<div class="lc-takedown-bar" role="alert">
            <span>&#9888;&#65039; <b>${deadAdParts.length}</b> sold part${deadAdParts.length === 1 ? "" : "s"} still ${deadAdParts.length === 1 ? "has" : "have"} live ads (FB / Kijiji / CP / eBay)</span>
            <button type="button" class="lc-td-btn" id="lcClrAllAds">Mark All Ads Removed</button>
          </div>`
        : "";

      host.innerHTML = `${takedownBar}${kpiHTML}
        <div class="lc-tb">
          <div class="lc-tbrow">
            <input id="lcQ" class="lc-qin" type="search" aria-label="Search parts warehouse" value="${esc(lcSearch)}" placeholder="Search any part, OEM #, car, VIN, or buyer model across In-Sheet cars (e.g. sentra headlight, 2018 cruze bumper, Kona)...">
            <div class="lc-wh-filters">
              <select id="lcWhCat" class="lc-qsel" aria-label="Filter by part category">
                <option value="all"${whCatFilter === "all" ? " selected" : ""}>All Categories</option>
                ${PART_CATEGORIES.map(cat => `<option value="${esc(cat)}"${whCatFilter === cat ? " selected" : ""}>${esc(cat)}</option>`).join("")}
              </select>
              <select id="lcWhCar" class="lc-qsel" aria-label="Filter by donor car">
                <option value="all"${whCarFilter === "all" ? " selected" : ""}>${partFilter === "all_cars" ? `All In-Sheet Cars (${donorOptions.length})` : `All Dismantled Cars (${donorOptions.length})`}</option>
                ${donorOptions.map(d => `<option value="${esc(d.carId)}"${whCarFilter === d.carId ? " selected" : ""}>${esc(d.carId)}${d.car ? " · " + esc(ymmSafe(d.car)) : ""} (${d.count})</option>`).join("")}
              </select>
              ${hasFilters ? `<button type="button" class="ib" id="lcWhClear" style="height:34px;font-size:12px;padding:0 10px">&times; Clear</button>` : ""}
            </div>
            <button type="button" class="ib pri" id="lcWhAddPart" style="height:38px">+ Add Part</button>
          </div>
          <div class="lc-pills">${[
            ["active", `In Warehouse (${cnt("active")})`],
            ["all_cars", `All In-Sheet Cars (Catalog &middot; ${cnt("all_cars")})`],
            ["unlisted", `Unlisted &middot; Ready to Post (${cnt("unlisted")})`],
            ["listed", `Listed (Ads Live) (${cnt("listed")})`],
            ["stale", `Stale (30d+) (${cnt("stale")})`],
            ["sold", `Sold (${cnt("sold")})`],
            ["scrapped", `Damaged / Bad (${cnt("scrapped")})`],
          ].map(([id, lbl]) =>
            `<button type="button" class="val-tpill" data-lcpf="${id}" aria-pressed="${partFilter === id}">${lbl}</button>`
          ).join("")}</div>
        </div><div id="lcBody"></div>`;

      const clrAllBtn = host.querySelector("#lcClrAllAds");
      if (clrAllBtn) clrAllBtn.onclick = async () => {
        clrAllBtn.disabled = true;
        let cleared = 0;
        for (const p of deadAdParts) {
          if (await savePart(p, { listed_channels: [] }, { skipAutoAdvance: true })) cleared++;
        }
        if (cleared === 0) {
          ctx.toast("Could not update ads — check connection");
          if (clrAllBtn.isConnected) clrAllBtn.disabled = false;
        } else {
          ctx.toast(`Marked ads removed on ${cleared} sold part${cleared === 1 ? "" : "s"} ✓`);
          renderNav();
        }
      };
      host.querySelector("#lcQ").oninput = e => { lcSearch = e.target.value; renderWarehouseResults(host, parts); };
      host.querySelector("#lcWhCat").onchange = e => { whCatFilter = e.target.value; renderWorkspace(); };
      host.querySelector("#lcWhCar").onchange = e => {
        whCarFilter = e.target.value;
        syncWorkspaceHash("warehouse");
        renderWorkspace();
      };
      const clrBtn = host.querySelector("#lcWhClear");
      if (clrBtn) clrBtn.onclick = () => {
        whCatFilter = "all";
        whCarFilter = "all";
        lcSearch = "";
        syncWorkspaceHash("warehouse");
        renderWorkspace();
      };
      host.querySelector("#lcWhAddPart").onclick = () => openAddPartModal(whCarFilter !== "all" ? findCar(whCarFilter) : null);
      host.querySelectorAll("[data-lcpf]").forEach(b => b.onclick = () => { partFilter = b.dataset.lcpf; renderWorkspace(); });
      renderWarehouseResults(host, parts);
    } else if (workspace === "pnl") {
      const rCnt = id => allLedger.filter(e => inDateRange(e.date, id)).length;
      host.innerHTML = `${kpiHTML}
        <div class="lc-tb">
          <div class="lc-tbrow">
            <input id="lcQ" class="lc-qin" type="search" aria-label="Search sales ledger" value="${esc(lcSearch)}" placeholder="Search invoice #, buyer, part, SKU, car, channel, or payment method...">
            <div class="lc-pills lc-date-pills">
              ${[["all", "All Time"], ["month", "This Month"], ["week", "Last 7 Days"], ["today", "Today"]].map(([id, lbl]) =>
                `<button type="button" class="val-tpill" data-lcrange="${id}" aria-pressed="${pnlRange === id}">${lbl} (${rCnt(id)})</button>`).join("")}
            </div>
          </div>
        </div><div id="lcBody"></div>`;
      host.querySelector("#lcQ").oninput = e => { lcSearch = e.target.value; renderPnlResults(host, cars, allLedger); };
      host.querySelectorAll("[data-lcrange]").forEach(b => b.onclick = () => { pnlRange = b.dataset.lcrange; renderWorkspace(); });
      renderPnlResults(host, cars, allLedger);
    }
  }

  function openCarLifecycle(carId) {
    const car = findCar(carId);
    if (car) ctx.openCarTab(car, "Lifecycle");
  }

  function bindPartControls(root, partsList, onDone) {
    const findP = key => {
      const idx = key.indexOf("::");
      if (idx < 0) return null;
      const cid = key.slice(0, idx), pk = key.slice(idx + 2);
      return partsList.find(x => x.car_id === cid && x.part_key === pk) || null;
    };
    root.querySelectorAll(".lc-part-row[data-lcrow]").forEach(tr => tr.onclick = e => {
      if (e.target.closest("button, a, input, select")) return;
      const p = findP(tr.dataset.lcrow);
      if (p) openPartEditDrawer(p, onDone);
    });
    root.querySelectorAll("[data-lcopen]").forEach(b => b.onclick = () => openCarLifecycle(b.dataset.lcopen));
    root.querySelectorAll("[data-lcedit]").forEach(b => b.onclick = () => {
      const p = findP(b.dataset.lcedit);
      if (p) openPartEditDrawer(p, onDone);
    });
    root.querySelectorAll("[data-lcclrads]").forEach(btn => btn.onclick = () => {
      const p = findP(btn.dataset.lcclrads);
      if (p) clearPartAds(p, onDone);
    });
    root.querySelectorAll("[data-lccopyad]").forEach(btn => btn.onclick = () => {
      const p = findP(btn.dataset.lccopyad);
      if (p) copyPartAd(p);
    });
    root.querySelectorAll("[data-lcsell]").forEach(b => b.onclick = () => {
      const p = findP(b.dataset.lcsell);
      if (p) promptSale(p, onDone);
    });
    root.querySelectorAll("[data-lcrefund]").forEach(b => b.onclick = () => {
      const p = findP(b.dataset.lcrefund);
      if (p) promptRefund(p, "in_stock", onDone);
    });
    root.querySelectorAll("[data-lcreceipt]").forEach(b => b.onclick = () => {
      const p = findP(b.dataset.lcreceipt);
      if (!p) return;
      const car = findCar(p.car_id);
      printInvoice({
        invoice_no: p.invoice_no || "RECEIPT",
        date: p.sold_at || todayISO(),
        buyer: p.sold_buyer || "Halifax Walk-In Buyer",
        channel: p.sold_channel || "Halifax Walk-In / Shop",
        payment_method: p.payment_method || "—",
        warranty_terms: p.warranty_terms || "30-Day Standard Replacement",
        car_id: p.car_id,
        carLabel: p.carLabel,
        vin: car?.vin?.v || "—",
        odometer_km: p.donor_odometer_km || car?.odometer_km || null,
        sku: p.sku,
        part_name: p.part_name,
        oem_part_number: p.oem_part_number || "—",
        condition_grade: p.condition_grade || "A · Clean (0-1u)",
        subtotal: p.sold_cad,
        hst: p.hst_cad,
        total: round2(p.sold_cad + p.hst_cad),
      });
    });
  }

  function renderV1AuditLedgerHTML(c) {
    const valRows = window.VAL?.getVerifiedParts?.(c.id);
    const rows = (valRows && valRows.length) ? valRows : (cvpMap.get(c.id) || []);
    if (!rows.length) {
      return `<div class="box"><h3>Audited Parts Ledger</h3><p class="hint" style="margin:0">Not audited yet.</p></div>`;
    }
    const esc = ctx.esc;
    const isGone = r => r.verified_status === "Gone" || r.pricing_mode === "gone_zero";
    const isNotSeen = r => !isGone(r) && (r.verified_status === "Not seen" || r.pricing_mode === "not_seen_verify");
    const isFixedGood = r => !isGone(r) && !isNotSeen(r) && r.verified_status === "Likely good" && Number(r.assigned_cad) > 0;
    const isRangeActive = r => !isGone(r) && !isNotSeen(r) && !isFixedGood(r);
    const visSum = rows.filter(isFixedGood).reduce((s, r) => s + Number(r.assigned_cad || 0), 0);
    const loSum = rows.filter(isRangeActive).reduce((s, r) => s + Number(r.low_cad || r.assigned_cad || 0), 0);
    const recSum = rows.filter(isRangeActive).reduce((s, r) => s + Number(r.recommended_cad || r.assigned_cad || 0), 0);
    const hiSum = rows.filter(isRangeActive).reduce((s, r) => s + Number(r.high_cad || r.assigned_cad || 0), 0);
    const liveCnt = rows.filter(r => r.pricing_source === "live_car_part_canada").length;
    const goneCnt = rows.filter(isGone).length;
    const nsCnt = rows.filter(isNotSeen).length;

    const modeBadge = r => {
      if (isGone(r)) return `<span class="chip bad">Gone · $0</span>`;
      if (isNotSeen(r)) return `<span class="chip">Not seen · Verify</span>`;
      if (r.verified_status === "Likely good") return `<span class="chip good">Likely good (${esc(r.ara_grade)})</span>`;
      return `<span class="chip ${r.verified_status === "Suspect" ? "warn" : "info"}">${esc(r.verified_status || "Not tested")}</span>`;
    };
    const priceCell = r => {
      if (isGone(r)) return `<span style="color:var(--bad)">$0</span>`;
      if (r.pricing_source === "live_car_part_no_ca_listings") return `<span class="pnote">$Call (0 CA)</span>`;
      if (r.pricing_source !== "live_car_part_canada") return `<span class="pnote">Verify / Core</span>`;
      if (isNotSeen(r)) return r.low_cad != null && r.high_cad != null ? `<span class="pnote">${CAD(r.low_cad)}&ndash;${CAD(r.high_cad)}</span>` : (Number(r.assigned_cad) > 0 ? `<span class="pnote">${CAD(r.assigned_cad)}</span>` : `<span class="pnote">Verify</span>`);
      if (isFixedGood(r)) return `<b style="color:var(--good)">${CAD(r.assigned_cad)}</b>`;
      if (r.recommended_cad != null) return `<b>${CAD(r.recommended_cad)}</b><div class="lc-comp-hint">${CAD(r.low_cad)}&ndash;${CAD(r.high_cad)}</div>`;
      if (Number(r.assigned_cad) > 0) return `<b>${CAD(r.assigned_cad)}</b>`;
      return `<span class="pnote">Verify</span>`;
    };

    return `<details class="box parts" style="margin-top:0">
      <summary>Full Audited Parts Ledger <em>${rows.length} parts · ${liveCnt} live Car-Part CA · Combined ${CAD(visSum + recSum)}</em></summary>
      <div class="kv" style="margin:10px 0 12px;padding:10px 12px;background:var(--bg);border-radius:10px">
        <div><span>Visually Verified (Fixed CAD)</span><div style="font-weight:700;color:var(--good)">${CAD(visSum)}</div></div>
        <div><span>Untested / Suspect (Rec CAD)</span><div style="font-weight:700;color:var(--warn)">${CAD(recSum)} <small style="font-weight:500;color:var(--mute)">(${CAD(loSum)}&ndash;${CAD(hiSum)})</small></div></div>
        <div><span>Combined Recommended Gross</span><div style="font-weight:700">${CAD(visSum + recSum)}</div></div>
        <div><span>Audit Coverage</span><div>${liveCnt} live · ${goneCnt} gone · ${nsCnt} not seen</div></div>
      </div>
      <div class="twrap" style="border:0"><table class="inv val-tbl" style="min-width:580px">
        <thead><tr><th>Part</th><th>Status / Grade</th><th class="num">Car-Part CA Price</th><th>Visual &amp; Market Note</th></tr></thead>
        <tbody>${rows.map(r => `<tr>
          <td><b>${esc(r.part_name)}</b><div class="pnote" style="font-size:11.5px">${esc(r.category)} &middot; ${esc(r.pull_priority)}${r.cp_listings_ca != null ? ` &middot; ${r.cp_listings_ca} CA` : ""}</div></td>
          <td>${modeBadge(r)}</td>
          <td class="num">${priceCell(r)}</td>
          <td class="pnote" style="font-size:12px">${esc(r.reason || "")}${r.cp_ns_local_note ? `<br><span>${esc(r.cp_ns_local_note)}</span>` : ""}</td>
        </tr>`).join("")}</tbody>
      </table></div>
    </details>`;
  }

  function renderLegacyPanelAuditHTML(c) {
    const esc = ctx.esc;
    const rawParts = Array.isArray(c?.parts) ? c.parts : [];
    if (!rawParts.length) return "";
    const groups = LEGACY_PART_STATUSES.map(([stName, cls]) => {
      const ps = rawParts.filter(p => p.status === stName);
      if (!ps.length) return "";
      return `<details class="parts"><summary><i class="${cls}"></i>${esc(stName)} <em>${ps.length}</em></summary>
        <table>${ps.map(p => `<tr><td>${esc(p.part)}</td><td class="pnote">${esc(p.why)}</td></tr>`).join("")}</table>
      </details>`;
    }).filter(Boolean).join("");
    if (!groups) return "";
    return `<details class="box parts">
      <summary>Photo-Audit Panel Checklist <em>${rawParts.length}</em></summary>
      <div style="margin-top:8px">${groups}</div>
      <p class="hint" style="margin:8px 0 0">Panel checklist derived from the Photos &amp; Damage tab.</p>
    </details>`;
  }

  function renderCarTab(c) {
    const esc = ctx.esc;
    if (!ready) return `<div class="box"><h3>Teardown &amp; Parts</h3><p class="hint" style="margin:0">Lifecycle and Parts Warehouse tables are loading or unavailable.</p></div>`;
    if (inlineTeardownCarId && inlineTeardownCarId !== c.id) {
      inlineTeardownCarId = null;
    }

    let otherYardNotice = "";
    if (!c.sheet_match?.yard_id) {
      const hasLogged = lcMap.has(c.id) || [...invMap.values()].some(r => r.car_id === c.id);
      otherYardNotice = `<div class="box">
        <h3>Out-Sheet (Background Vehicle)</h3>
        <p class="hint" style="margin:0 0 12px">This vehicle is currently <b>Out-Sheet</b>. Switch <b>Inventory List</b> to <b>In-Sheet</b> on the Summary tab to track dismantling, Parts Warehouse inventory, and sales.</p>
        <button type="button" class="ib pri" data-go="Summary">Go to Summary &rarr;</button>
      </div>`;
      if (!hasLogged) return otherYardNotice;
    }

    // Inline Whole-Car Teardown inside #dlg (ZERO stacked modals on mobile!)
    if (inlineTeardownCarId === c.id) {
      const st = getState(c);
      return `<div class="box lc-inline-td">${renderTeardownFormHTML(c, st, true)}</div>`;
    }

    const m = metrics(c);
    const stage = m.st.lifecycle_stage;
    const unsplit = hasUnsplitBundles(c);
    const isWholeMode = ["recon_repair", "ready_for_sale", "closed_sold"].includes(stage);
    const denom = m.pulled.length || m.total;
    const soldPct = Math.round((m.sold.length / denom) * 100);
    const stockPct = Math.round((m.stocked.length / denom) * 100);

    const heroDecide = stage === "in_yard" ? `
      <div class="lc-hero-decide">
        <div>
          <h3>Untouched at Excel Towing &mdash; Choose Path</h3>
          <p class="hint" style="margin:3px 0 0">Recommended: <b>${esc(m.recPath)}</b> (Est. Best <b>${CAD(m.estBest)}</b>)</p>
        </div>
        <div class="lc-hero-acts">
          <button type="button" class="ib pri" id="lcHeroDismantle">Dismantle Whole Car &rarr; Stock Parts</button>
          <button type="button" class="ib" id="lcHeroFlip">Prep for Flip (MVI / Repair)</button>
          <button type="button" class="ib" id="lcHeroCrush">Crush Queue</button>
        </div>
      </div>` : "";

    const rightQuickActs = stage === "in_yard"
      ? `<button type="button" class="ib" id="lcLogWholeSale" style="height:34px;font-size:12.5px">Log Whole Sale</button>`
      : stage === "stripped_stocked"
        ? `<button type="button" class="ib pri" id="lcGoWhCar" style="height:34px;font-size:12.5px">View in Parts Warehouse &rarr;</button>
           <button type="button" class="ib" id="lcCarPrintManifest" style="height:34px;font-size:12.5px">Print Parts Manifest &#128424;</button>
           <button type="button" class="ib" id="lcHulkDone" style="height:34px;font-size:12.5px">Log Hulk Scrap / Crushed</button>`
        : `<button type="button" class="ib" id="lcCarPrintManifest" style="height:34px;font-size:12.5px">Print Parts Manifest &#128424;</button>
           ${stage === "crush_queued" ? `<button type="button" class="ib del" id="lcMarkCrushed" style="height:34px;font-size:12.5px">Mark Crushed &middot; Gone</button>` : ""}
           <button type="button" class="ib" id="lcLogWholeSale" style="height:34px;font-size:12.5px">Log Whole Sale</button>`;

    return `
      ${otherYardNotice}
      ${heroDecide}
      <div class="box">
        <h3>Vehicle Lifecycle Stage <small>Saves live to Supabase</small></h3>
        <div class="seg" id="lcStepper">${STAGES.map(s => `<button type="button" data-lcset="${s.id}" aria-pressed="${stage === s.id}">${s.short}</button>`).join("")}</div>
      </div>
      <div class="split">
        <div class="box">
          <h3>Live Progress &amp; True Net P&amp;L</h3>
          <div class="lc-phead" style="margin-bottom:5px"><span>${esc(m.progLabel)}</span><b>${stage === "stripped_stocked" ? `${m.progPct}% sold` : `${m.progPct}%`}</b></div>
          <div class="lc-ptrack" style="height:9px;margin-bottom:12px">${stage === "stripped_stocked" ? `<div class="lc-pfill sold" style="width:${soldPct}%"></div><div class="lc-pfill stock" style="width:${stockPct}%"></div>` : `<div class="lc-pfill ${isWholeMode ? "recon" : stage === "crush_queued" || stage === "crushed" ? "crush" : "sold"}" style="width:${m.progPct}%"></div>`}</div>
          <div class="val-m3row lc-m3row">
            <div><span>Net Profit</span><b style="color:${m.realizedCash < 0 ? "var(--bad)" : "var(--good)"}">${CAD(m.realizedCash)}</b></div>
            <div><span>In Stock</span><b class="lc-car-stockval">${CAD(m.stockedValue)}</b></div>
            <div><span>Direct Costs</span><b style="color:var(--bad)">${m.totalDirectCosts ? "-" + CAD(m.totalDirectCosts) : "$0"}</b></div>
          </div>
          <div class="fgrid" style="margin-top:10px">
            <label class="fv sel"><span>Assigned To</span><select id="lcMechIn">${MECHANICS.map(name => `<option value="${esc(name)}" ${name === (m.st.assigned_to || "Unassigned") ? "selected" : ""}>${esc(name)}</option>`).join("")}</select></label>
            <label class="fv"><span>Acquisition / Tow ($)</span><input id="lcAcqIn" type="number" inputmode="decimal" min="0" step="any" value="${m.st.acquisition_cost_cad || ""}" placeholder="0"></label>
            <label class="fv"><span>Teardown / Labor Hrs</span><input id="lcLabIn" type="number" inputmode="decimal" min="0" step="0.5" value="${m.st.actual_labor_hrs || ""}" placeholder="0"></label>
            <label class="fv"><span>Scrap Hulk Ticket ($)</span><input id="lcHulkIn" type="number" inputmode="decimal" min="0" step="any" value="${m.st.hulk_scrap_cad || ""}" placeholder="0"></label>
            <label class="fv"><span>Repair Spend ($)</span><input id="lcRepIn" type="number" inputmode="decimal" min="0" step="any" value="${m.st.repair_spend_cad || ""}" placeholder="0"></label>
          </div>
        </div>
        <div class="box">
          <h3>${isWholeMode ? "MVI / Repair &amp; Whole-Car Flip" : "Quick Actions &amp; Shop Notes"}</h3>
          ${isWholeMode ? `
            <div style="display:grid;gap:6px">${RECON_STEPS.map((t, i) => `<label class="ck" style="min-height:34px"><input type="checkbox" data-lcrec="${i}" ${m.st.recon_done.includes(i) ? "checked" : ""}><span>${t}</span></label>`).join("")}</div>
            <div class="fgrid" style="margin-top:10px">
              <label class="fv"><span>Ask Whole ($)</span><input id="lcAskWIn" type="number" inputmode="decimal" step="any" min="0" value="${m.st.ask_whole_cad || ""}" placeholder="e.g. 5500"></label>
              <div class="fv"><span>Whole Sale</span><b>${m.st.sold_whole_cad > 0 ? `<span style="color:var(--good)">${CAD(m.st.sold_whole_cad)}</span>${m.st.sold_whole_invoice ? ` <small class="mono">${esc(m.st.sold_whole_invoice)}</small>` : ""}` : "Not sold"}</b></div>
            </div>
            <div class="row" style="margin-top:10px;gap:8px;flex-wrap:wrap">
              ${m.st.sold_whole_cad > 0 ? `
                <button type="button" class="ib pri" id="lcWholeReceipt" style="height:34px;font-size:12.5px">Print Receipt &#128424;</button>
                <button type="button" class="ib del" id="lcWholeRefund" style="height:34px;font-size:12.5px">Refund Whole Sale</button>
              ` : `<button type="button" class="ib pri" id="lcLogWholeSale" style="height:34px;font-size:12.5px">Log Whole Sale (14% HST &amp; Receipt)</button>`}
            </div>
          ` : `
            <div class="row" style="margin-bottom:10px;gap:8px;flex-wrap:wrap">${rightQuickActs}</div>
            <label class="fv wide"><span>Shop Notes</span><textarea id="lcNotesIn" rows="3" placeholder="Mechanical checks, tow lien, buyer calls...">${esc(m.st.shop_notes)}</textarea></label>
          `}
        </div>
      </div>
      <div class="box">
        <div class="lc-hdrrow">
          <h3>Parts Inventory (${m.cp.length} Parts)</h3>
          <div class="row" style="gap:6px;flex-wrap:wrap">
            ${stage !== "in_yard" ? `<button type="button" class="ib" id="lcInlineRestock" style="height:32px;font-size:12px">Batch Teardown</button>` : ""}
            ${unsplit.length ? `<button type="button" class="ib" id="lcSplitBundles" style="height:32px;font-size:12px">Split Bundles &rarr; Individual Parts</button>` : ""}
            <button type="button" class="ib" id="lcTblPrintManifest" style="height:32px;font-size:12px">Print Manifest &#128424;</button>
            <button type="button" class="ib pri" id="lcTblAddPart" style="height:32px;font-size:12px">+ Add Part</button>
          </div>
        </div>
        ${unsplit.length ? `<div class="lc-split-banner">
          <span>This vehicle has <b>${unsplit.length}</b> grouped bundle${unsplit.length === 1 ? "" : "s"} (${esc(unsplit.map(x => x.part_name).join(", "))}). Split to track each door, wheel set, light &amp; mirror individually without double-counting.</span>
        </div>` : ""}
        ${m.cp.length ? `<div class="twrap lc-ptwrap" style="border:0"><table class="inv val-tbl lc-ptbl lc-ro-tbl" style="min-width:680px"><thead><tr><th>SKU &amp; Part</th><th>OEM # &middot; Grade &middot; Age</th><th>Status &amp; Ads</th><th class="num">Ask / Sold</th><th>Actions</th></tr></thead>
          <tbody>${m.cp.map(p => {
            const key = `${esc(p.car_id)}::${esc(p.part_key)}`;
            return `<tr class="lc-part-row" data-lcrow="${key}">
              <td class="lc-pt-head">
                <div class="lc-pt-thumbrow">
                  ${partThumbHTML(p)}
                  <div class="lc-pt-title">
                    <div class="lc-pt-subrow"><span class="mono" style="font-size:11px;color:var(--mute)">${esc(p.sku)}</span><span class="chip" style="font-size:10.5px;padding:1px 6px">${esc(p.category)}</span></div>
                    <div style="font-weight:700">${esc(p.part_name)}</div>
                  </div>
                </div>
                <div class="lc-pt-mprice">${p.part_status === "sold" ? `<b style="color:var(--good)">${CAD(p.sold_cad)}</b>` : `<b>${CAD(p.ask_cad)}</b>`}</div>
              </td>
              <td class="lc-pt-meta" data-lbl="Details">${partBadgesHTML(p)}</td>
              <td class="lc-pt-st" data-lbl="Status &amp; Ads">${readOnlyStatusChannelsHTML(p)}</td>
              <td class="num lc-pt-ask${p.part_status === "sold" ? " is-sold" : ""}" data-lbl="${p.part_status === "sold" ? "Sold" : "Ask ($)"}">${p.part_status === "sold"
                ? `<b style="color:var(--good)">${CAD(p.sold_cad)}</b>${p.hst_cad > 0 ? `<small>+${CAD2(p.hst_cad)} HST</small>` : ""}`
                : `<b>${CAD(p.ask_cad)}</b>${compDeltaHTML(p)}`}</td>
              <td class="lc-pt-act">${renderPartActionCell(p)}</td>
            </tr>`;
          }).join("")}</tbody></table></div>` : `<p class="hint">No parts listed yet. Click <b>Dismantle Whole Car</b> or <b>+ Add Part</b> to stock parts in the warehouse.</p>`}
      </div>
      ${renderV1AuditLedgerHTML(c)}
    `;
  }

  function bindCarTab(c, dlg) {
    if (!ready || !ctx?.isEditor()) return;
    const red = () => { renderNav(); ctx.redraw(findCar(c.id) || c); };

    // Bind inline teardown mode if active for this car
    if (inlineTeardownCarId === c.id) {
      const inlineBox = dlg.querySelector(".lc-inline-td");
      if (inlineBox) {
        const st = getState(c);
        bindTeardownForm(
          inlineBox,
          c,
          st,
          () => { inlineTeardownCarId = null; ctx.redraw(findCar(c.id) || c); },
          () => { inlineTeardownCarId = null; red(); }
        );
      }
      return;
    }

    const heroDismantle = dlg.querySelector("#lcHeroDismantle");
    if (heroDismantle) heroDismantle.onclick = () => {
      inlineTeardownCarId = c.id;
      ctx.redraw(findCar(c.id) || c);
    };
    const inlineRestock = dlg.querySelector("#lcInlineRestock");
    if (inlineRestock) inlineRestock.onclick = () => {
      inlineTeardownCarId = c.id;
      ctx.redraw(findCar(c.id) || c);
    };
    const hf = dlg.querySelector("#lcHeroFlip");
    if (hf) hf.onclick = () => setStage(c.id, "recon_repair", red);
    const hc = dlg.querySelector("#lcHeroCrush");
    if (hc) hc.onclick = () => setStage(c.id, "crush_queued", red);

    const goWh = dlg.querySelector("#lcGoWhCar");
    if (goWh) goWh.onclick = () => {
      document.getElementById("dlg")?.close();
      openWarehouseForCar(c.id);
    };

    const tblAdd = dlg.querySelector("#lcTblAddPart");
    if (tblAdd) tblAdd.onclick = () => openAddPartModal(c, red);

    for (const id of ["lcCarPrintManifest", "lcTblPrintManifest"]) {
      const el = dlg.querySelector("#" + id);
      if (el) el.onclick = () => printManifest(c);
    }

    const sbBtn = dlg.querySelector("#lcSplitBundles");
    if (sbBtn) sbBtn.onclick = async () => {
      sbBtn.disabled = true;
      try {
        await splitBundles(c, red);
      } finally {
        if (sbBtn.isConnected) sbBtn.disabled = false;
      }
    };

    dlg.querySelectorAll("[data-lcset]").forEach(b => b.onclick = () => setStage(c.id, b.dataset.lcset, red));
    const wire = (id, fn) => {
      const el = dlg.querySelector("#" + id);
      if (el) el.onchange = async e => {
        if (await saveLifecycle(c.id, fn(e.target.value))) { ctx.toast("Saved"); red(); }
      };
    };
    wire("lcMechIn", v => ({ assigned_to: v === "Unassigned" ? null : v }));
    wire("lcAcqIn", v => ({ acquisition_cost_cad: Math.max(0, +v || 0) }));
    wire("lcLabIn", v => ({ actual_labor_hrs: Math.max(0, +v || 0) }));
    wire("lcHulkIn", v => ({ hulk_scrap_cad: Math.max(0, +v || 0) }));
    wire("lcRepIn", v => ({ repair_spend_cad: Math.max(0, +v || 0) }));
    wire("lcAskWIn", v => ({ ask_whole_cad: Math.max(0, +v || 0) }));
    wire("lcNotesIn", v => ({ shop_notes: v }));

    dlg.querySelectorAll("[data-lcrec]").forEach(cb => cb.onchange = async () => {
      const idx = +cb.dataset.lcrec, cur = getState(c).recon_done;
      const next = cb.checked ? [...new Set([...cur, idx])] : cur.filter(x => x !== idx);
      if (await saveLifecycle(c.id, { recon_done: next })) red();
    });

    const hd = dlg.querySelector("#lcHulkDone");
    if (hd) hd.onclick = async () => {
      const cur = getState(c);
      if (!cur.hulk_scrap_cad) {
        ctx.toast("Enter the scrap hulk ticket $ in Live Progress to record scrap revenue");
        const inp = dlg.querySelector("#lcHulkIn");
        if (inp) { inp.focus(); inp.select(); }
      } else {
        const ok = await saveLifecycle(c.id, { lifecycle_stage: "stripped_stocked", hulk_scrap_cad: cur.hulk_scrap_cad });
        if (ok) {
          ctx.toast(`Hulk scrap ${CAD(cur.hulk_scrap_cad)} logged — stocked parts remain in warehouse`);
          red();
        }
      }
    };

    const mc = dlg.querySelector("#lcMarkCrushed");
    if (mc) mc.onclick = () => setStage(c.id, "crushed", red);

    const lws = dlg.querySelector("#lcLogWholeSale");
    if (lws) lws.onclick = () => promptWholeSale(c, red);
    const wr = dlg.querySelector("#lcWholeReceipt");
    if (wr) wr.onclick = () => {
      const st = getState(c);
      printInvoice({
        invoice_no: st.sold_whole_invoice || "RECEIPT",
        date: st.sold_whole_at || todayISO(),
        buyer: st.sold_whole_buyer || "Halifax Local Buyer",
        channel: st.sold_whole_channel || "Halifax Walk-In / Shop",
        payment_method: st.sold_whole_payment || "—",
        warranty_terms: "As-Is / Core / Final Sale",
        car_id: c.id,
        carLabel: ymmSafe(c),
        vin: c.vin?.v || "—",
        odometer_km: c.odometer_km || null,
        sku: c.id,
        part_name: `Complete Vehicle — ${ymmSafe(c)}`,
        oem_part_number: "Whole Unit",
        condition_grade: "As-Is Salvage / Whole",
        subtotal: st.sold_whole_cad,
        hst: st.sold_whole_hst_cad,
        total: round2(st.sold_whole_cad + st.sold_whole_hst_cad),
      });
    };
    const wref = dlg.querySelector("#lcWholeRefund");
    if (wref) wref.onclick = () => promptRefund({ _wholeCar: true, car_id: c.id, carLabel: ymmSafe(c), ...getState(c) }, null, red);

    bindPartControls(dlg, getCarParts(c), red);
  }

  function isUserEditing() {
    if (typeof document === "undefined") return false;
    const ae = document.activeElement;
    if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return true;
    for (const id of ["lcTeardownDlg", "lcPartEditDlg", "lcAddPartDlg", "lcSaleDlg", "lcRefundDlg", "lcResetDlg"]) {
      if (document.getElementById(id)?.open) return true;
    }
    const mainDlg = document.getElementById("dlg");
    if (mainDlg?.open && (inlineTeardownCarId || mainDlg.querySelector(".fv.on, #lForm"))) return true;
    return false;
  }

  function subscribeRealtime() {
    if (rtChannel || !ctx?.isEditor?.() || typeof ctx?.sb?.channel !== "function") return null;
    const scheduleSync = () => {
      clearTimeout(rtTimer);
      rtTimer = setTimeout(async () => {
        if (isUserEditing()) {
          rtPending = true;
          return;
        }
        rtPending = false;
        try {
          await refresh({ skipVerifiedParts: true });
          renderNav();
        } catch {}
      }, 450);
    };
    try {
      rtChannel = ctx.sb
        .channel("lc-yard-os-realtime")
        .on("postgres_changes", { event: "*", schema: "public", table: LC_TABLE }, scheduleSync)
        .on("postgres_changes", { event: "*", schema: "public", table: PPI_TABLE }, scheduleSync)
        .subscribe();
      document.addEventListener("focusout", () => {
        if (rtPending && !isUserEditing()) scheduleSync();
      });
    } catch {
      rtChannel = null;
    }
    return rtChannel;
  }

  return {
    init,
    refresh,
    get ready() { return ready; },
    STAGE_MAP,
    normalizeStage,
    normalizePartStatus,
    getStage,
    getStageInfo,
    getState,
    getPartInventory,
    getCarInventoryMap,
    updatePartCache,
    matchStage,
    getWorkspace,
    getWorkspaceHash: () => buildWorkspaceHash(workspace),
    setWorkspace,
    openWarehouseForCar,
    applyHash,
    cardActionHTML,
    daysInStock,
    resetFilters: () => { stageFilter = "all"; },
    resetStageFilter: () => { stageFilter = "all"; },
    hasActiveFilter: () => stageFilter !== "all",
    hasActiveStageFilter: () => stageFilter !== "all",
    openPartEditDrawer,
    openWholeCarTeardown,
    renderNav,
    renderCarTab,
    bindCarTab,
    subscribeRealtime,
    printInvoice,
    printManifest,
    printPullSheet: printManifest,
  };
})();
