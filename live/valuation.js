// Editor-only Valuation V2 (Audited Shop-Mode One-Shot Dismantle + Licensed Yard Mode, Decision Gauge & Interchange)
// Security: ZERO hardcoded pricing data here. Loads strictly from Supabase RLS-protected tables after editor sign-in.
window.VAL = (() => {
  let ctx = null;
  let ready = false;
  const families = new Map();       // family_id -> row (READ-ONLY)
  const benchmarks = new Map();     // family_id -> [rows] (READ-ONLY)
  const valuations = new Map();     // car_id -> car_valuations row
  const verifiedByCar = new Map();  // car_id -> [car_verified_parts rows]
  let allVerifiedParts = [];        // flat list of all car_verified_parts rows (shared with LC)
  const byFamilyCars = new Map();   // family_id -> [car_id]
  const qohRankByCar = new Map();   // car_id -> 1-based rank among active Dismantle sister cars
  const openAds = new Set();
  let icCrossOnly = false;
  let partFilter = "all";           // all | pull | p1 | cross
  let verdictFilter = "all";        // all | flip | dismantle | crush | hold
  let tierFilter = "all";           // all | A | B | C | dup | priceflip
  let tSort = { col: "best", dir: -1 };
  let topEconOpen = null;
  let modalEconOpen = null;
  let modalSimOpen = null;
  let econSaveTimer = null;

  const DEFAULT_BUCKETS = { fast: 0.50, eng: 0.45, trn: 0.40, bmp: 0.35, dor: 0.25, bag: 0.15 };
  const DEFAULT_ECON = {
    mode: "shop",          // "shop" (3-Way: Crush / Dismantle / Flip, $0 yard slot) | "yard" (4-Way: + 6-mo Yard Row)
    setup: "mech",         // "mech" (5h eng / 3.5h trn) | "yard" (2.5h eng / 1.75h trn)
    laborRate: 65,
    scrapPerTonne: 220,
    slotPerMonth: 55,
    minPartProfit: 50,
    minPartAsk: 150,
    useKeep: true,
    useQoh: true,
    useLux: true,
    useBrakes: true,
    useGate: true,
    buckets: { ...DEFAULT_BUCKETS },
  };

  const savedEcon = (() => { try { return JSON.parse(localStorage.valEcon_v2 || "{}"); } catch { return {}; } })();
  const ECON = {
    ...DEFAULT_ECON,
    ...savedEcon,
    buckets: { ...DEFAULT_BUCKETS, ...(savedEcon.buckets || {}) },
  };

  const saveEconLocal = () => { try { localStorage.valEcon_v2 = JSON.stringify(ECON); } catch {} };
  function saveEconRemote() {
    saveEconLocal();
    if (!ctx?.isEditor() || !ctx?.sb) return;
    clearTimeout(econSaveTimer);
    econSaveTimer = setTimeout(async () => {
      try {
        await ctx.sb.from("yard_econ_settings").upsert({
          id: 1,
          mode: ECON.mode,
          setup: ECON.setup,
          shop_rate_cad: ECON.laborRate,
          scrap_per_tonne_cad: ECON.scrapPerTonne,
          slot_per_month_cad: ECON.slotPerMonth,
          min_part_profit_cad: ECON.minPartProfit,
          min_part_ask_cad: ECON.minPartAsk,
          use_keep: ECON.useKeep,
          use_qoh: ECON.useQoh,
          use_lux: ECON.useLux,
          use_brakes: ECON.useBrakes,
          use_gate: ECON.useGate,
          buckets: ECON.buckets,
          updated_at: new Date().toISOString(),
        }, { onConflict: "id" });
      } catch {}
    }, 450);
  }

  const CAD = n => {
    const v = Math.round(Number(n || 0));
    return (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString("en-CA");
  };
  const PULL_LABEL = { P1: "Pull 1st · Fast Cash", P2: "Body · 2nd", P3: "Drivetrain · Verify" };
  const LUX_MAKES = new Set(["land rover", "bmw", "mercedes-benz", "audi", "volvo", "lexus", "infiniti", "acura", "jaguar", "porsche", "cadillac", "lincoln", "mini", "alfa romeo"]);
  const JUNK_KEYS = new Set(["windshield", "radiator", "condenser", "starter", "alternator", "knuckle_strut_lh", "knuckle_strut_rh", "seatbelts_front", "srs_module", "rad_support", "ac_compressor", "cooling_fan"]);
  const BODY_KEYS = new Set(["front_bumper", "rear_bumper", "hood", "fender_lh", "fender_rh", "door_fl", "door_fr", "door_rl", "door_rr", "lid_gate"]);
  const QOH_MULT = [1.0, 1.0, 0.72, 0.50, 0.35, 0.25];
  const LADDER = [0.65, 0.55, 0.50, 0.45, 0.40, 0.35, 0.30, 0.25, 0.18, 0.12];
  const BRAKE_TIPS = {
    keep: "Deducts realistic selling drag from your Post Price: warranty returns (8%–18%), eBay fees (13.25%), and local haggling. Doors/bumpers keep 88%, lights keep 82%, engines keep 80%, transmissions keep 78%, electronics keep 68%.",
    qoh: "Own-Lot Quantity On Hand: if you have multiple Dismantle cars of the same model on your lot, the cleanest donor stays 100%, #2 steps to 72%, #3 to 50%, #4 to 35% so you don't flood your own shelf. Never penalizes for Flip or Crush sister cars.",
    lux: "Luxury makes (Land Rover, BMW, Mercedes, Audi, Volvo, etc.) move ~35% slower in Halifax (0.65x). Any part with 5 or fewer Canadian comps (n <= 5) gets a 0.78x thin-market check against outlier single listings.",
    brakes: "Canada Flood (200+ listings on Car-Part Canada) steps sell odds down 1 rung; older cars (11–13y = -1 rung, 14y+ = -2 rungs) drop demand; brand-new <=2y cars still under factory warranty apply 0.72x on drivetrain/suspect parts.",
    gate: "Safety Lock on cars <=15 years old (or unknown year): holds Crush or Flip if Photo Coverage <65% or Priced Coverage <70% so you never crush hidden value before inspecting.",
  };

  function stepDown(val, steps) {
    let best = 0;
    for (let i = 1; i < LADDER.length; i++) {
      if (Math.abs(LADDER[i] - val) < Math.abs(LADDER[best] - val)) best = i;
    }
    return LADDER[Math.min(LADDER.length - 1, best + steps)];
  }

  function partSteelTonnes(k) {
    if (k === "engine") return 0.16;
    if (k === "transmission") return 0.08;
    if (k === "rear_diff") return 0.04;
    if (["door_fl", "door_fr", "door_rl", "door_rr", "hood", "lid_gate"].includes(k)) return 0.03;
    if (["fender_lh", "fender_rh", "wheels_set"].includes(k)) return 0.02;
    return 0;
  }

  function getBucketInfo(k, mkt, isGoodDrv) {
    const pk = String(k || "").toLowerCase();
    const b = ECON.buckets;
    const isMech = ECON.setup === "mech";
    if (["headlight_lh", "headlight_rh", "taillight_lh", "taillight_rh", "mirror_lh", "mirror_rh", "wheels_set", "adas_radar"].includes(pk) || /headlight|taillight|tail_light|mirror|wheel|rim|adas/.test(pk))
      return { name: "Fast Front/Mirror/Wheels", base: b.fast, keep: 0.82, hrs: isMech ? 0.5 : 0.25, fast: true };
    if (pk === "engine" || /^engine(_assembly|_longblock|_motor)?$/.test(pk))
      return { name: "Drivetrain (Engine)", base: isGoodDrv ? Math.min(0.75, b.eng + 0.15) : b.eng, keep: 0.80, hrs: isMech ? 5.0 : 2.5, fast: true };
    if (pk === "transmission" || /^trans(mission)?(_assembly)?$/.test(pk))
      return { name: "Drivetrain (Trans)", base: isGoodDrv ? Math.min(0.70, b.trn + 0.10) : b.trn, keep: 0.78, hrs: isMech ? 3.5 : 1.75, fast: true };
    if (pk === "rear_diff" || /transfer_case|rear_diff|front_diff|differential/.test(pk))
      return { name: "Drivetrain (Diff)", base: Math.max(0.15, b.trn - 0.10), keep: 0.80, hrs: isMech ? 2.5 : 1.25, fast: false };
    if (["front_bumper", "rear_bumper", "lid_gate"].includes(pk) || /bumper|lid_gate|liftgate|tailgate|trunk|pickup_bed|hardtop/.test(pk))
      return { name: "Bumper / Liftgate", base: pk.includes("front_bumper") ? b.bmp : Math.max(0.15, b.bmp - 0.05), keep: 0.88, hrs: isMech ? 0.9 : 0.45, fast: false };
    if (["door_fl", "door_fr", "hood", "fender_lh", "fender_rh"].includes(pk) || /hood|fender/.test(pk))
      return { name: "Front Body / Doors", base: b.dor, keep: 0.88, hrs: isMech ? 0.9 : 0.45, fast: false };
    if (["door_rl", "door_rr"].includes(pk) || /door/.test(pk))
      return { name: "Rear Doors", base: Math.max(0.12, b.dor - 0.07), keep: 0.88, hrs: isMech ? 0.9 : 0.45, fast: false };
    if (["ecm", "cluster", "radio_screen"].includes(pk) || /ecm|ecu|pcm|bcm|cluster|radio|infotainment|screen/.test(pk))
      return { name: "Electronics (High Ret)", base: 0.35, keep: 0.68, hrs: isMech ? 0.5 : 0.30, fast: true };
    if (["airbag_driver", "airbag_pass", "airbag_curtain"].includes(pk) || /airbag/.test(pk))
      return { name: "Airbag (OTC Only)", base: b.bag, keep: 0.88, hrs: isMech ? 0.6 : 0.40, fast: false };
    if (pk === "seats_front" && mkt >= 350)
      return { name: "Premium Seats (>= $350)", base: 0.12, keep: 0.88, hrs: isMech ? 0.8 : 0.50, fast: false };
    return { name: "Leave on Shell (0%)", base: 0, keep: 0.85, hrs: isMech ? 0.8 : 0.45, fast: false };
  }

  function init(c) { ctx = c; }

  async function fetchAllRows(table, orderCol = "id") {
    const sb = ctx.sb;
    const all = [];
    const pageSize = 1000;
    for (let from = 0; from < 50000; from += pageSize) {
      const { data, error } = await sb
        .from(table)
        .select("*")
        .order(orderCol, { ascending: true })
        .range(from, from + pageSize - 1);
      if (error) return { data: null, error };
      const batch = data || [];
      all.push(...batch);
      if (batch.length < pageSize) break;
    }
    return { data: all, error: null };
  }

  function matchFamilyBenchmark(partKey, benchByKey, famBenches) {
    const pk = String(partKey || "").toLowerCase();
    if (!pk || !benchByKey.size) return null;
    if (benchByKey.has(pk)) return benchByKey.get(pk);
    if (/^door_/.test(pk) || pk === "door") {
      return benchByKey.get("doors_rest") || famBenches.find(x => /^door/i.test(x.part_key)) || null;
    }
    if (/^(taillight|tail_light|mirror|wheels?|radio)/.test(pk)) {
      return benchByKey.get("boxable_bundle") || null;
    }
    return null;
  }

  // Always returns the clean 100% raw Canadian market median (never reverse-divided!)
  function v2PartMarketAsk(vp) {
    if (vp.market_median_cad != null && Number(vp.market_median_cad) > 0) return Number(vp.market_median_cad);
    const rawRec = vp.recommended_cad != null ? Number(vp.recommended_cad) : null;
    const rawAsg = vp.assigned_cad != null ? Number(vp.assigned_cad) : null;
    const val = (rawRec != null && (rawRec > 0 || rawAsg == null || rawAsg === 0)) ? rawRec : (rawAsg ?? 0);
    return Number.isFinite(val) && val > 0 ? val : 0;
  }

  function sortVerifiedArr(arr) {
    const statusRank = s => (s === "Gone" ? 2 : s === "Not seen" ? 1 : 0);
    arr.sort((a, b) =>
      (statusRank(a.verified_status) - statusRank(b.verified_status)) ||
      (v2PartMarketAsk(b) - v2PartMarketAsk(a)) ||
      String(a.part_key || "").localeCompare(String(b.part_key || ""))
    );
  }

  function parseCarYear(c) {
    const raw = String(c?.decoded?.year || c?.decoded?.year_est || c?.year || "");
    const m = raw.match(/(19|20)\d{2}/);
    return m ? Number(m[0]) : null;
  }

  function isFrontHit(c, v1Rows) {
    const prim = String(c?.damage?.primary || "").toLowerCase();
    if (prim.includes("all over") || prim.includes("rollover")) return true;
    if (v1Rows && v1Rows.length) {
      const byK = new Map(v1Rows.map(r => [r.part_key, r.verified_status]));
      if (byK.get("hood") === "Gone") return true;
      if (byK.get("front_bumper") === "Gone" && (byK.get("fender_lh") === "Gone" || byK.get("fender_rh") === "Gone" || byK.get("rad_support") === "Gone")) return true;
      return false;
    }
    const p = c?.panels || {};
    return p["Hood"]?.grade === "Major damage" || p["Hood"]?.grade === "Missing";
  }

  function recomputeQohRanks() {
    qohRankByCar.clear();
    const cars = ctx?.getCars?.() || [];
    const famDism = new Map();
    for (const c of cars) {
      if (!c.sheet_match?.yard_id) continue;
      if (c.row?.stage === "Sold" || c.row?.stage === "Gone") continue;
      const cv = valuations.get(c.id);
      if (!cv?.family_id) continue;
      const base = evalCarInternal(c, 1);
      if (!base) continue;
      if (base.rawVerdict === "dismantle" || base.rawVerdict === "full") {
        if (!famDism.has(cv.family_id)) famDism.set(cv.family_id, []);
        famDism.get(cv.family_id).push({ score: base.netDismantle, id: c.id });
      }
    }
    for (const list of famDism.values()) {
      list.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
      list.forEach((item, idx) => qohRankByCar.set(item.id, idx + 1));
    }
  }

  async function refresh() {
    families.clear(); benchmarks.clear(); valuations.clear(); verifiedByCar.clear(); byFamilyCars.clear(); qohRankByCar.clear();
    allVerifiedParts = [];
    ready = false;
    if (!ctx?.isEditor()) return;
    const [fRes, bRes, vRes, vpRes, setRes] = await Promise.all([
      fetchAllRows("platform_families", "family_id"),
      fetchAllRows("part_price_benchmarks", "id"),
      fetchAllRows("car_valuations", "car_id"),
      fetchAllRows("car_verified_parts", "id"),
      ctx.sb.from("yard_econ_settings").select("*").eq("id", 1).maybeSingle(),
    ]);
    if (fRes.error || bRes.error || vRes.error) { ready = false; return; }
    if (!setRes.error && setRes.data) {
      const s = setRes.data;
      ECON.mode = s.mode === "yard" ? "yard" : "shop";
      ECON.setup = s.setup === "yard" ? "yard" : "mech";
      ECON.laborRate = Number(s.shop_rate_cad ?? 65);
      ECON.scrapPerTonne = Number(s.scrap_per_tonne_cad ?? 220);
      ECON.slotPerMonth = Number(s.slot_per_month_cad ?? 55);
      ECON.minPartProfit = Number(s.min_part_profit_cad ?? 50);
      ECON.minPartAsk = Number(s.min_part_ask_cad ?? 150);
      ECON.useKeep = Boolean(s.use_keep ?? true);
      ECON.useQoh = Boolean(s.use_qoh ?? true);
      ECON.useLux = Boolean(s.use_lux ?? true);
      ECON.useBrakes = Boolean(s.use_brakes ?? true);
      ECON.useGate = Boolean(s.use_gate ?? true);
      if (s.buckets && typeof s.buckets === "object") {
        ECON.buckets = { ...DEFAULT_BUCKETS, ...s.buckets };
      }
      saveEconLocal();
    }
    ready = true;
    for (const r of fRes.data || []) families.set(r.family_id, r);
    for (const r of bRes.data || []) {
      if (!benchmarks.has(r.family_id)) benchmarks.set(r.family_id, []);
      benchmarks.get(r.family_id).push(r);
    }
    for (const arr of benchmarks.values()) {
      arr.sort((a, b) => Number(b.target_mid_cad || 0) - Number(a.target_mid_cad || 0));
    }
    for (const r of vRes.data || []) {
      valuations.set(r.car_id, r);
      if (r.family_id) {
        if (!byFamilyCars.has(r.family_id)) byFamilyCars.set(r.family_id, []);
        byFamilyCars.get(r.family_id).push(r.car_id);
      }
    }
    if (!vpRes.error && vpRes.data) {
      allVerifiedParts = vpRes.data;
      for (const r of vpRes.data) {
        if (!verifiedByCar.has(r.car_id)) verifiedByCar.set(r.car_id, []);
        verifiedByCar.get(r.car_id).push(r);
      }
      for (const arr of verifiedByCar.values()) sortVerifiedArr(arr);
    }
    recomputeQohRanks();
  }

  function getVerifiedParts(carId) { return verifiedByCar.get(carId) || []; }
  function getAllVerifiedParts() { return allVerifiedParts; }

  function updateVerifiedPartCache(carId, partKey, patch) {
    const arr = verifiedByCar.get(carId);
    if (!arr) return false;
    const row = arr.find(x => x.part_key === partKey);
    if (!row) return false;
    Object.assign(row, patch);
    sortVerifiedArr(arr);
    recomputeQohRanks();
    return true;
  }

  function getCarPartsSummary(c) {
    const id = typeof c === "string" ? c : c?.id;
    const rows = verifiedByCar.get(id) || [];
    if (!rows.length) {
      return {
        audited: false, total: 0,
        likelyGood: 0, notTested: 0, suspect: 0, gone: 0, notSeen: 0,
        available: 0, pulled: 0, sold: 0,
        label: "Not audited yet",
      };
    }
    const invByKey = window.LC?.getCarInventoryMap?.(id) || null;
    let likelyGood = 0, notTested = 0, suspect = 0, gone = 0, notSeen = 0, pulled = 0, sold = 0, available = 0;
    for (const r of rows) {
      const inv = invByKey?.get(r.part_key);
      const pStatus = inv ? (window.LC?.normalizePartStatus?.(inv.part_status) || inv.part_status) : "on_car";
      if (pStatus === "sold") { sold++; pulled++; }
      else if (pStatus === "in_stock" || pStatus === "listed") { pulled++; }
      const st = r.verified_status || "Not seen";
      if (st === "Likely good") likelyGood++;
      else if (st === "Not tested") notTested++;
      else if (st === "Suspect") suspect++;
      else if (st === "Gone") gone++;
      else notSeen++;
      if (pStatus !== "sold" && pStatus !== "scrapped" && st !== "Gone") available++;
    }
    const label = pulled > 0
      ? `${available} available · ${pulled} pulled · ${gone} gone (${rows.length} audited)`
      : `${likelyGood} likely good · ${available} available · ${gone} gone (${rows.length} audited)`;
    return { audited: true, total: rows.length, likelyGood, notTested, suspect, gone, notSeen, available, pulled, sold, label };
  }

  function panelHit(c, partKey, partName) {
    const p = c.panels || {};
    const prim = (c.damage?.primary || "").toLowerCase();
    const g = k => p[k]?.grade || "";
    const s = (partKey + " " + partName).toLowerCase();
    if (prim.includes("stripped") || prim.includes("burn")) return { kind: s.includes("engine") || s.includes("trans") ? "check" : "major", note: "Unit marked Stripped/Burned — verify on lot" };
    if (s.includes("front_bumper") || s.includes("front bumper")) {
      const gr = g("Front bumper");
      if (gr === "Major damage" || gr === "Missing" || prim.includes("front end")) return { kind: "major", note: "Front bumper hit" };
      if (gr === "Minor damage") return { kind: "minor", note: "Front bumper minor damage" };
    }
    if (s.includes("rear_bumper") || s.includes("rear bumper")) {
      const gr = g("Rear bumper");
      if (gr === "Major damage" || gr === "Missing" || prim.includes("rear end")) return { kind: "major", note: "Rear bumper hit" };
    }
    if (s.includes("headlight")) {
      const k = s.includes("lh") || s.includes("left") ? "Left headlight" : "Right headlight";
      const gr = g(k);
      if (gr === "Major damage" || gr === "Missing") return { kind: "major", note: k + " damaged" };
      if (gr === "Minor damage") return { kind: "minor", note: k + " minor — check tabs" };
    }
    if (s.includes("lid_gate") || s.includes("liftgate") || s.includes("trunk") || s.includes("tailgate")) {
      const gr = g("Trunk / tailgate");
      if (gr === "Major damage" || gr === "Missing" || prim.includes("rear end")) return { kind: "major", note: "Rear lid/gate hit" };
    }
    if (s.includes("door")) {
      const k = s.includes("lh") || s.includes("left") ? "Left front door" : "Right front door";
      const gr = g(k);
      if (gr === "Major damage" || gr === "Missing") return { kind: "major", note: k + " hit" };
      if (gr === "Minor damage") return { kind: "minor", note: k + " minor dent" };
    }
    return { kind: "good", note: "" };
  }

  function evalCarInternal(c, forcedQohRank = null) {
    const cv = valuations.get(c.id);
    if (!cv) return null;
    const fam = families.get(cv.family_id) || null;
    const famBenches = benchmarks.get(cv.family_id) || [];
    const benchByKey = new Map(famBenches.map(x => [String(x.part_key || "").toLowerCase(), x]));
    const v1Rows = verifiedByCar.get(c.id) || [];
    const hasV1 = v1Rows.length > 0;
    const sim = { engine: "auto", trans: "auto", title: "unchecked", rust: "unchecked", ...(cv.sim_state || {}) };
    const overrides = cv.pull_overrides || {};
    const carLabel = ymmSafe(c);
    const yr = parseCarYear(c);
    const age = yr ? Math.max(1, 2026 - yr) : 12;
    const lux = LUX_MAKES.has(String(c.decoded?.make || "").toLowerCase());
    const frontHit = isFrontHit(c, v1Rows);
    const isShopMode = ECON.mode === "shop";
    const isMech = ECON.setup === "mech";
    const lr = ECON.laborRate;
    const scrap = ECON.scrapPerTonne;
    const floor = ECON.minPartProfit;
    const minAsk = ECON.minPartAsk;
    const qohRank = forcedQohRank != null ? forcedQohRank : (qohRankByCar.get(c.id) || 1);

    const weight = Number(cv.curb_weight_tonnes || 1.45);
    const depolHrs = isMech ? 1.5 : 1.0;
    const depolCost = Math.round(depolHrs * lr);
    const catRow = v1Rows.find(x => x.part_key === "catalytic_conv");
    const catGone = catRow && catRow.verified_status === "Gone";
    const catNet = catGone ? 0 : Math.max(0, Math.round(140 - (isMech ? 0.5 : 0.35) * lr));
    const scrapWhole = Math.round(weight * scrap + catNet + 20 - depolCost);

    // Coverage stats & Safety Gate
    let photoCov = 100, priceCov = 100, goneBodyCnt = 0, seenBodyCnt = 0;
    if (hasV1) {
      const nonGone = v1Rows.filter(x => x.verified_status !== "Gone" && x.part_key !== "catalytic_conv");
      const seen = nonGone.filter(x => x.verified_status !== "Not seen");
      const pricedSeen = seen.filter(x => v2PartMarketAsk(x) > 0);
      photoCov = Math.round(100 * seen.length / Math.max(1, nonGone.length));
      priceCov = seen.length ? Math.round(100 * pricedSeen.length / seen.length) : 0;
      goneBodyCnt = v1Rows.filter(x => BODY_KEYS.has(x.part_key) && x.verified_status === "Gone").length;
      seenBodyCnt = v1Rows.filter(x => BODY_KEYS.has(x.part_key) && x.verified_status !== "Not seen").length;
    }
    const incomplete = hasV1 && ((yr === null) || (age <= 15 && (photoCov < 65 || priceCov < 70)));

    let grossLo = 0, grossMid = 0, grossHi = 0;
    let qsProfit = 0, qsGrossExp = 0, qsHrs = 0, qsCnt = 0, qsEng = false, qsTrn = false, qsSteelLost = 0;
    let fullProfit = 0, fullGrossExp = 0, fullCnt = 0;
    let blindProfit = 0, blindHrs = 0, blindCnt = 0, blindEng = false, blindTrn = false;
    let totalAskAll = 0;

    const rawSourceList = hasV1
      ? v1Rows.filter(vp => vp.part_key !== "catalytic_conv").map(vp => ({ _v1: true, vp }))
      : famBenches.map(b => ({ _v1: false, b }));

    const parts = rawSourceList.map(entry => {
      let id, pk, pname, cat, pullPrio, st, mkt, lo, hi, cnt, nsNote, oem, fitsModels, crossModel, oemUrl, fitWatch, cpInterchange, condOverride, hit;
      if (entry._v1) {
        const vp = entry.vp;
        const refBench = matchFamilyBenchmark(vp.part_key, benchByKey, famBenches);
        const refFits = Array.isArray(refBench?.fits_models) && refBench.fits_models.length ? refBench.fits_models : null;
        id = vp.id;
        pk = String(vp.part_key || "").toLowerCase();
        pname = vp.part_name || pk;
        cat = vp.category || "";
        pullPrio = vp.pull_priority || "P2";
        st = vp.verified_status || "Not seen";
        mkt = v2PartMarketAsk(vp);
        const rawLo = vp.low_cad != null ? Number(vp.low_cad) : null;
        const rawHi = vp.high_cad != null ? Number(vp.high_cad) : null;
        lo = (rawLo != null && Number.isFinite(rawLo) && rawLo > 0) ? rawLo : Math.round(mkt * 0.78);
        hi = (rawHi != null && Number.isFinite(rawHi) && rawHi > 0) ? Math.max(rawHi, mkt) : Math.round(mkt * 1.22);
        cnt = Number(vp.cp_listings_ca || 0);
        nsNote = vp.cp_ns_local_note || "";
        oem = vp.oem_part_number || "";
        fitsModels = refFits ? [...refFits] : (carLabel ? [carLabel] : []);
        crossModel = fitsModels.length > 1;
        oemUrl = refBench?.oem_catalog_url || "";
        fitWatch = vp.reason || refBench?.fitment_watchout || "";
        cpInterchange = refBench?.cp_interchange_selected || "";
        condOverride = vp.cond_override != null ? Number(vp.cond_override) : null;
        hit = st === "Gone" ? { kind: "major", note: vp.reason || "Gone / Damaged" }
          : st === "Suspect" ? { kind: "minor", note: vp.reason || "Suspect — inspect" }
          : st === "Not seen" ? { kind: "check", note: vp.reason || "Not photographed" }
          : { kind: "good", note: vp.reason || "" };
      } else {
        const b = entry.b;
        id = b.id;
        pk = String(b.part_key || "").toLowerCase();
        pname = b.part_name || pk;
        cat = b.category || "";
        pullPrio = b.pull_priority || "P2";
        hit = panelHit(c, pk, pname);
        st = hit.kind === "major" ? "Gone" : hit.kind === "minor" ? "Suspect" : hit.kind === "check" ? "Not seen" : (/engine|trans/.test(pk) ? "Not tested" : "Likely good");
        mkt = Number(b.target_mid_cad || b.cp_median_cad || 0);
        lo = Number(b.target_low_cad || Math.round(mkt * 0.78));
        hi = Number(b.target_high_cad || Math.round(mkt * 1.22));
        cnt = Number(b.cp_listings_canada || 0);
        nsNote = b.cp_ns_local_note || "";
        oem = b.oem_part_number || "";
        fitsModels = Array.isArray(b.fits_models) && b.fits_models.length ? b.fits_models : (carLabel ? [carLabel] : []);
        crossModel = Boolean(b.cross_model || fitsModels.length > 1);
        oemUrl = b.oem_catalog_url || "";
        fitWatch = b.fitment_watchout || hit.note || "";
        cpInterchange = b.cp_interchange_selected || "";
        condOverride = null;
      }

      // Default 3-tier condition: 100% Good, 75% Untested/Suspect, 0% Gone/Not seen
      // Non-front-hit cars default Engine & Transmission to 100% Working!
      let defCond = 0;
      if (st === "Gone" || st === "Not seen") defCond = 0;
      else if ((pk === "engine" || pk === "transmission") && st === "Not tested") defCond = frontHit ? 0.75 : 1.0;
      else defCond = st === "Likely good" ? 1.0 : 0.75;

      // Apply car-level Engine/Trans simulator override if user explicitly set good/untested/bad
      let simCond = null;
      if (pk === "engine" && sim.engine && sim.engine !== "auto") {
        simCond = sim.engine === "good" ? 1.0 : sim.engine === "bad" ? 0.0 : 0.75;
      } else if (pk === "transmission" && sim.trans && sim.trans !== "auto") {
        simCond = sim.trans === "good" ? 1.0 : sim.trans === "bad" ? 0.0 : 0.75;
      }

      const cond = condOverride != null ? condOverride : (simCond != null ? simCond : defCond);
      const isGoodDrv = (pk === "engine" || pk === "transmission") && cond === 1.0;
      const bInfo = getBucketInfo(pk, mkt, isGoodDrv);
      const isJunk = JUNK_KEYS.has(pk) || (pk === "seats_front" && mkt < 350) || mkt < minAsk || (pk === "wheels_set" && mkt < 140);

      let odds = isJunk ? 0 : bInfo.base;
      const notes = [];
      if ((pk === "engine" || pk === "transmission") && st === "Not tested" && condOverride == null && simCond == null) {
        notes.push(frontHit ? "Front-hit (75%)" : "No front hit (100%)");
      }
      if ((condOverride === 0 || simCond === 0) && st !== "Gone" && st !== "Not seen") notes.push("Excluded (0%)");

      if (odds > 0 && cond > 0) {
        if (ECON.useBrakes) {
          let drops = 0;
          if (cnt >= 200) { drops += 1; notes.push(`Flood (${cnt})`); }
          if (age >= 14) { drops += 2; notes.push(`Age ${age}y (-2)`); }
          else if (age >= 11) { drops += 1; notes.push(`Age ${age}y (-1)`); }
          if (drops) odds = stepDown(odds, drops);
          if (age <= 2 && (pk === "engine" || pk === "transmission" || st === "Suspect")) {
            odds = Math.round(odds * 0.72 * 100) / 100;
            notes.push("Warranty-age");
          }
        }
        if (ECON.useLux) {
          if (lux) { odds = Math.round(odds * 0.65 * 100) / 100; notes.push("Luxury 0.65x"); }
          if (cnt > 0 && cnt <= 5) { odds = Math.round(odds * 0.78 * 100) / 100; notes.push(`Thin n=${cnt}`); }
        }
        if (ECON.useQoh && qohRank > 1) {
          const qm = QOH_MULT[Math.min(qohRank, 5)];
          odds = Math.round(odds * qm * 100) / 100;
          notes.push(`QOH #${qohRank} (${qm}x)`);
        }
      }

      const keep = ECON.useKeep ? bInfo.keep : 1.0;
      const expCash = (cond > 0 && odds > 0 && mkt > 0) ? Math.round(mkt * cond * keep * odds) : 0;
      const upfrontLabor = Math.round((bInfo.hrs + odds * 0.30) * lr);
      const netUpfront = (cond > 0 && odds > 0 && mkt > 0) ? (expCash - upfrontLabor) : 0;
      const boltedLabor = Math.round(odds * (bInfo.hrs + 0.30) * lr);
      const netBolted = (cond > 0 && odds > 0 && mkt > 0) ? (expCash - boltedLabor) : 0;

      if (cond > 0 && mkt > 0) {
        totalAskAll += mkt;
        const bOdds = odds > 0 ? odds : 0.05;
        const bCash = Math.round(mkt * cond * keep * bOdds);
        const bLab = Math.round((bInfo.hrs + bOdds * 0.30) * lr);
        blindProfit += (bCash - bLab);
        blindHrs += bInfo.hrs;
        blindCnt++;
        if (pk === "engine") blindEng = true;
        if (pk === "transmission") blindTrn = true;
      }

      let defSel = false;
      let action = "LEAVE ON SHELL";
      let showLabor = upfrontLabor;
      let showNet = netUpfront;

      if (cond === 0 && (condOverride === 0 || simCond === 0) && st !== "Gone" && st !== "Not seen") {
        action = "EXCLUDED";
      } else if (st === "Gone") {
        action = "GONE";
      } else if (st === "Not seen" && cond === 0) {
        action = "NOT SEEN";
      } else if (mkt <= 0) {
        action = "NO PRICE";
      } else if (isJunk) {
        action = "LEAVE ON SHELL";
      } else if (isShopMode) {
        defSel = netUpfront >= floor;
        action = defSel ? "PULL" : `LEAVE (<$${floor})`;
      } else {
        const qualQuick = netUpfront >= floor && (bInfo.fast || (mkt >= 450 && netUpfront >= 100));
        const qualRow = netBolted >= Math.min(35, floor);
        if (qualQuick) { defSel = true; action = "QUICK PULL"; }
        else if (qualRow) {
          defSel = false;
          action = "ROW BOLTED";
          showLabor = boltedLabor;
          showNet = netBolted;
        } else {
          action = `BELOW $${floor}`;
        }
      }

      const selected = overrides[pk] != null ? Boolean(overrides[pk]) : defSel;
      if (selected && cond > 0 && mkt > 0) {
        grossLo += lo; grossMid += mkt; grossHi += hi;
        qsProfit += netUpfront; qsGrossExp += expCash; qsHrs += bInfo.hrs; qsCnt++;
        qsSteelLost += partSteelTonnes(pk);
        if (pk === "engine") qsEng = true;
        if (pk === "transmission") qsTrn = true;
        if (action !== "PULL" && action !== "QUICK PULL") action = isShopMode ? "PULL (MANUAL)" : "QUICK PULL";
      }
      if (!isShopMode && cond > 0 && mkt > 0 && !isJunk && (selected || netBolted >= Math.min(35, floor))) {
        fullProfit += netBolted;
        fullGrossExp += expCash;
        fullCnt++;
      }

      const grade = cond === 0
        ? (st === "Gone" ? "D (Gone)" : st === "Not seen" ? "Not Seen" : "Excluded (0%)")
        : cond === 1.0 ? "100% Good" : "75% Untested/B";

      const b = {
        id, _v1: entry._v1, part_key: pk, part_name: pname, category: cat, pull_priority: pullPrio,
        verified_status: st, oem_part_number: oem, cp_listings_canada: cnt,
        cp_ns_local_pin_cad: mkt, cp_ns_local_note: nsNote,
        cp_median_cad: mkt, cp_low_cad: lo, cp_high_cad: hi,
        target_low_cad: lo, target_mid_cad: mkt, target_high_cad: hi,
        fits_models: fitsModels, cross_model: crossModel, oem_catalog_url: oemUrl,
        best_channel: /Lighting|Electrical|Interior/i.test(cat) ? "Online / Local" : "Halifax Local",
        demand_est: bInfo.name, cp_interchange_selected: cpInterchange, fitment_watchout: fitWatch,
      };
      return {
        b, lo, mid: mkt, hi, grade, hit, hrs: bInfo.hrs, selected,
        cond, defCond, condOverride, keep, odds, expCash,
        labor: showLabor, net: showNet, netUpfront, netBolted,
        action, notes, bucket: bInfo.name, isJunk,
      };
    });

    const synHrs = isMech ? 1.25 : 0.75;
    const qsSyn = (qsEng && qsTrn) ? Math.round(synHrs * lr) : 0;
    const estPullHrs = Math.max(0, qsHrs - (qsEng && qsTrn ? synHrs : 0));
    const actualHrs = cv.actual_strip_hours != null && Number(cv.actual_strip_hours) > 0 ? Number(cv.actual_strip_hours) : null;
    const effHrs = actualHrs != null ? actualHrs : estPullHrs;
    const laborAdj = actualHrs != null ? Math.round((estPullHrs - actualHrs) * lr) : 0;

    const steelLostT = Math.min(weight * 0.35, qsSteelLost);
    const strippedHulk = Math.round((weight - steelLostT) * scrap);
    const steelLossCad = Math.round(steelLostT * scrap);
    const laborCost = Math.round((effHrs + depolHrs) * lr);
    const netQuick = qsCnt > 0
      ? Math.round(qsProfit + qsSyn + laborAdj + strippedHulk + catNet + 20 - depolCost)
      : scrapWhole;
    const grossBayHr = effHrs > 0 ? Math.round((qsGrossExp - steelLossCad) / effHrs) : 0;
    const netBayHr = effHrs > 0 ? Math.round((netQuick - scrapWhole) / effHrs) : 0;

    const blindSyn = (blindEng && blindTrn) ? Math.round(synHrs * lr) : 0;
    const effBlindHrs = Math.round(Math.max(0, blindHrs - (blindEng && blindTrn ? synHrs : 0)) * 10) / 10;
    const netBlind = blindCnt > 0 ? Math.round(blindProfit + blindSyn + Math.round(weight * 0.65 * scrap) + catNet + 20 - depolCost) : scrapWhole;

    const slot6 = ECON.slotPerMonth * 6;
    const netFull = fullCnt > 0 ? Math.round(fullProfit + Math.round(weight * 0.65 * scrap) + catNet + 20 - depolCost - slot6) : scrapWhole;

    const netDismantle = (!isShopMode && netFull >= netQuick + 450 && netFull >= scrapWhole + 350) ? netFull : netQuick;
    const recMid = Math.round(qsGrossExp);
    const recLo = Math.round(qsGrossExp * 0.80);
    const recHi = Math.round(qsGrossExp * 1.20);

    // Flip-Whole calculation
    const abBlown = (c.airbags?.v === "Deployed");
    const flipOv = cv.flip_override_cad != null && Number(cv.flip_override_cad) > 0 ? Number(cv.flip_override_cad) : 0;
    const flipLo = flipOv > 0 ? Math.round(flipOv * 0.90) : Number(cv.flip_whole_low_cad || 0);
    const flipHi = flipOv > 0 ? Math.round(flipOv * 1.10) : Number(cv.flip_whole_high_cad || 0);
    let flipRep = flipOv > 0 ? 1800 : Number(cv.flip_repair_est_cad || 1800);
    if (sim.rust === "clean") flipRep = Math.max(400, flipRep - 400);
    else if (sim.rust === "needs_work") flipRep += 1200;

    let flipViable = flipHi > 0;
    let flipBlockedBy = "";
    if (flipViable) {
      if (abBlown) { flipViable = false; flipBlockedBy = "Airbags Deployed"; }
      else if (sim.title === "blocked") { flipViable = false; flipBlockedBy = "Lien / Title Blocked"; }
      else if (sim.rust === "rotted") { flipViable = false; flipBlockedBy = "NS Rocker / Subframe Rot"; }
      else if (sim.engine === "bad") { flipViable = false; flipBlockedBy = "Bad Engine (Excluded)"; }
      else if (sim.trans === "bad") { flipViable = false; flipBlockedBy = "Bad Transmission (Excluded)"; }
    }
    const overrun = lux ? 1.55 : 1.25;
    const flipMid = flipViable ? (flipLo + flipHi) / 2 : 0;
    const flipCostTotal = Math.round(flipRep * overrun + 250 + ECON.slotPerMonth * 2);
    const flipNetMid = flipViable ? Math.max(0, Math.round(flipMid * 0.97 - flipCostTotal)) : 0;
    const flipNetRange = flipViable
      ? `${CAD(Math.max(0, flipLo * 0.97 - flipCostTotal))} – ${CAD(Math.max(0, flipHi * 0.97 - flipCostTotal))}`
      : (flipBlockedBy || "Not viable");
    const flipHurdle = Math.round(Math.max(1200, 0.35 * flipRep));
    const missingFlip = (flipHi === 0 && age <= 10 && !abBlown && seenBodyCnt >= 6 && goneBodyCnt <= 1);

    // Decision Ladder (Shop Mode 3-Way vs Yard Mode 4-Way)
    let rawVerdict = "crush", bestPart = scrapWhole;
    if (isShopMode) {
      if ((netQuick - scrapWhole) >= 200 && grossBayHr >= 1.4 * lr) {
        rawVerdict = "dismantle"; bestPart = netQuick;
      }
    } else {
      if (netFull >= netQuick + 450 && netFull >= scrapWhole + 350) {
        rawVerdict = "full"; bestPart = netFull;
      } else if ((netQuick - scrapWhole) >= 200 && grossBayHr >= 1.4 * lr) {
        rawVerdict = "dismantle"; bestPart = netQuick;
      } else if (netFull >= scrapWhole + 350) {
        rawVerdict = "full"; bestPart = netFull;
      }
    }

    const verifiedClean = sim.engine === "good" && sim.trans === "good" && sim.title === "clear" && sim.rust !== "rotted";
    if (flipViable && flipNetMid >= Math.max(bestPart + flipHurdle, scrapWhole + 1200)) {
      rawVerdict = verifiedClean ? "flip" : "test";
    }

    const holdGate = ECON.useGate && incomplete && (rawVerdict === "crush" || rawVerdict === "flip" || rawVerdict === "test");
    const verdict = holdGate ? "hold" : rawVerdict;

    let verdictLabel = "DISMANTLE", verdictReason = "", gaugeDeg = 0, recLivePath = "Dismantle";
    if (verdict === "hold") {
      verdictLabel = "HOLD · FINISH PHOTOS/PRICING";
      gaugeDeg = 0;
      recLivePath = rawVerdict === "crush" ? "Scrap" : "Flip";
      verdictReason = `Safety Gate: Photo coverage ${photoCov}% (min 65%), Priced coverage ${priceCov}% (min 70%)${yr === null ? ", Year missing" : ""}. Inspect before crushing or flipping.`;
    } else if (verdict === "flip" || verdict === "test") {
      verdictLabel = verdict === "flip" ? "FLIP WHOLE (VERIFIED)" : "TEST FIRST → FLIP WHOLE";
      gaugeDeg = verdict === "flip" ? 70 : 48;
      recLivePath = "Flip";
      verdictReason = verdict === "flip"
        ? `Cleared drivetrain & title checks. Flip net (~${CAD(flipNetMid)}) beats dismantle (${CAD(bestPart)}) by +${CAD(flipNetMid - bestPart)}.`
        : `Halifax retail (~${CAD(flipNetMid)} net after ${overrun}x repair buffer) beats dismantle (${CAD(bestPart)}) by +${CAD(flipNetMid - bestPart)} — verify run/shift, rust & lien first.`;
    } else if (verdict === "full") {
      verdictLabel = "FULL PART-OUT (YARD ROW)";
      gaugeDeg = 8;
      recLivePath = "Dismantle";
      verdictReason = `${fullCnt} bolted parts net ${CAD(netFull)} after -${CAD(slot6)} 6-mo yard slot (beats Quick Strip ${CAD(netQuick)} by +${CAD(netFull - netQuick)}).`;
    } else if (verdict === "dismantle") {
      verdictLabel = isShopMode ? "DISMANTLE" : "QUICK STRIP & CRUSH";
      gaugeDeg = -10 + Math.min(1, (netQuick - scrapWhole) / 4000) * 26;
      recLivePath = "Dismantle";
      verdictReason = `${qsCnt} profitable pulls earn ${CAD(grossBayHr)}/hr gross (+${CAD(netBayHr)}/hr above $${lr}/hr) in ${effHrs.toFixed(1)}h, beating Crush (${CAD(scrapWhole)}) by +${CAD(netQuick - scrapWhole)}.`;
    } else {
      verdictLabel = "CRUSH NOW";
      gaugeDeg = -68;
      recLivePath = "Scrap";
      verdictReason = qsCnt > 0
        ? `Only ${qsCnt} part${qsCnt === 1 ? "" : "s"} clear $${floor} profit (${CAD(netQuick)} vs ${CAD(scrapWhole)} Crush, ${CAD(grossBayHr)}/hr gross) — grab cat/battery & crush to save bay hours.`
        : `Zero parts beat upfront pull labor + $${floor} floor — grab cat/battery & crush whole for ${CAD(scrapWhole)} instant cash.`;
    }

    const bestCash = (verdict === "flip" || verdict === "test") ? flipNetMid : (verdict === "full" ? netFull : Math.max(scrapWhole, netQuick));
    const acqCost = Number(cv.acquisition_cost_cad || 0);
    const netProfitAfterAcq = bestCash - acqCost;
    const roiPct = acqCost > 0 ? Math.round(100 * netProfitAfterAcq / acqCost) : null;
    const siblings = (byFamilyCars.get(cv.family_id) || []).filter(id => id !== c.id);

    const engRow = parts.find(p => p.b.part_key === "engine");
    const trnRow = parts.find(p => p.b.part_key === "transmission");

    return {
      cv, fam, sim, parts, siblings, reuseCount: (byFamilyCars.get(cv.family_id) || []).length || 1,
      hasV1, isShopMode, frontHit, lux, yr, age, qohRank,
      photoCov, priceCov, incomplete, holdGate, missingFlip, abBlown,
      weight, scrapWhole, strippedHulk, depolHrs, depolCost, catNet, laborCost,
      grossLo, grossMid, grossHi, totalAskAll,
      selHrs: Math.round(effHrs * 10) / 10, estPullHrs: Math.round(estPullHrs * 10) / 10, actualHrs,
      selCount: qsCnt, fullCount: fullCnt,
      recLo, recMid, recHi, netQuick, netFull, netDismantle, grossBayHr, netBayHr,
      netBlind, blindCnt, effBlindHrs, slot6,
      flipViable, flipNetMid, flipNetRange, flipBlockedBy, flipOv, flipHurdle, overrun,
      verdict, rawVerdict, verdictLabel, verdictReason, gaugeDeg, bestCash, recLivePath,
      acqCost, netProfitAfterAcq, roiPct,
      engCond: engRow ? engRow.cond : 0, trnCond: trnRow ? trnRow.cond : 0,
    };
  }

  function evalCar(c) { return evalCarInternal(c, null); }

  function gaugeSVG(deg, verdict) {
    const rad = (deg - 90) * Math.PI / 180, cx = 160, cy = 152;
    const nx = cx + Math.cos(rad) * 86, ny = cy + Math.sin(rad) * 86;
    const col = verdict === "flip" ? "#1f4e8c" : (verdict === "test" || verdict === "hold") ? "#9a5b00" : verdict === "crush" ? "#b3261e" : "#23753a";
    return `<svg class="val-gauge" viewBox="0 0 320 178" role="img" aria-label="Decision gauge">
      <path d="M 46 152 A 114 114 0 0 1 95 58" fill="none" stroke="#e9a39b" stroke-width="22"/>
      <path d="M 97 56 A 114 114 0 0 1 223 56" fill="none" stroke="#85cba0" stroke-width="22"/>
      <path d="M 225 58 A 114 114 0 0 1 274 152" fill="none" stroke="#8fb8e8" stroke-width="22"/>
      <text x="34" y="172" font-size="11" font-weight="700" fill="#b3261e" text-anchor="middle">CRUSH</text>
      <text x="160" y="22" font-size="11" font-weight="700" fill="#23753a" text-anchor="middle">DISMANTLE</text>
      <text x="282" y="172" font-size="11" font-weight="700" fill="#1f4e8c" text-anchor="middle">FLIP WHOLE</text>
      <path d="M 70 152 A 90 90 0 0 1 250 152" fill="none" stroke="#e4e2dc" stroke-width="1.5" stroke-dasharray="3 4"/>
      <line x1="${cx}" y1="${cy}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}" stroke="${col}" stroke-width="5" stroke-linecap="round"/>
      <circle cx="${cx}" cy="${cy}" r="9" fill="#17171a"/><circle cx="${cx}" cy="${cy}" r="4" fill="#fff"/>
    </svg>`;
  }

  function barHTML(low, mid, high, pin, label, badge) {
    const maxV = Math.max(high, pin || 0, 1);
    const pct = v => Math.max(2, Math.min(98, v / maxV * 100));
    const l = pct(low), w = Math.max(6, pct(high) - l), p = pct(pin ?? mid);
    return `<div class="val-barbox">
      <div class="val-barhdr"><span>Car-Part.com Canada ${badge}</span><b>${CAD(low)} – ${CAD(high)}</b></div>
      <div class="val-rtrack"><div class="val-rspan" style="left:${l}%;width:${w}%"></div><div class="val-rpin" style="left:${p}%" title="100% Market Ask: ${CAD(pin ?? mid)}"></div></div>
      <div class="val-barfoot">${label}</div>
    </div>`;
  }

  function buildSignals(c, e) {
    const out = [], seen = new Set();
    const push = (kind, text) => {
      const safeKind = /^(up|dn|fl)$/.test(kind) ? kind : "fl";
      const k = text.toLowerCase().slice(0, 48);
      if (text && !seen.has(k)) { seen.add(k); out.push({ kind: safeKind, text }); }
    };
    if (e.missingFlip) push("fl", "PRICE-FLIP!: Straight late-model body with $0 Flip retail in DB — enter a Halifax retail comp to test Flip vs. Dismantle before pulling parts.");
    if (e.holdGate) push("fl", `Safety Gate active: Photo coverage ${e.photoCov}% / Priced coverage ${e.priceCov}% — finish inspecting before crushing.`);
    if (e.qohRank > 1 && ECON.useQoh) push("dn", `Own-Lot Duplicate #${e.qohRank} (${QOH_MULT[Math.min(e.qohRank, 5)]}x QOH brake): you already have cleaner sister unit(s) being dismantled in this family.`);
    if (e.lux && ECON.useLux) push("fl", "Luxury make (0.65x Halifax velocity brake & 1.55x repair overrun buffer).");
    if (e.frontHit) push("dn", "Front-end hit detected: Engine & Transmission start at 75% Untested — verify or click 0% Exclude if cracked.");
    else push("up", "No front-end hit: Engine & Transmission default to 100% Working at intake — do a quick key-turn/dipstick check before pulling.");
    for (const a of (e.cv.audit_catches || [])) push(a.kind || "fl", a.text);
    let topCnt = 0;
    for (const item of [...e.parts].sort((a, b) => b.net - a.net)) {
      if (topCnt < 2 && item.selected && item.net >= 120) {
        push("up", `Top Pull: ${item.b.part_name} asks ${CAD(item.mid)} (100% market) → ${CAD(item.expCash)} est. cash (${Math.round(item.odds*100)}% odds) → +${CAD(item.net)} net profit.`);
        topCnt++;
      }
    }
    return out.slice(0, 7);
  }

  function buildAd(c, item) {
    const b = item.b;
    const rawOem = typeof b.oem_part_number === "string" ? b.oem_part_number : "";
    const oem = (rawOem || "Verify stamped OEM #").trim();
    const fits = (b.fits_models && b.fits_models.length ? b.fits_models : [ymmSafe(c)]).join(", ");
    const shortN = b.part_name.replace(/\s*\([^)]*\)/g, "").trim();
    // Post/Ask Price is ALWAYS 100% market median (never multiplied by sell odds!)
    const title = `OEM ${shortN} (${oem}) — Fits ${fits} | Halifax NS`;
    const body = [
      `Price: ${CAD(item.mid)} CAD (OEM Used — 100% Market Ask)`,
      `OEM Part # / Code: ${oem}`,
      `Pulled from: ${ymmSafe(c)} (${c.odometer_km ? c.odometer_km.toLocaleString("en-CA") + " km" : "km unverified"})`,
      `Compatible Vehicles: ${fits}`,
      `Condition: ${item.grade}${b.cp_interchange_selected ? " — " + b.cp_interchange_selected : ""}`,
      /Online|Boxable/i.test(b.best_channel) ? "Local pickup in Halifax/Dartmouth NS or Canada-wide shipping available." : "Local pickup in Halifax/Dartmouth NS (Maritime commercial delivery available).",
      "Note: Please match your stamped OEM part number before purchasing. Buyer is responsible for final fitment."
    ].join("\n");
    const rawCat = typeof b.oem_catalog_url === "string" && /^https?:\/\//i.test(b.oem_catalog_url.trim()) ? b.oem_catalog_url.trim() : "";
    const catBase = rawCat || "https://www.google.com/search?q=";
    return { oem, title, body, catUrl: catBase + encodeURIComponent(oem.split(" ")[0]) };
  }

  const ymmSafe = c => [c.decoded?.year || c.decoded?.year_est, c.decoded?.make, c.decoded?.model].filter(Boolean).join(" ");

  function chips(c) {
    if (!ctx?.isEditor() || !ready) return "";
    const e = evalCar(c); if (!e) return "";
    const cls = e.verdict === "flip" ? "info" : (e.verdict === "test" || e.verdict === "hold") ? "warn" : e.verdict === "crush" ? "bad" : "good";
    const lbl = e.verdict === "hold" ? `HOLD (${e.photoCov}% img)` : e.verdict === "flip" ? `Flip ${CAD(e.flipNetMid)}` : e.verdict === "test" ? `Test→Flip ${CAD(e.flipNetMid)}` : e.verdict === "crush" ? `Crush ${CAD(e.scrapWhole)}` : `Dismantle ${CAD(e.netDismantle)}`;
    return `<span class="chip ${cls}" title="Halifax CAD Valuation V2">${lbl}</span>`
      + (e.missingFlip ? `<span class="chip warn" title="Straight late-model body with $0 Flip price">PRICE-FLIP!</span>` : "")
      + (e.qohRank > 1 ? `<span class="chip">QOH #${e.qohRank}</span>` : e.reuseCount > 1 ? `<span class="chip">Dup ×${e.reuseCount}</span>` : "");
  }

  function carBaseHay(c, fam) {
    return [c.id, ymmSafe(c), c.vin?.v, c.plate, c.decoded?.trim, c.spec?.engine_code, c.spec?.transmission_code, c.colour, c.yard_spot, fam?.label].filter(Boolean).join(" ").toLowerCase();
  }

  function getCarSearchParts(c) {
    const cv = valuations.get(c.id);
    const famBenches = cv ? (benchmarks.get(cv.family_id) || []) : [];
    const v1Rows = verifiedByCar.get(c.id) || [];
    if (v1Rows.length > 0) {
      const benchByKey = new Map(famBenches.map(x => [String(x.part_key || "").toLowerCase(), x]));
      return v1Rows.filter(vp => vp.verified_status !== "Gone").map(vp => {
        const ref = matchFamilyBenchmark(vp.part_key, benchByKey, famBenches);
        const fits = Array.isArray(ref?.fits_models) && ref.fits_models.length ? ref.fits_models : [];
        return {
          part_name: vp.part_name || "", part_key: vp.part_key || "", category: vp.category || "",
          oem_part_number: vp.oem_part_number || "", fits_models: fits, cp_ns_local_note: vp.cp_ns_local_note || "",
          status: vp.verified_status || "", price: v2PartMarketAsk(vp),
        };
      });
    }
    return famBenches.map(b => ({
      part_name: b.part_name || "", part_key: b.part_key || "", category: b.category || "",
      oem_part_number: b.oem_part_number || "", fits_models: Array.isArray(b.fits_models) ? b.fits_models : [],
      cp_ns_local_note: b.cp_ns_local_note || "", status: "", price: Number(b.target_mid_cad || 0) || 0,
    }));
  }

  function searchHit(c, q) {
    if (!q || !ctx?.isEditor() || !ready) return false;
    const tokens = String(q).trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return false;
    const cv = valuations.get(c.id);
    const fam = cv ? families.get(cv.family_id) : null;
    const baseHay = carBaseHay(c, fam);
    if (tokens.every(t => baseHay.includes(t))) return true;
    for (const p of getCarSearchParts(c)) {
      const combined = baseHay + " " + [p.part_name, p.part_key, p.category, p.oem_part_number, (p.fits_models || []).join(" "), p.cp_ns_local_note].filter(Boolean).join(" ").toLowerCase();
      if (tokens.every(t => combined.includes(t))) return true;
    }
    return false;
  }

  function findCrossMatches(c, q) {
    if (!q || !ctx?.isEditor() || !ready) return [];
    const tokens = String(q).trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return [];
    const e = evalCar(c);
    if (!e) return [];
    const baseHay = carBaseHay(c, e.fam);
    const nonBaseTokens = tokens.filter(t => !baseHay.includes(t));
    if (!nonBaseTokens.length) return [];
    const hits = [];
    for (const item of e.parts) {
      if (item.b.verified_status === "Gone" || item.hit.kind === "major") continue;
      const combined = baseHay + " " + [item.b.part_name, item.b.part_key, item.b.category, item.b.oem_part_number, (item.b.fits_models || []).join(" "), item.b.cp_ns_local_note].filter(Boolean).join(" ").toLowerCase();
      if (!tokens.every(t => combined.includes(t))) continue;
      const fitMatch = (item.b.fits_models || []).find(f => nonBaseTokens.some(t => String(f).toLowerCase().includes(t))) || "";
      const oemMatch = nonBaseTokens.some(t => String(item.b.oem_part_number || "").toLowerCase().includes(t)) ? String(item.b.oem_part_number || "") : "";
      hits.push({ part: String(item.b.part_name || "").split("(")[0].trim(), fit: fitMatch || oemMatch || "", price: item.mid, status: item.b.verified_status || item.grade || "" });
    }
    hits.sort((a, b) => (b.price - a.price) || a.part.localeCompare(b.part));
    return hits.slice(0, 4);
  }

  function match(c) {
    if (!ctx?.isEditor() || !ready) return true;
    const e = evalCar(c);
    if (verdictFilter !== "all") {
      if (!e) return false;
      if (verdictFilter === "flip" && e.verdict !== "flip" && e.verdict !== "test") return false;
      if (verdictFilter === "dismantle" && e.verdict !== "dismantle" && e.verdict !== "full") return false;
      if (verdictFilter === "crush" && e.verdict !== "crush") return false;
      if (verdictFilter === "hold" && e.verdict !== "hold") return false;
    }
    if (tierFilter !== "all") {
      if (!e) return false;
      if (tierFilter === "dup" && e.reuseCount < 2) return false;
      if (tierFilter === "priceflip" && !e.missingFlip) return false;
      if (["A", "B", "C"].includes(tierFilter) && (e.fam?.tier || "") !== tierFilter) return false;
    }
    return true;
  }

  function resetFilters() { verdictFilter = "all"; tierFilter = "all"; }
  function hasActiveFilter() { return verdictFilter !== "all" || tierFilter !== "all"; }

  function sortScore(c, mode = "val") {
    if (!ctx?.isEditor() || !ready) return -1;
    const e = evalCar(c);
    if (!e) return -1;
    if (mode === "part") return e.netDismantle;
    if (mode === "reuse") return e.reuseCount * 100000 + e.bestCash;
    return e.bestCash;
  }

  function renderTable(list, pick, PATHS, STAGES) {
    if (!ctx?.isEditor() || !ready) return "";
    const esc = ctx.esc;
    const rows = [...list];
    const rankPath = e => !e ? 9 : (e.verdict === "flip" ? 0 : e.verdict === "test" ? 1 : (e.verdict === "dismantle" || e.verdict === "full") ? 2 : e.verdict === "hold" ? 3 : 4);
    rows.sort((a, b) => {
      const ea = evalCar(a), eb = evalCar(b);
      let d = 0;
      if (tSort.col === "best") d = (ea?.bestCash ?? -1) - (eb?.bestCash ?? -1);
      else if (tSort.col === "part") d = (ea?.netDismantle ?? -1) - (eb?.netDismantle ?? -1);
      else if (tSort.col === "flip") d = (ea?.flipViable ? ea.flipNetMid : -1) - (eb?.flipViable ? eb.flipNetMid : -1);
      else if (tSort.col === "scrap") d = (ea?.scrapWhole ?? -1) - (eb?.scrapWhole ?? -1);
      else if (tSort.col === "rec") d = rankPath(eb) - rankPath(ea);
      else if (tSort.col === "dup") d = (ea?.reuseCount ?? 0) - (eb?.reuseCount ?? 0);
      else if (tSort.col === "car") d = ymmSafe(a).localeCompare(ymmSafe(b));
      return d * tSort.dir || ((eb?.bestCash ?? -1) - (ea?.bestCash ?? -1));
    });
    const th = (col, lbl, num) => `<th class="${num ? "num" : ""}" aria-sort="${tSort.col === col ? (tSort.dir > 0 ? "ascending" : "descending") : "none"}"><button type="button" data-vtsort="${col}">${lbl}</button></th>`;
    return `<div class="twrap"><table class="inv val-tbl">
      <thead><tr>
        <th></th>
        ${th("car", "Unit &amp; Vehicle")}
        <th>Tier / Damage</th>
        ${th("rec", "V2 Recommended Path")}
        ${th("scrap", "Crush Floor", true)}
        ${th("part", "Dismantle Net", true)}
        ${th("flip", "Flip Whole Net", true)}
        ${th("dup", "QOH / Dup")}
        <th>Stage</th>
        <th>Your Decision</th>
      </tr></thead>
      <tbody>${rows.map(c => {
        const e = evalCar(c);
        const h = ctx.hero(c);
        const imgSrc = h ? ctx.img(h, "thumb") : "";
        const prim = c.damage?.primary || "None visible";
        const cls = !e ? "" : e.verdict === "flip" ? "info" : (e.verdict === "test" || e.verdict === "hold") ? "warn" : e.verdict === "crush" ? "bad" : "good";
        const recTxt = !e ? "Unpriced" : e.verdict === "hold" ? "HOLD · Inspect" : e.verdict === "test" ? "Test → Flip" : e.verdict === "flip" ? "Flip Whole" : e.verdict === "crush" ? "Crush Now" : e.verdict === "full" ? "Full Part-Out" : "Dismantle";
        const isOwned = Boolean(c.sheet_match?.yard_id);
        const lcSt = isOwned && window.LC?.ready ? window.LC.getStageInfo?.(c.id) : null;
        const stageCell = lcSt
          ? `<span class="lc-sbadge st-${esc(lcSt.id || "in_yard")}">${esc(lcSt.short || lcSt.label || "In Yard")}</span>`
          : `<span class="chip">${esc(c.row?.stage || "In yard")}</span>`;
        return `<tr data-id="${esc(c.id)}">
          <td class="tp">${imgSrc ? `<img loading="lazy" src="${imgSrc}" alt="">` : `<div class="val-tnoph">No img</div>`}</td>
          <td>
            <button type="button" class="tid">${esc(c.id)} · ${esc(ymmSafe(c))}</button>
            <small>${esc([c.decoded?.trim, c.spec?.engine_code, c.spec?.transmission_code].filter(Boolean).join(" · "))}</small>
            <small class="mono" style="color:var(--faint)">${esc(c.vin?.v || "VIN not read")}</small>
          </td>
          <td>${e ? `<span class="chip">Tier ${esc(e.fam?.tier || "A")}</span>` : `<span class="chip">Out-Sheet</span>`}<small style="margin-top:3px">${esc(prim)}</small></td>
          <td><span class="chip ${cls}">${esc(recTxt)}</span>${e?.missingFlip ? `<small style="color:var(--warn);font-weight:700;margin-top:2px">⚠ PRICE-FLIP!</small>` : ""}</td>
          <td class="num">${e ? CAD(e.scrapWhole) : "<span style='color:var(--faint)'>—</span>"}</td>
          <td class="num" style="color:var(--good)">${e ? `<b>${CAD(e.netDismantle)}</b><small>${e.selCount}p · ${e.selHrs}h · ${CAD(e.grossBayHr)}/h</small>` : "<span style='color:var(--faint)'>—</span>"}</td>
          <td class="num" style="color:${e?.flipViable ? "var(--info)" : "var(--faint)"}">${e?.flipViable ? `<b>${CAD(e.flipNetMid)}</b>` : "N/A"}</td>
          <td>${e ? `<span class="chip ${e.qohRank > 1 ? "warn" : e.reuseCount > 1 ? "info" : ""}">${e.qohRank > 1 ? `QOH #${e.qohRank}` : e.reuseCount > 1 ? `Dup ×${e.reuseCount}` : "Unique"}</span>` : "—"}</td>
          <td>${stageCell}</td>
          <td class="val-dec"><div class="val-decrow">${pick("tPath", PATHS, c.row.path, true)}${window.LIVE?.menuBtn?.(c) || ""}</div></td>
        </tr>`;
      }).join("")}</tbody>
    </table></div>`;
  }

  function handleTableSort(col) {
    tSort = { col, dir: tSort.col === col ? -tSort.dir : (col === "car" ? 1 : -1) };
    ctx.render();
  }

  function card(c) {
    if (!ctx?.isEditor() || !ready) return "";
    const e = evalCar(c);
    if (!e) return "";
    const esc = ctx.esc;
    const h = ctx.hero(c);
    const maxScale = Math.max(e.scrapWhole, e.netDismantle, e.flipViable ? e.flipNetMid : 0, 3000);
    const topParts = [...e.parts].filter(x => x.selected && x.mid > 0).sort((a, b) => b.net - a.net).slice(0, 3);
    const q = (document.getElementById("q")?.value || "").trim().toLowerCase();
    const xHits = findCrossMatches(c, q);
    const prim = c.damage?.primary || "None visible";
    const isClean = /None visible|Minor Dents/i.test(prim);
    const ab = c.airbags?.v || "Not seen";
    const bagsOk = ab === "Not deployed", bagsBlown = ab === "Deployed";
    const tier = e.fam?.tier || "A";
    const imgSrc = h ? ctx.img(h, "thumb") : "";
    const specTxt = [c.spec?.engine_code || c.decoded?.engine, c.spec?.transmission_code, c.decoded?.drive].filter(Boolean).join(" · ");
    const isOwned = Boolean(c.sheet_match?.yard_id);
    const lcSt = isOwned && window.LC?.ready ? window.LC.getStageInfo?.(c.id) : null;
    const stageBadge = lcSt
      ? `<span class="lc-sbadge st-${esc(lcSt.id || "in_yard")}">${esc(lcSt.short || lcSt.label || "In Yard")}</span>`
      : (c.row?.stage && c.row.stage !== "In yard" ? `<span class="chip info">${esc(c.row.stage)}</span>` : "");
    const badgeCls = e.verdict === "hold" ? "test" : e.verdict === "full" ? "dismantle" : e.verdict;

    return `<article class="card val-card" data-id="${esc(c.id)}" tabindex="0" role="button" aria-label="${esc(ymmSafe(c))}">
      <div class="val-ph">
        ${imgSrc ? `<img loading="lazy" decoding="async" src="${imgSrc}" alt="${esc(ymmSafe(c))}">` : `<div class="val-noph">No lot photos yet (${esc(c.id)})</div>`}
        <div class="val-phgrad"></div>
        <span class="val-cbadge ${badgeCls}">${esc(e.verdictLabel)}</span>
        <span class="val-creuse">${e.qohRank > 1 ? `QOH #${e.qohRank} (${QOH_MULT[Math.min(e.qohRank,5)]}x)` : e.reuseCount > 1 ? `Dup Family · ${e.reuseCount} cars` : `Tier ${esc(tier)} · ${e.selCount} pulls`}</span>
        <div class="val-phfoot">
          <div>
            <div class="val-phtitle">${esc(ymmSafe(c))}</div>
            <div class="val-phsub">${esc(c.id)}${c.decoded?.trim ? " · " + esc(c.decoded.trim) : ""}${c.colour ? " · " + esc(c.colour) : ""}</div>
          </div>
          <span class="val-phcnt">${c.photos.length} photo${c.photos.length === 1 ? "" : "s"}</span>
        </div>
      </div>

      <div class="val-cb">
        <div class="val-cmeta">
          <div class="val-cspec">${esc(specTxt || "See specs")}</div>
          <div class="val-cvin">${esc(c.vin?.v || "VIN not read")}${c.plate ? " · Plate " + esc(c.plate) : ""}</div>
          <div class="val-csub">${c.odometer_km ? `<b>${c.odometer_km.toLocaleString("en-CA")} km</b>` : "Odo unknown"} · ${esc(prim)}</div>
          <div class="val-cmini">${ctx.diagram(c.panels, 52)}</div>
        </div>

        <div class="val-cchips">
          ${stageBadge}
          ${c.row?.path ? `<span class="chip path">Set: ${esc(c.row.path)}</span>` : ""}
          ${e.missingFlip ? `<span class="chip warn">⚠ PRICE-FLIP!</span>` : ""}
          <span class="chip ${isClean ? "good" : "bad"}">${esc(prim)}</span>
          <span class="chip ${bagsOk ? "good" : bagsBlown ? "bad" : ""}">${bagsOk ? "Airbags intact" : bagsBlown ? "Airbags deployed" : "Bags: " + esc(ab)}</span>
          ${e.lux ? `<span class="chip warn">Luxury</span>` : `<span class="chip info">Tier ${esc(tier)}</span>`}
          ${c.yard_spot ? `<span class="chip">Spot ${esc(c.yard_spot)}</span>` : ""}
        </div>

        ${xHits.length ? (() => {
          const isCross = xHits.every(x => Boolean(x.fit));
          return `<div class="val-xmatch"><b>${isCross ? "Cross-Model Match" : "Matched Parts"} for “${esc(q)}”:</b> ${xHits.map(x => {
            const pTxt = x.price > 0 ? CAD(x.price) : "Verify";
            const meta = x.fit ? `${esc(x.fit)} · ${pTxt}` : (x.status && x.status !== "Likely good" ? `${pTxt} · ${esc(x.status)}` : pTxt);
            return `${esc(x.part)} (${meta})`;
          }).join(" · ")}</div>`;
        })() : ""}

        <div class="val-ccash">
          <div class="val-cchead">
            <span>${e.verdict === "flip" || e.verdict === "test" ? "Est. Flip Net (If Clean)" : e.verdict === "crush" ? "Crush Now (Week-1 Cash)" : e.verdict === "hold" ? "Safety Gate Hold" : `Dismantle Net (${e.selCount}p · ${e.selHrs}h · ${CAD(e.grossBayHr)}/h)`}</span>
            <b>${CAD(e.bestCash)} <small>CAD</small></b>
          </div>
          <div class="val-cmp3">
            <div><span class="cl">Crush Now</span><div class="ct"><i class="scrap" style="width:${Math.max(5, e.scrapWhole/maxScale*100)}%"></i></div><span class="cv">${CAD(e.scrapWhole)}</span></div>
            <div><span class="cl">Dismantle</span><div class="ct"><i class="part" style="width:${Math.max(5, e.netDismantle/maxScale*100)}%"></i></div><span class="cv" style="color:var(--good)">${CAD(e.netDismantle)}</span></div>
            <div><span class="cl">Flip Whole</span><div class="ct"><i class="flip" style="width:${e.flipViable ? Math.max(5, e.flipNetMid/maxScale*100) : 0}%"></i></div><span class="cv" style="color:${e.flipViable ? "var(--info)" : "var(--faint)"}">${e.flipViable ? CAD(e.flipNetMid) : "N/A"}</span></div>
          </div>
          <div class="val-top3">
            ${topParts.length ? topParts.map(x => `<span>${esc(x.b.part_name.split("(")[0].trim())} <b>${CAD(x.mid)}</b></span>`).join("") : `<span>Crush whole / verify on lot</span>`}
          </div>
        </div>

        <div class="val-ccta">
          <span>Pull-list Ask: ${CAD(e.grossMid)} · Est. Net: ${CAD(e.netDismantle)}${e.acqCost > 0 ? ` · ROI ${e.roiPct}%` : ""}</span>
          <span>V2 Gauge &amp; Pull List &rarr;</span>
        </div>
      </div>
      ${window.LIVE?.cardBar?.(c) || ""}
    </article>`;
  }

  function econControlsHTML(prefix) {
    const isShop = ECON.mode === "shop";
    const isMech = ECON.setup === "mech";
    return `
      <div class="val-econ v2">
        <div class="val-erow">
          <div class="seg2" role="group" aria-label="Operating Mode">
            <button type="button" data-vemode="shop" aria-pressed="${isShop}" title="Excel's Towing mechanic shop: 1 lift visit, pull profitable parts, crush bare shell ($0 yard slot rent).">Shop Mode (3-Way)</button>
            <button type="button" data-vemode="yard" aria-pressed="${!isShop}" title="Future licensed salvage yard: adds 4th path (6-mo yard row leaving bolted panels on car until sold).">Yard Mode (4-Way)</button>
          </div>
          <div class="seg2" role="group" aria-label="Teardown Setup">
            <button type="button" data-vesetup="mech" aria-pressed="${isMech}" title="2-post mechanic lift: ~5h engine / 3.5h trans">Mechanic Lift</button>
            <button type="button" data-vesetup="yard" aria-pressed="${!isMech}" title="Pro salvage bay w/ forklift: ~2.5h engine / 1.75h trans">Salvage Bay</button>
          </div>
          <label>Bay Rate <input id="${prefix}Lab" type="range" min="25" max="125" step="5" value="${ECON.laborRate}"> <b>$${ECON.laborRate}/hr</b></label>
          <label>Scrap <input id="${prefix}Scr" type="range" min="160" max="350" step="10" value="${ECON.scrapPerTonne}"> <b>$${ECON.scrapPerTonne}/t</b></label>
          <label>Min Profit/Part <input id="${prefix}Flr" type="range" min="0" max="120" step="10" value="${ECON.minPartProfit}"> <b>$${ECON.minPartProfit}</b></label>
          ${!isShop ? `<label>Yard Slot <input id="${prefix}Slt" type="range" min="0" max="100" step="5" value="${ECON.slotPerMonth}"> <b>$${ECON.slotPerMonth}/mo</b></label>` : ""}
          <button type="button" class="ib" id="${prefix}Reset" style="height:28px;font-size:12px;padding:0 10px">Reset V2</button>
        </div>
        <div class="val-brakes">
          <label title="${BRAKE_TIPS.keep}"><input type="checkbox" data-vebrake="useKeep" ${ECON.useKeep ? "checked" : ""}> Returns &amp; Fees (Keep 68–88%)</label>
          <label title="${BRAKE_TIPS.qoh}"><input type="checkbox" data-vebrake="useQoh" ${ECON.useQoh ? "checked" : ""}> Own-Lot Dup (QOH)</label>
          <label title="${BRAKE_TIPS.lux}"><input type="checkbox" data-vebrake="useLux" ${ECON.useLux ? "checked" : ""}> Luxury &amp; Thin (n&le;5)</label>
          <label title="${BRAKE_TIPS.brakes}"><input type="checkbox" data-vebrake="useBrakes" ${ECON.useBrakes ? "checked" : ""}> CA Flood (&ge;200) &amp; Age</label>
          <label title="${BRAKE_TIPS.gate}"><input type="checkbox" data-vebrake="useGate" ${ECON.useGate ? "checked" : ""}> Safety Gate (&lt;65% img)</label>
        </div>
      </div>
    `;
  }

  function wireEconControls(root, prefix, onChange) {
    root.querySelectorAll("[data-vemode]").forEach(b => b.onclick = () => {
      ECON.mode = b.dataset.vemode;
      recomputeQohRanks(); saveEconRemote(); onChange();
    });
    root.querySelectorAll("[data-vesetup]").forEach(b => b.onclick = () => {
      ECON.setup = b.dataset.vesetup;
      recomputeQohRanks(); saveEconRemote(); onChange();
    });
    root.querySelectorAll("[data-vebrake]").forEach(cb => cb.onchange = () => {
      ECON[cb.dataset.vebrake] = cb.checked;
      recomputeQohRanks(); saveEconRemote(); onChange();
    });
    const wire = (id, fn, fmt) => {
      const el = root.querySelector("#" + id);
      if (!el) return;
      el.oninput = ev => { const v = +ev.target.value; fn(v); const b = el.nextElementSibling; if (b) b.textContent = fmt(v); };
      el.onchange = () => { recomputeQohRanks(); saveEconRemote(); onChange(); };
    };
    wire(prefix + "Lab", v => ECON.laborRate = v, v => "$" + v + "/hr");
    wire(prefix + "Scr", v => ECON.scrapPerTonne = v, v => "$" + v + "/t");
    wire(prefix + "Flr", v => ECON.minPartProfit = v, v => "$" + v);
    wire(prefix + "Slt", v => ECON.slotPerMonth = v, v => "$" + v + "/mo");
    const rst = root.querySelector("#" + prefix + "Reset");
    if (rst) rst.onclick = () => {
      Object.assign(ECON, DEFAULT_ECON, { buckets: { ...DEFAULT_BUCKETS } });
      recomputeQohRanks(); saveEconRemote(); onChange();
    };
  }

  function renderHeader() {
    const on = Boolean(ctx?.isEditor() && ready);
    document.body.classList.toggle("has-val", on);
    if (!on) {
      document.getElementById("valHead")?.remove();
      document.getElementById("valTriage")?.remove();
      return;
    }
    recomputeQohRanks();
    const cars = ctx.getCars();
    const evals = cars.filter(c => c.sheet_match?.yard_id).map(c => ({ c, e: evalCar(c) })).filter(x => x.e);
    const totalBest = evals.reduce((s, x) => s + x.e.bestCash, 0);
    const totalDism = evals.filter(x => x.e.verdict === "dismantle" || x.e.verdict === "full").reduce((s, x) => s + x.e.netDismantle, 0);
    const totalFlip = evals.filter(x => x.e.verdict === "flip" || x.e.verdict === "test").reduce((s, x) => s + x.e.flipNetMid, 0);
    const totalScrap = evals.reduce((s, x) => s + x.e.scrapWhole, 0);
    const flipCnt = evals.filter(x => x.e.verdict === "flip" || x.e.verdict === "test").length;
    const dismCnt = evals.filter(x => x.e.verdict === "dismantle" || x.e.verdict === "full").length;
    const crushCnt = evals.filter(x => x.e.verdict === "crush").length;
    const holdCnt = evals.filter(x => x.e.verdict === "hold").length;
    const pfCnt = evals.filter(x => x.e.missingFlip).length;
    const dupCnt = evals.filter(x => x.e.reuseCount > 1).length;
    const tA = evals.filter(x => x.e.fam?.tier === "A").length;
    const tB = evals.filter(x => x.e.fam?.tier === "B").length;
    const tC = evals.filter(x => x.e.fam?.tier === "C").length;
    const ownedCnt = cars.filter(c => c.sheet_match?.yard_id).length;
    const otherCnt = cars.length - ownedCnt;
    const sheetVal = document.getElementById("fSheet")?.value ?? "in";

    const qIn = document.getElementById("q");
    if (qIn) qIn.placeholder = "Search unit, VIN, part (headlight, trans, door), OEM #, or buyer model (Kona, Tucson, 370Z)...";

    let head = document.getElementById("valHead");
    if (!head) {
      head = document.createElement("div");
      head.id = "valHead";
      document.getElementById("stats")?.insertAdjacentElement("afterend", head);
    }
    const isMob = window.innerWidth <= 700;
    const isTopEconOpen = !isMob || Boolean(topEconOpen);
    const modeLbl = ECON.mode === "shop" ? "Shop Mode (3-Way)" : "Yard Mode (4-Way)";
    const fmtEconSummary = () => `V2 ${modeLbl} · ${ECON.setup === "mech" ? "Mechanic Lift" : "Salvage Bay"} · $${ECON.laborRate}/hr · $${ECON.scrapPerTonne}/t · Min $${ECON.minPartProfit}/part`;

    head.innerHTML = `
      <div class="val-kpis">
        <button type="button" class="val-kpi acc ${verdictFilter==="all" && tierFilter==="all"?"on":""}" data-vtf="all"><b>${CAD(totalBest)}</b><span>Audited V2 Portfolio (${evals.length})</span><small>${CAD(totalScrap)} scrap floor</small></button>
        <button type="button" class="val-kpi ${verdictFilter==="flip"?"on":""}" data-vtf="flip"><b>${CAD(totalFlip)}</b><span>Test &rarr; Flip (${flipCnt})</span><small>After repair overrun + MVI</small></button>
        <button type="button" class="val-kpi ${verdictFilter==="dismantle"?"on":""}" data-vtf="dismantle"><b>${CAD(totalDism)}</b><span>Dismantle (${dismCnt})</span><small>${ECON.mode === "shop" ? "1-visit pull list · $0 slot" : "Quick Strip + Yard Row"}</small></button>
        <button type="button" class="val-kpi ${verdictFilter==="crush"?"on":""}" data-vtf="crush"><b>${crushCnt} <small style="display:inline;color:var(--mute)">cars</small></b><span>Crush Now</span><small>Save bay hours</small></button>
        <button type="button" class="val-kpi ${verdictFilter==="hold"?"on":""}" data-vtf="hold"><b>${holdCnt} <small style="display:inline;color:var(--mute)">hold</small></b><span>Safety Gate</span><small>${pfCnt} PRICE-FLIP! · ${dupCnt} dups</small></button>
      </div>
      <details class="val-econ-wrap" id="vTopEconDet" ${isTopEconOpen ? "open" : ""}>
        <summary class="val-econ-sum"><span id="vTopEconSum">${fmtEconSummary()}</span><em>Adjust V2 Levers ▾</em></summary>
        ${econControlsHTML("vTop")}
      </details>
    `;
    const topDet = document.getElementById("vTopEconDet");
    if (topDet) topDet.ontoggle = () => { topEconOpen = topDet.open; };
    head.querySelectorAll("[data-vtf]").forEach(b => b.onclick = () => {
      verdictFilter = b.dataset.vtf;
      if (verdictFilter === "all") tierFilter = "all";
      const fs = document.getElementById("fSheet"); if (fs) fs.value = "in";
      ctx.render();
    });
    wireEconControls(head, "vTop", () => ctx.render());

    let tr = document.getElementById("valTriage");
    if (!tr) {
      tr = document.createElement("div");
      tr.id = "valTriage";
      tr.className = "val-triage";
      document.querySelector(".bar .wrap")?.appendChild(tr);
    }
    tr.innerHTML = `
      <div class="seg2 val-scope" role="group" aria-label="Inventory scope">
        <button type="button" data-vscope="in" aria-pressed="${sheetVal==="in"}">In-Sheet (${ownedCnt})</button>
        <button type="button" data-vscope="out" aria-pressed="${sheetVal==="out"}">Out-Sheet (${otherCnt})</button>
        <button type="button" data-vscope="" aria-pressed="${sheetVal===""}">All (${cars.length})</button>
      </div>
      ${sheetVal !== "out" ? `
      <div class="val-pgroup">
        ${[["all", `All (${evals.length})`], ["flip", `Flip (${flipCnt})`], ["dismantle", `Dismantle (${dismCnt})`], ["crush", `Crush (${crushCnt})`], ["hold", `Hold (${holdCnt})`]]
          .map(([k, lbl]) => `<button type="button" class="val-tpill" data-vtf="${k}" aria-pressed="${verdictFilter===k}">${lbl}</button>`).join("")}
      </div>
      <div class="val-pgroup" style="margin-left:auto">
        ${[["all", "All"], ["priceflip", `⚠ Price-Flip (${pfCnt})`], ["dup", `Dups (${dupCnt})`], ["A", `Tier A (${tA})`], ["B", `B (${tB})`], ["C", `C (${tC})`]]
          .map(([k, lbl]) => `<button type="button" class="val-tpill" data-vtier="${k}" aria-pressed="${tierFilter===k}">${lbl}</button>`).join("")}
      </div>` : `<span style="font-size:12.5px;color:var(--mute);align-self:center">Out-Sheet background archive (${otherCnt} cars).</span>`}
    `;
    tr.querySelectorAll("[data-vscope]").forEach(b => b.onclick = () => {
      const fs = document.getElementById("fSheet");
      if (fs) fs.value = b.dataset.vscope;
      if (b.dataset.vscope === "out") { verdictFilter = "all"; tierFilter = "all"; }
      ctx.render();
    });
    tr.querySelectorAll("[data-vtf]").forEach(b => b.onclick = () => { verdictFilter = b.dataset.vtf; ctx.render(); });
    tr.querySelectorAll("[data-vtier]").forEach(b => b.onclick = () => { tierFilter = b.dataset.vtier; ctx.render(); });
  }

  function hasValuation(id) { return ready && valuations.has(id); }

  function renderValuationTab(c) {
    const esc = ctx.esc;
    if (!ready) {
      return `<div class="box"><h3>Halifax Valuation V2 <small>Editors only</small></h3><p class="hint" style="margin:0">Valuation tables are loading or unavailable.</p></div>`;
    }
    const e = evalCar(c);
    if (!e) {
      return `<div class="box"><h3>Halifax Valuation V2 <small>Not yet linked to a platform family</small></h3>
        <p class="hint" style="margin:0 0 12px">This car isn't linked to a live-priced platform family yet. Check if it matches one of your ${families.size} priced platform families:</p>
        <button type="button" class="ib pri" id="vCheckFam">Check Existing ${families.size} Platform Families</button>
        <div id="vFamRes" class="hint"></div></div>`;
    }
    const maxBar = Math.max(e.scrapWhole, e.netQuick, e.netFull, e.flipViable ? e.flipNetMid : 0, 2500);
    const flipWins = e.verdict === "flip" || e.verdict === "test";
    const sortedParts = [...e.parts].sort((a, b) =>
      ((b.selected ? 2 : b.action === "ROW BOLTED" ? 1 : 0) - (a.selected ? 2 : a.action === "ROW BOLTED" ? 1 : 0)) ||
      (b.net - a.net) || (b.mid - a.mid)
    );
    const rows = sortedParts.filter(x =>
      partFilter === "all" ? true
      : partFilter === "pull" ? (x.selected || x.action === "ROW BOLTED")
      : partFilter === "p1" ? x.b.pull_priority === "P1"
      : partFilter === "cross" ? x.b.cross_model : true
    );

    const engSimVal = e.engCond === 1 ? "good" : e.engCond === 0 ? "bad" : "untested";
    const trnSimVal = e.trnCond === 1 ? "good" : e.trnCond === 0 ? "bad" : "untested";
    const simCtrls = [
      ["engine", `Engine (${e.frontHit ? "Front-hit default 75%" : "No front hit default 100%"})`, [["good", "100% Good"], ["untested", "75% Untested"], ["bad", "0% Exclude"]], engSimVal],
      ["trans", `Transmission (${e.frontHit ? "Front-hit default 75%" : "No front hit default 100%"})`, [["good", "100% Good"], ["untested", "75% Untested"], ["bad", "0% Exclude"]], trnSimVal],
      ["title", "Title & Tow Lien", [["unchecked", "Unchecked"], ["clear", "Clear Title"], ["blocked", "Lien Blocked"]], e.sim.title],
      ["rust", "NS Rust & MVI", [["unchecked", "Unchecked"], ["clean", "Solid (-$400)"], ["needs_work", "Needs Work (+$1.2k)"], ["rotted", "Rotted (Kills Flip)"]], e.sim.rust],
    ];

    const isMob = window.innerWidth <= 700;
    const isModEconOpen = !isMob || Boolean(modalEconOpen);
    const isModSimOpen = !isMob || Boolean(modalSimOpen);
    const badgeCls = e.verdict === "hold" ? "test" : e.verdict === "full" ? "dismantle" : e.verdict;
    const econTxt = `V2 ${e.isShopMode ? "Shop Mode" : "Yard Mode"} · $${ECON.laborRate}/h · $${ECON.scrapPerTonne}/t · Min $${ECON.minPartProfit}/part`;

    return `
      <details class="val-econ-wrap" id="vModEconDet" ${isModEconOpen ? "open" : ""}>
        <summary class="val-econ-sum"><span id="vModEconSum">${econTxt}</span><em>Adjust V2 Levers ▾</em></summary>
        ${econControlsHTML("vMod")}
      </details>

      <div class="split val-msplit">
        <div>
          <div class="box val-gbox">
            <h3>V2 Decision Gauge <small>${e.isShopMode ? "Shop Mode (1 Lift Visit)" : "Licensed Yard Mode"}</small></h3>
            ${gaugeSVG(e.gaugeDeg, e.verdict)}
            <div><span class="val-vbadge ${badgeCls}">${esc(e.verdictLabel)}</span></div>
            <div class="val-big">${CAD(e.bestCash)} <small>CAD est. net</small></div>
            ${e.acqCost > 0 ? `<div style="font-size:12.5px;margin-top:2px;font-weight:700;color:${e.netProfitAfterAcq>=0?"var(--good)":"var(--bad)"}">After ${CAD(e.acqCost)} purchase: ${CAD(e.netProfitAfterAcq)} profit (${e.roiPct}% ROI)</div>` : ""}
            <p class="val-sub">${esc(e.verdictReason)}</p>
            <div class="val-m3row">
              <div class="${e.verdict==="crush"?"on":""}"><span>Crush</span><b>${CAD(e.scrapWhole)}</b></div>
              <div class="${(e.verdict==="dismantle"||e.verdict==="full")?"on":""}"><span>Dismantle</span><b style="color:var(--good)">${CAD(e.netDismantle)}</b></div>
              <div class="${flipWins?"on flip":""}"><span>Flip Net</span><b style="color:${e.flipViable?"var(--info)":"var(--faint)"}">${e.flipViable ? CAD(e.flipNetMid) : "N/A"}</b></div>
            </div>
            <button type="button" class="ib pri val-applybtn" id="vApplyPath" style="margin-top:8px">Apply “${esc(e.recLivePath)}” to Car Path</button>

            <details class="val-sim" id="vModSimDet" ${isModSimOpen ? "open" : ""}>
              <summary class="val-simt"><span>Drivetrain, Shop Cost &amp; Diagnostics (Saves Live)</span><em>Toggle ▾</em></summary>
              <div class="val-simbody">
                ${simCtrls.map(([k, lbl, opts, cur]) => `
                  <div class="val-simg"><span>${lbl}</span>
                    <div class="seg">${opts.map(([v, t]) => `<button type="button" data-vsim="${k}" data-vval="${v}" aria-pressed="${cur === v}">${t}</button>`).join("")}</div>
                  </div>`).join("")}
                <div class="val-v2inputs">
                  <label>Purchase Cost ($0 = Tow) <input id="vInAcq" type="number" min="0" step="100" value="${e.acqCost || 0}"></label>
                  <label>Actual Strip Hrs (Est ${e.estPullHrs}h) <input id="vInHrs" type="number" min="0" max="200" step="0.5" value="${e.actualHrs ?? ""}" placeholder="${e.estPullHrs}"></label>
                  <label>Flip Retail Override ($) <input id="vInFlip" type="number" min="0" step="500" value="${e.flipOv || ""}" placeholder="${e.missingFlip ? "Enter retail comp!" : "Auto"}"></label>
                </div>
              </div>
            </details>
          </div>

          <div class="box">
            <h3>Own-Lot Duplicate Cluster <small>${e.reuseCount} unit${e.reuseCount > 1 ? "s" : ""} · QOH #${e.qohRank}</small></h3>
            <div style="font-weight:700;font-size:14px;margin-bottom:8px">${esc(e.fam?.label || e.cv.family_id)}</div>
            <div class="summary">
              <span class="chip path">${esc(c.id)} (this car)</span>
              ${e.siblings.map(sid => `<button type="button" class="chip info" data-vjump="${esc(sid)}">${esc(sid)} →</button>`).join("")}
            </div>
            <div style="margin-top:10px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding-top:8px;border-top:1px solid var(--line);font-size:12.5px;color:var(--mute)">
              <span>Photo Cov: <b>${e.photoCov}%</b> · Priced Cov: <b>${e.priceCov}%</b></span>
              <button type="button" class="ib" data-go="Interchange" style="height:32px;font-size:12.5px">Full Buyer Interchange →</button>
            </div>
          </div>
        </div>

        <div>
          <div class="box val-e3box">
            <h3>${e.isShopMode ? "3-Way Shop Comparison (1 Lift Visit · $0 Yard Slot)" : "4-Way Licensed Yard Comparison (Halifax CAD)"}</h3>
            <div class="val-e3">
              <div class="val-ec ${e.rawVerdict === "crush" ? "win" : ""}">
                <div><span>1. Crush Now (Week-1 Cash)</span><b>${CAD(e.scrapWhole)}</b></div>
                <div class="val-ebar"><i style="width:${Math.max(5, e.scrapWhole/maxBar*100)}%;background:#9e9a91"></i></div>
                <small>${e.weight}t × $${ECON.scrapPerTonne}/t + ${CAD(e.catNet)} cat + $20 batt − ${e.depolHrs}h drain (${CAD(e.depolCost)}).</small>
              </div>
              <div class="val-ec ${e.rawVerdict === "dismantle" ? "win" : ""}">
                <div><span>2. ${e.isShopMode ? "Dismantle — One-Shot Pull List" : "Quick Strip & Crush"} (${e.selCount}p · ${e.selHrs}h)</span><b style="color:var(--good)">${CAD(e.netQuick)}</b></div>
                <div class="val-ebar"><i style="width:${Math.max(5, Math.max(0, e.netQuick)/maxBar*100)}%;background:#23753a"></i></div>
                <small>Gross Bay Rev: <b>${CAD(e.grossBayHr)}/hr</b> (pure profit <b>+${CAD(e.netBayHr)}/hr</b> above $${ECON.laborRate}/hr) + ${CAD(e.strippedHulk)} bare hulk. ${e.isShopMode ? `<i>Reality check: stripping ALL ${e.blindCnt} unbroken parts (${e.effBlindHrs}h) = <b style="color:${e.netBlind < e.netQuick ? "var(--bad)" : "inherit"}">${CAD(e.netBlind)}</b>.</i>` : ""}</small>
              </div>
              ${!e.isShopMode ? `
              <div class="val-ec ${e.rawVerdict === "full" ? "win" : ""}">
                <div><span>3. Full Part-Out (${e.fullCount}p · 6-Mo Yard Row)</span><b style="color:var(--good)">${CAD(e.netFull)}</b></div>
                <div class="val-ebar"><i style="width:${Math.max(5, Math.max(0, e.netFull)/maxBar*100)}%;background:#1e6a46"></i></div>
                <small>Includes −${CAD(e.slot6)} 6-mo yard slot; bolted parts charge pull labor only when sold. Must beat Quick Strip by +$450.</small>
              </div>` : ""}
              <div class="val-ec ${flipWins ? "win flip" : ""}">
                <div><span>${e.isShopMode ? "3" : "4"}. Test First → Flip Whole</span><b style="color:${e.flipViable ? "var(--info)" : "var(--faint)"}">${e.flipViable ? CAD(e.flipNetMid) : "Not Viable"}</b></div>
                <div class="val-ebar"><i style="width:${e.flipViable ? Math.max(5, e.flipNetMid/maxBar*100) : 0}%;background:#1f4e8c"></i></div>
                <small>${e.flipViable ? `<b>Net band: ${e.flipNetRange}</b> (after ${e.overrun}x repair buffer + $250 MVI).` : (e.missingFlip ? `<b style="color:var(--warn)">⚠ PRICE-FLIP!:</b> Clean late-model body — type a retail comp in "Flip Retail Override" on the left.` : esc(e.flipBlockedBy || e.cv.flip_note || "Damaged / non-flip unit."))}</small>
              </div>
            </div>
          </div>

          <div class="box">
            <h3>Yard Audit &amp; Market Signals <small>Live brakes, QOH &amp; top money pulls</small></h3>
            <ul class="val-aud">${buildSignals(c, e).map(a => `<li><span class="val-ab ${a.kind}">${a.kind === "up" ? "+ SIGNAL" : a.kind === "dn" ? "− BRAKE/DMG" : "! CHECK"}</span><span>${esc(a.text)}</span></li>`).join("")}</ul>
          </div>
        </div>
      </div>

      <div class="box">
        <div class="val-pullsum">
          <div><span>Pull List Selected</span><b>${e.selCount} / ${e.parts.length} parts</b></div>
          <div><span>Pull Time${e.actualHrs != null ? " (Actual)" : " (Est)"}</span><b>${e.selHrs.toFixed(1)}h <small>+ ${e.depolHrs}h drain</small></b></div>
          <div><span>Post/Ask Total (100%)</span><b>${CAD(e.grossMid)}</b></div>
          <div><span>Est. Expected Cash</span><b>${CAD(e.recMid)}</b></div>
          <div><span>Est. Net Cash (w/ Hulk)</span><b class="grn">${CAD(e.netDismantle)}</b></div>
        </div>
        <div class="val-phdr">
          <h3 style="margin:0">V2 Pull Sheet &amp; Market Bars <small>Post/Ask = 100% market · Click Condition % to cycle 100% / 75% / 0% Exclude</small></h3>
          <div class="summary">
            <button type="button" class="ib" data-vpf="all" aria-pressed="${partFilter==="all"}" style="height:32px;font-size:12.5px">All (${e.parts.length})</button>
            <button type="button" class="ib" data-vpf="pull" aria-pressed="${partFilter==="pull"}" style="height:32px;font-size:12.5px">Pull List (${e.selCount})</button>
            <button type="button" class="ib" data-vpf="p1" aria-pressed="${partFilter==="p1"}" style="height:32px;font-size:12.5px">Pull 1st</button>
            <button type="button" class="ib" data-vpf="cross" aria-pressed="${partFilter==="cross"}" style="height:32px;font-size:12.5px">Cross-Model</button>
          </div>
        </div>
        <div class="val-plist">
          ${rows.map(item => {
            const b = item.b, bidStr = String(b.id), ad = buildAd(c, item), isOpen = openAds.has(bidStr);
            const caCnt = Number(b.cp_listings_canada || 0);
            const scarce = caCnt > 0 && caCnt <= 25 ? `<em class="val-sc">SCARCE · ${caCnt} IN CA</em>` : `<em class="val-cnt">${caCnt} in CA</em>`;
            const mathLine = item.cond > 0 && item.odds > 0
              ? `<b>Decision Math:</b> ${CAD(item.mid)} × ${Math.round(item.cond*100)}% cond × ${Math.round(item.keep*100)}% keep × ${Math.round(item.odds*100)}% odds = <b>${CAD(item.expCash)}</b> − ${CAD(item.labor)} (${item.hrs}h) = <b style="color:${item.net>=0?"var(--good)":"var(--bad)"}">${CAD(item.net)}</b>`
              : (b.cp_ns_local_note ? `<b>NS Local:</b> ${esc(b.cp_ns_local_note)}` : `<b>Status:</b> ${esc(item.action)}`);
            const actCls = (item.action.startsWith("PULL") || item.action === "QUICK PULL") ? "good" : item.action === "ROW BOLTED" ? "info" : (item.action === "EXCLUDED" || item.action === "NOT SEEN") ? "warn" : "";
            const canToggleCond = b._v1 && b.verified_status !== "Gone" && item.mid > 0;
            return `<div class="val-pcard ${item.selected || item.action === "ROW BOLTED" ? "" : "off"}">
              <div class="val-ptop">
                <input type="checkbox" class="val-pchk" data-vpchk="${esc(b.part_key)}" ${item.selected ? "checked" : ""} aria-label="Include ${esc(b.part_name)}">
                <div class="val-pinfo">
                  <div class="val-phead-m">
                    <div class="val-pname">${esc(b.part_name)}</div>
                    <div class="val-ptgt-m"><b>${CAD(item.mid)}</b><span>Ask · Net ${item.odds > 0 && item.cond > 0 ? CAD(item.net) : "—"}</span></div>
                  </div>
                  <div class="val-pmeta">
                    <span class="chip ${actCls}">${esc(item.action)}</span>
                    ${canToggleCond
                      ? `<button type="button" class="chip val-condbtn ${item.condOverride != null ? "path" : ""}" data-vcond="${esc(b.part_key)}" data-vid="${esc(bidStr)}" title="Click to cycle 100% Good -> 75% Untested -> 0% Exclude (saves to DB)">Cond ${Math.round(item.cond*100)}% ↻</button>`
                      : `<span class="chip">${Math.round(item.cond*100)}% Cond</span>`}
                    <span class="chip val-hide-m">${item.odds > 0 ? `${Math.round(item.odds*100)}% odds · Keep ${Math.round(item.keep*100)}%` : "0% odds"}</span>
                    <span class="chip val-hide-m">${item.hrs}h</span>
                    ${item.notes.length ? `<span class="chip warn">${esc(item.notes.join(" · "))}</span>` : ""}
                  </div>
                </div>
              </div>
              <div class="val-pbar-col">${barHTML(Number(b.cp_low_cad||0), Number(b.cp_median_cad||0), Number(b.cp_high_cad||0), Number(b.cp_ns_local_pin_cad||0), mathLine, scarce)}</div>
              <div class="val-ptgt">
                <b>${CAD(item.mid)}</b>
                <span>Post/Ask (100%)</span>
                <em style="color:${item.net > 0 ? "var(--good)" : item.net < 0 ? "var(--bad)" : "var(--mute)"};font-weight:700">${item.odds > 0 && item.cond > 0 ? `Net ${CAD(item.net)}` : esc(item.action)}</em>
              </div>
              <div class="val-pfoot">
                <div class="val-fits"><b>${b.cross_model ? "Fits:" : "Model:"}</b> ${(b.fits_models || []).map(m => `<span>${esc(m)}</span>`).join("")}</div>
                <div class="val-pacts">
                  <span class="mono val-oemtag">OEM: ${esc(ad.oem)}</span>
                  <button type="button" class="val-adbtn" data-vad="${esc(bidStr)}">${isOpen ? "Hide Ad ▴" : "OEM # &amp; Ad ▾"}</button>
                </div>
              </div>
              ${isOpen ? `<div class="val-drawer">
                <div class="val-dtop">
                  <label>Stamped OEM # (${b._v1 ? "saves to DB" : "preview only"}): <input data-voem="${esc(bidStr)}" value="${esc(b.oem_part_number || "")}" placeholder="Type stamped part #"></label>
                  <button type="button" class="ib" data-vsaveoem="${esc(bidStr)}" style="height:34px;font-size:12.5px">Save OEM #</button>
                  <a class="ib" style="height:34px;font-size:12.5px;text-decoration:none" href="${esc(ad.catUrl)}" target="_blank" rel="noopener">OEM Catalog ↗</a>
                  <button type="button" class="ib pri" data-vcopy="${esc(bidStr)}" style="height:34px;font-size:12.5px">Copy Ad</button>
                </div>
                <div class="val-adprev"><b>${esc(ad.title)}</b><pre>${esc(ad.body)}</pre></div>
              </div>` : ""}
            </div>`;
          }).join("")}
        </div>
      </div>
    `;
  }

  function renderInterchangeTab(c) {
    const esc = ctx.esc;
    if (!ready) return `<div class="box"><h3>Buyer Interchange</h3><p class="hint" style="margin:0">Valuation &amp; interchange tables are not available right now.</p></div>`;
    const e = evalCar(c);
    if (!e) return `<div class="box"><h3>Buyer Interchange</h3><p class="hint" style="margin:0">Not linked to a priced platform family yet.</p></div>`;
    const rows = e.parts.filter(x => !icCrossOnly || x.b.cross_model);
    const crossCnt = e.parts.filter(x => x.b.cross_model).length;
    return `
      <div class="val-specplate">
        <div><span>Engine</span><b>${esc(c.spec?.engine_code || "Verify")}</b><small>${esc(c.decoded?.engine || "")}</small></div>
        <div><span>Trans &amp; Drive</span><b>${esc(c.spec?.transmission_code || "Verify")} · ${esc(c.decoded?.drive || "")}</b><small>${esc(c.spec?.transmission || c.decoded?.transmission || "")}</small></div>
        <div><span>Odo &amp; Paint</span><b>${c.odometer_km ? c.odometer_km.toLocaleString("en-CA") + " km" : "Unknown km"}</b><small>${esc(c.colour || "")} · ${esc(c.paint_code || "Check jamb")}</small></div>
        <div><span>VIN &amp; Plate</span><b class="mono" style="font-size:13px">${esc(c.vin?.v || "Not read")}</b><small>Plate ${esc(c.plate || "None")} · ${e.weight}t</small></div>
      </div>
      <div class="box">
        <div class="val-phdr" style="margin-bottom:10px">
          <h3 style="margin:0">Buyer Interchange Quick-Scan <small>Black pills = fits other models outside this car</small></h3>
          <div class="seg2">
            <button type="button" id="vIcAll" aria-pressed="${!icCrossOnly}">All (${e.parts.length})</button>
            <button type="button" id="vIcCross" aria-pressed="${icCrossOnly}">Cross-Model (${crossCnt})</button>
          </div>
        </div>
        <div class="val-ictwrap"><table class="val-ict">
          <thead><tr><th>Assembly</th><th>OEM # / Tag</th><th>Fits (Real Buyer Market)</th><th>Interchange / Watchout</th><th style="text-align:right">Post/Ask CAD</th></tr></thead>
          <tbody>${rows.map(item => `<tr>
            <td class="val-ic-title" data-lbl="Assembly"><span>${esc(item.b.part_name.split("(")[0].trim())}</span><b class="val-ic-mprice">${CAD(item.mid)}</b></td>
            <td data-lbl="OEM #"><span class="val-ictag">${esc(item.b.oem_part_number || "Verify #")}</span></td>
            <td data-lbl="Fits"><div class="val-icm">${(item.b.fits_models || []).map((m, idx) => `<span class="${item.b.cross_model && idx > 0 ? "cross" : ""}">${esc(m)}</span>`).join("")}</div></td>
            <td data-lbl="Watchout" style="color:var(--mute);font-size:12.5px">${esc(item.b.cp_interchange_selected || item.b.fitment_watchout || "Verify stamped OEM # on pull.")}</td>
            <td class="val-ic-dprice" style="text-align:right;font-weight:750;white-space:nowrap">${CAD(item.mid)}</td>
          </tr>`).join("")}</tbody>
        </table></div>
      </div>
      <div class="box">
        <h3>Platform Notes</h3>
        <p class="note" style="font-size:13.5px">${esc(e.fam?.notes || "Anchored to live Car-Part.com Canada & Halifax NS yard comps.")}</p>
      </div>
    `;
  }

  function bind(c, dlg) {
    if (!ctx?.isEditor()) return;
    const sb = ctx.sb;
    const modEconDet = dlg.querySelector("#vModEconDet");
    if (modEconDet) modEconDet.ontoggle = () => { modalEconOpen = modEconDet.open; };
    const modSimDet = dlg.querySelector("#vModSimDet");
    if (modSimDet) modSimDet.ontoggle = () => { modalSimOpen = modSimDet.open; };

    wireEconControls(dlg, "vMod", () => ctx.redraw(c));

    const ap = dlg.querySelector("#vApplyPath");
    if (ap) ap.onclick = () => { const e = evalCar(c); if (e) ctx.quick(c.id, { path: e.recLivePath }, `Path set to ${e.recLivePath}`); };

    // Persistent 4-switch Yard Simulator (Engine / Trans / Title / Rust)
    dlg.querySelectorAll("[data-vsim]").forEach(b => b.onclick = async () => {
      const cv = valuations.get(c.id); if (!cv) return;
      const key = b.dataset.vsim, val = b.dataset.vval;
      const nextSim = { ...(cv.sim_state || {}), [key]: val };
      cv.sim_state = nextSim;
      // Clear per-part cond_override on engine/trans when toggling via car-level switch so both stay synced
      if (key === "engine" || key === "trans") {
        const pk = key === "engine" ? "engine" : "transmission";
        const row = (verifiedByCar.get(c.id) || []).find(x => x.part_key === pk);
        if (row && row.cond_override != null) {
          row.cond_override = null;
          sb.from("car_verified_parts").update({ cond_override: null }).eq("id", row.id);
        }
      }
      recomputeQohRanks();
      ctx.redraw(c);
      const { error } = await sb.from("car_valuations").update({ sim_state: nextSim, updated_at: new Date().toISOString() }).eq("car_id", c.id);
      ctx.toast(error ? ctx.why(error) : "Diagnostic saved");
    });

    // Optional Purchase Cost, Actual Strip Hrs, Flip Retail Override -> saves to Supabase car_valuations
    const saveCvNum = (id, col, msg) => {
      const el = dlg.querySelector("#" + id);
      if (!el) return;
      el.onchange = async () => {
        const cv = valuations.get(c.id); if (!cv) return;
        const raw = el.value.trim();
        const val = raw === "" ? (col === "acquisition_cost_cad" ? 0 : null) : Math.max(0, Number(raw));
        if (val != null && !Number.isFinite(val)) return;
        cv[col] = val;
        recomputeQohRanks();
        ctx.redraw(c);
        const { error } = await sb.from("car_valuations").update({ [col]: val, updated_at: new Date().toISOString() }).eq("car_id", c.id);
        ctx.toast(error ? ctx.why(error) : msg);
      };
    };
    saveCvNum("vInAcq", "acquisition_cost_cad", "Purchase cost saved");
    saveCvNum("vInHrs", "actual_strip_hours", "Actual strip hours saved");
    saveCvNum("vInFlip", "flip_override_cad", "Flip retail override saved");

    // Per-part Condition Cycle button (100% -> 75% -> 0% Exclude) -> saves to Supabase car_verified_parts.cond_override
    dlg.querySelectorAll("[data-vcond]").forEach(btn => btn.onclick = async () => {
      const pk = btn.dataset.vcond, bid = btn.dataset.vid;
      const e = evalCar(c);
      const item = e?.parts.find(x => x.b.part_key === pk);
      if (!item) return;
      const nextCond = item.cond === 1 ? 0.75 : item.cond === 0.75 ? 0 : 1;
      const row = (verifiedByCar.get(c.id) || []).find(x => String(x.id) === String(bid));
      if (row) row.cond_override = nextCond;
      recomputeQohRanks();
      ctx.redraw(c);
      const { error } = await sb.from("car_verified_parts").update({ cond_override: nextCond }).eq("id", bid);
      ctx.toast(error ? ctx.why(error) : `${item.b.part_name.split("(")[0].trim()} set to ${Math.round(nextCond * 100)}%`);
    });

    // Pull checkboxes -> saves to Supabase car_valuations.pull_overrides
    dlg.querySelectorAll("[data-vpchk]").forEach(cb => cb.onchange = async () => {
      const cv = valuations.get(c.id); if (!cv) return;
      const nextOv = { ...(cv.pull_overrides || {}), [cb.dataset.vpchk]: cb.checked };
      cv.pull_overrides = nextOv;
      recomputeQohRanks();
      ctx.redraw(c);
      const { error } = await sb.from("car_valuations").update({ pull_overrides: nextOv, updated_at: new Date().toISOString() }).eq("car_id", c.id);
      if (error) ctx.toast(ctx.why(error));
    });

    dlg.querySelectorAll("[data-vpf]").forEach(b => b.onclick = () => { partFilter = b.dataset.vpf; ctx.redraw(c); });
    dlg.querySelectorAll("[data-vad]").forEach(b => b.onclick = () => { const id = String(b.dataset.vad); openAds.has(id) ? openAds.delete(id) : openAds.add(id); ctx.redraw(c); });
    dlg.querySelectorAll("[data-voem]").forEach(inp => inp.oninput = () => {
      const bid = String(inp.dataset.voem);
      const e = evalCar(c);
      const item = e?.parts.find(x => String(x.b.id) === bid);
      if (!item) return;
      const prevOem = item.b.oem_part_number;
      item.b.oem_part_number = inp.value.trim();
      const ad = buildAd(c, item);
      item.b.oem_part_number = prevOem;
      const dr = inp.closest(".val-drawer");
      if (dr) {
        const bEl = dr.querySelector(".val-adprev b"), preEl = dr.querySelector(".val-adprev pre"), aEl = dr.querySelector("a.ib");
        if (bEl) bEl.textContent = ad.title;
        if (preEl) preEl.textContent = ad.body;
        if (aEl) aEl.href = ad.catUrl;
      }
    });
    dlg.querySelectorAll("[data-vsaveoem]").forEach(b => b.onclick = async () => {
      const bid = String(b.dataset.vsaveoem);
      const inp = Array.from(dlg.querySelectorAll("[data-voem]")).find(el => el.dataset.voem === bid);
      const val = inp?.value.trim() || null;
      const e = evalCar(c);
      const item = e?.parts.find(x => String(x.b.id) === bid);
      if (!item?.b?._v1) return ctx.toast("Read-only fallback benchmark.");
      let { error } = await sb.from("car_verified_parts").update({ oem_part_number: val, updated_at: new Date().toISOString() }).eq("id", item.b.id);
      if (error && /updated_at/i.test(String(error.message || ""))) {
        ({ error } = await sb.from("car_verified_parts").update({ oem_part_number: val }).eq("id", item.b.id));
      }
      if (error) return ctx.toast(ctx.why(error));
      const row = (verifiedByCar.get(c.id) || []).find(x => String(x.id) === bid);
      if (row) row.oem_part_number = val || "";
      ctx.toast("OEM # saved");
      ctx.redraw(c);
    });
    dlg.querySelectorAll("[data-vcopy]").forEach(b => b.onclick = () => {
      const e = evalCar(c); const item = e?.parts.find(x => String(x.b.id) === String(b.dataset.vcopy));
      if (!item) return;
      const ad = buildAd(c, item);
      navigator.clipboard?.writeText(ad.title + "\n\n" + ad.body);
      b.textContent = "Copied ✓";
      setTimeout(() => { b.textContent = "Copy Ad"; }, 1600);
    });
    dlg.querySelectorAll("[data-vjump]").forEach(b => b.onclick = () => {
      const target = ctx.getCars().find(x => x.id === b.dataset.vjump);
      if (target) ctx.openCar(target);
    });

    const icA = dlg.querySelector("#vIcAll"), icC = dlg.querySelector("#vIcCross");
    if (icA) icA.onclick = () => { icCrossOnly = false; ctx.redraw(c); };
    if (icC) icC.onclick = () => { icCrossOnly = true; ctx.redraw(c); };

    const cf = dlg.querySelector("#vCheckFam");
    if (cf) cf.onclick = async () => {
      const resEl = dlg.querySelector("#vFamRes");
      resEl.textContent = `Checking ${families.size} platform families…`;
      const yr = parseCarYear(c);
      const { data, error } = await sb.rpc("find_platform_family", { p_make: c.decoded?.make || "", p_model: c.decoded?.model || "", p_year: yr, p_engine_code: c.spec?.engine_code || null });
      if (error) { resEl.textContent = ctx.why(error); return; }
      if (!data?.length) { resEl.textContent = "No matching platform family yet — needs fresh pricing check."; return; }
      const top = data[0];
      resEl.innerHTML = `Match found: <b>${ctx.esc(top.label)}</b> (${top.benchmarked_parts} benchmarks). <button type="button" class="ib pri" id="vLinkFam" style="height:32px;font-size:12.5px;margin-left:8px">Link This Car</button>`;
      dlg.querySelector("#vLinkFam").onclick = async () => {
        const { error: uErr } = await sb.from("car_valuations").upsert({ car_id: c.id, family_id: top.family_id, curb_weight_tonnes: 1.5, recommended_path: "Dismantle" }, { onConflict: "car_id" });
        if (uErr) return ctx.toast(ctx.why(uErr));
        await refresh();
        ctx.toast("Linked to " + top.label);
        ctx.redraw(c);
      };
    };
  }

  async function checkNewCarFamily(make, model, year, engineCode) {
    if (!ready || !ctx?.isEditor() || !make || !model) return null;
    const { data, error } = await ctx.sb.rpc("find_platform_family", { p_make: make, p_model: model, p_year: year ? +year : null, p_engine_code: engineCode || null });
    return !error && data?.length ? data[0] : null;
  }

  return { init, refresh, get ready() { return ready; }, getLaborRate: () => ECON.laborRate, getVerifiedParts, getAllVerifiedParts, updateVerifiedPartCache, getCarPartsSummary, hasValuation, evalCar, chips, card, match, resetFilters, hasActiveFilter, renderHeader, renderTable, handleTableSort, searchHit, sortScore, renderValuationTab, renderInterchangeTab, bind, checkNewCarFamily };
})();
