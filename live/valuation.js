// Editor-only Valuation, Decision Gauge, Live Car-Part Price Bars & Cross-Model Interchange module.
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
  const openAds = new Set();
  let icCrossOnly = false;
  let partFilter = "all";
  let verdictFilter = "all"; // all | flip | dismantle | crush
  let tierFilter = "all";    // all | A | B | C | dup
  let tSort = { col: "best", dir: -1 };
  let topEconOpen = null;
  let modalEconOpen = null;
  let modalSimOpen = null;

  const savedEcon = (() => { try { return JSON.parse(localStorage.valEcon_v1 || "{}"); } catch { return {}; } })();
  const ECON = {
    sellThrough: savedEcon.sellThrough ?? 0.60,
    laborRate: savedEcon.laborRate ?? 45,
    scrapPerTonne: savedEcon.scrapPerTonne ?? 220,
    flipHurdle: savedEcon.flipHurdle ?? 3000,
  };
  const saveEconLocal = () => { try { localStorage.valEcon_v1 = JSON.stringify(ECON); } catch {} };

  const CAD = n => "$" + Math.round(Number(n || 0)).toLocaleString("en-CA");
  const PULL_LABEL = { P1: "Pull 1st · Fast Cash", P2: "Body · 2nd", P3: "Drivetrain · Test/Demand" };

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

  function inferPullHrs(partKey, category) {
    const k = String(partKey || "").toLowerCase();
    const cat = String(category || "").toLowerCase();
    if (k === "engine" || /^engine(_assembly|_longblock|_motor)?$/.test(k)) return 4.5;
    if (k === "transmission" || /^trans(mission)?(_assembly)?$/.test(k)) return 3.5;
    if (/transfer_case|rear_diff|front_diff|differential/.test(k)) return 2.0;
    if (/subframe|steering_rack|axle/.test(k)) return 1.5;
    if (/headlight|taillight|tail_light|mirror|grille|alternator|starter|ac_compressor|radiator|wheel|rim|cluster|radio|infotainment|screen|ecm|ecu|bcm|pcm|cat|catalytic/.test(k)) return 0.35;
    if (/door|lid_gate|liftgate|tailgate|trunk|hood|bumper|fender|bed|hardtop|quarter/.test(k)) return 0.7;
    if (/seat|airbag|dash/.test(k)) return 0.6;
    if (k.includes("engine") && !/ecm|ecu|pcm|module|mount|cover|harness|fan/.test(k)) return 4.5;
    if (k.includes("trans") && !/module|tcm|cooler|mount|shifter/.test(k)) return 3.5;
    if (/lighting|electrical|catalytic/.test(cat)) return 0.35;
    return 0.45;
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

  function v1PartPriceMid(vp) {
    const rawRec = vp.recommended_cad != null ? Number(vp.recommended_cad) : null;
    const rawAsg = vp.assigned_cad != null ? Number(vp.assigned_cad) : null;
    const val = (rawRec != null && (rawRec > 0 || rawAsg == null || rawAsg === 0)) ? rawRec : (rawAsg ?? 0);
    return Number.isFinite(val) && val > 0 ? val : 0;
  }

  function sortVerifiedArr(arr) {
    const statusRank = s => (s === "Gone" ? 2 : s === "Not seen" ? 1 : 0);
    arr.sort((a, b) =>
      (statusRank(a.verified_status) - statusRank(b.verified_status)) ||
      (v1PartPriceMid(b) - v1PartPriceMid(a)) ||
      String(a.part_key || "").localeCompare(String(b.part_key || ""))
    );
  }

  async function refresh() {
    families.clear(); benchmarks.clear(); valuations.clear(); verifiedByCar.clear(); byFamilyCars.clear();
    allVerifiedParts = [];
    ready = false;
    if (!ctx?.isEditor()) return;
    const [fRes, bRes, vRes, vpRes] = await Promise.all([
      fetchAllRows("platform_families", "family_id"),
      fetchAllRows("part_price_benchmarks", "id"),
      fetchAllRows("car_valuations", "car_id"),
      fetchAllRows("car_verified_parts", "id"),
    ]);
    if (fRes.error || bRes.error || vRes.error) { ready = false; return; }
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
  }

  function getVerifiedParts(carId) {
    return verifiedByCar.get(carId) || [];
  }

  function getAllVerifiedParts() {
    return allVerifiedParts;
  }

  function updateVerifiedPartCache(carId, partKey, patch) {
    const arr = verifiedByCar.get(carId);
    if (!arr) return false;
    const row = arr.find(x => x.part_key === partKey);
    if (!row) return false;
    Object.assign(row, patch);
    sortVerifiedArr(arr);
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

  function evalCar(c) {
    const cv = valuations.get(c.id);
    if (!cv) return null;
    const fam = families.get(cv.family_id) || null;
    const famBenches = benchmarks.get(cv.family_id) || [];
    const benchByKey = new Map(famBenches.map(x => [String(x.part_key || "").toLowerCase(), x]));
    const v1Rows = verifiedByCar.get(c.id) || [];
    const hasV1 = v1Rows.length > 0;
    const sim = { engine: "untested", trans: "untested", title: "unchecked", rust: "unchecked", ...(cv.sim_state || {}) };
    const overrides = cv.pull_overrides || {};
    const carLabel = ymmSafe(c);

    let grossLo = 0, grossMid = 0, grossHi = 0, selHrs = 0, selCount = 0;
    let parts;

    if (hasV1) {
      parts = v1Rows.map(vp => {
        const refBench = matchFamilyBenchmark(vp.part_key, benchByKey, famBenches);
        const refFits = Array.isArray(refBench?.fits_models) && refBench.fits_models.length ? refBench.fits_models : null;
        const fits_models = refFits ? [...refFits] : (carLabel ? [carLabel] : []);
        const cross_model = fits_models.length > 1;
        const oem_catalog_url = refBench?.oem_catalog_url || "";

        let mid = v1PartPriceMid(vp);
        const rawLo = vp.low_cad != null ? Number(vp.low_cad) : null;
        const rawHi = vp.high_cad != null ? Number(vp.high_cad) : null;
        let lo = (rawLo != null && Number.isFinite(rawLo) && rawLo > 0) ? rawLo : Math.round(mid * 0.78);
        let hi = (rawHi != null && Number.isFinite(rawHi) && rawHi > 0) ? rawHi : Math.round(mid * 1.22);

        const st = vp.verified_status || "";
        const pk = String(vp.part_key || "").toLowerCase();
        let hit = { kind: "good", note: vp.reason || "" };
        let grade = vp.ara_grade || "A";
        let defSel = mid > 0;

        if (st === "Gone") {
          hit = { kind: "major", note: vp.reason || "Gone / Damaged in photo audit" };
          grade = "D (Gone)";
          defSel = false;
          lo = 0; mid = 0; hi = 0;
        } else if (st === "Likely good") {
          hit = { kind: "good", note: vp.reason || "" };
          grade = vp.ara_grade || "A";
          defSel = mid > 0;
        } else if (st === "Not tested") {
          hit = { kind: "good", note: vp.reason || "Mechanical — verify on lot" };
          grade = "Untested";
          if (pk === "engine" || /^engine(_assembly|_longblock|_motor)?$/.test(pk)) {
            if (sim.engine === "good") { lo = Math.round(lo * 1.15); mid = Math.round(mid * 1.18); hi = Math.round(hi * 1.12); grade = "A (Runs Clean)"; }
            else if (sim.engine === "bad") { lo = Math.min(lo, 150); mid = Math.min(mid, 250); hi = Math.min(hi, 400); grade = "Core / Bad"; }
          } else if (pk === "transmission" || /^trans(mission)?(_assembly)?$/.test(pk)) {
            if (sim.trans === "good") { lo = Math.round(lo * 1.10); mid = Math.round(mid * 1.12); hi = Math.round(hi * 1.08); grade = "A (Shifts Clean)"; }
            else if (sim.trans === "bad") { lo = Math.min(lo, 100); mid = Math.min(mid, 175); hi = Math.min(hi, 275); grade = "Failed / Core"; }
          }
          defSel = mid > 0 && !(mid <= 250 && (vp.cp_listings_ca || 0) >= 80 && /engine|transmission/.test(pk));
        } else if (st === "Suspect") {
          hit = { kind: "minor", note: vp.reason || "Suspect — inspect on teardown" };
          grade = vp.ara_grade ? `${vp.ara_grade} (Suspect)` : "B (Suspect)";
          defSel = mid > 0;
        } else if (st === "Not seen") {
          hit = { kind: "check", note: vp.reason || "Not photographed — verify on lot" };
          grade = "Verify on Lot";
          defSel = false;
        }

        const hrs = inferPullHrs(vp.part_key, vp.category);
        const selected = overrides[vp.part_key] != null ? Boolean(overrides[vp.part_key]) : defSel;
        if (selected) { grossLo += lo; grossMid += mid; grossHi += hi; selHrs += hrs; selCount++; }

        const b = {
          id: vp.id,
          _v1: true,
          part_key: vp.part_key,
          part_name: vp.part_name,
          category: vp.category || "",
          pull_priority: vp.pull_priority || "P2",
          verified_status: st,
          oem_part_number: vp.oem_part_number || "",
          cp_listings_canada: Number(vp.cp_listings_ca || 0),
          cp_ns_local_pin_cad: mid,
          cp_ns_local_note: vp.cp_ns_local_note || "",
          cp_median_cad: mid,
          cp_low_cad: lo,
          cp_high_cad: hi,
          target_low_cad: lo,
          target_mid_cad: mid,
          target_high_cad: hi,
          fits_models,
          cross_model,
          oem_catalog_url,
          best_channel: /Lighting|Electrical|Interior|Catalytic/i.test(vp.category || "") ? "Online / Local" : "Halifax Local",
          demand_est: refBench?.demand_est || (vp.pull_priority === "P1" ? "High" : vp.pull_priority === "P3" ? "On-Demand" : "Medium"),
          cp_interchange_selected: refBench?.cp_interchange_selected || "",
          fitment_watchout: vp.reason || refBench?.fitment_watchout || "",
        };
        return { b, lo, mid, hi, grade, hit, hrs, selected };
      });
    } else {
      parts = famBenches.map(b => {
        const hit = panelHit(c, b.part_key, b.part_name);
        let lo = Number(b.target_low_cad || 0);
        let mid = Number(b.target_mid_cad || 0);
        let hi = Number(b.target_high_cad || 0);
        let grade = (b.part_key === "engine" || b.part_key === "transmission") ? "Untested" : "A";
        let defSel = true;

        if (b.part_key === "engine") {
          if (sim.engine === "good") { lo = Math.round(lo * 1.15); mid = Math.round(mid * 1.18); hi = Math.round(hi * 1.12); grade = "A (Runs Clean)"; }
          else if (sim.engine === "bad") { lo = Math.min(lo, 150); mid = Math.min(mid, 250); hi = Math.min(hi, 400); grade = "Core / Bad"; }
          else if (mid >= 900) { mid = Math.round(mid * 0.85); lo = Math.round(lo * 0.80); }
        } else if (b.part_key === "transmission") {
          if (sim.trans === "good") { lo = Math.round(lo * 1.10); mid = Math.round(mid * 1.12); hi = Math.round(hi * 1.08); grade = "A (Shifts Clean)"; }
          else if (sim.trans === "bad") { lo = Math.min(lo, 100); mid = Math.min(mid, 175); hi = Math.min(hi, 275); grade = "Failed / Core"; }
          if (mid <= 250 && (b.cp_listings_canada || 0) >= 80) defSel = false;
        }

        if (hit.kind === "major") { grade = "D (Damaged)"; defSel = false; lo = 0; mid = 0; hi = 0; }
        else if (hit.kind === "minor") { grade = "B (Minor)"; lo = Math.round(lo * 0.65); mid = Math.round(mid * 0.70); hi = Math.round(hi * 0.75); }
        else if (hit.kind === "check") { grade = "Verify on Lot"; defSel = false; }

        const selected = overrides[b.part_key] != null ? Boolean(overrides[b.part_key]) : defSel;
        const hrs = Number(b.default_pull_hrs || 1);
        if (selected) { grossLo += lo; grossMid += mid; grossHi += hi; selHrs += hrs; selCount++; }
        return { b, lo, mid, hi, grade, hit, hrs, selected };
      });
    }

    // Whole-car teardown labor cap: stripping a full unit shares disassembly overhead (<= 16.0h)
    const effHrs = Math.min(selHrs, 16);
    const weight = Number(cv.curb_weight_tonnes || 1.45);
    const scrapWhole = Math.round(weight * ECON.scrapPerTonne + 110);
    const strippedHulk = Math.round(weight * 0.65 * ECON.scrapPerTonne);
    const laborCost = Math.round(effHrs * ECON.laborRate);
    const recLo = Math.round(grossLo * (ECON.sellThrough * 0.85));
    const recMid = Math.round(grossMid * ECON.sellThrough);
    const recHi = Math.round(grossHi * Math.min(0.92, ECON.sellThrough * 1.18));
    const netDismantle = Math.max(0, recMid - laborCost + strippedHulk);

    // Flip-Whole calculation with 4-switch Halifax Yard Diagnostic
    const flipLo = Number(cv.flip_whole_low_cad || 0);
    const flipHi = Number(cv.flip_whole_high_cad || 0);
    let flipRep = Number(cv.flip_repair_est_cad || 0);
    if (sim.rust === "clean") flipRep = Math.max(400, flipRep - 400);
    else if (sim.rust === "needs_work") flipRep += 1200;

    let flipViable = flipHi > 0;
    let flipBlockedBy = "";
    if (flipViable) {
      if (sim.title === "blocked") { flipViable = false; flipBlockedBy = "Lien / Title Blocked"; }
      else if (sim.rust === "rotted") { flipViable = false; flipBlockedBy = "NS Rocker / Subframe Rot"; }
      else if (sim.engine === "bad") { flipViable = false; flipBlockedBy = "Bad Engine (Knocking/Seized)"; }
      else if (sim.trans === "bad") { flipViable = false; flipBlockedBy = "Bad Transmission"; }
    }
    const flipNetMid = flipViable ? Math.max(0, Math.round((flipLo + flipHi) / 2 - flipRep)) : 0;
    const flipNetRange = flipViable
      ? `${CAD(Math.max(0, flipLo - flipRep))} – ${CAD(Math.max(0, flipHi - flipRep))}`
      : (flipBlockedBy || "Not viable");

    const verifiedClean = sim.engine === "good" && sim.trans === "good" && sim.title === "clear" && sim.rust !== "rotted";
    let verdict = "dismantle", verdictLabel = "DISMANTLE", verdictReason = "", gaugeDeg = 0;
    let recLivePath = "Dismantle";

    if (flipViable && flipNetMid >= Math.max(netDismantle + ECON.flipHurdle, scrapWhole + ECON.flipHurdle)) {
      verdict = verifiedClean ? "flip" : "test";
      verdictLabel = verifiedClean ? "FLIP WHOLE (VERIFIED)" : "TEST FIRST → FLIP WHOLE";
      gaugeDeg = verifiedClean ? 70 : 48;
      recLivePath = "Flip";
      verdictReason = verifiedClean
        ? `Cleared engine, trans & title checks! Flip net (~${CAD(flipNetMid)}) beats live Car-Part dismantle (${CAD(netDismantle)}) by +${CAD(flipNetMid - netDismantle)}.`
        : `Live NS retail comps (~${CAD(flipNetMid)} net) beat dismantle (${CAD(netDismantle)}) by +${CAD(flipNetMid - netDismantle)} — test start/shift, rust & tow lien before pulling parts.`;
    } else if (netDismantle >= scrapWhole + 650) {
      verdict = "dismantle";
      verdictLabel = "DISMANTLE";
      recLivePath = "Dismantle";
      gaugeDeg = -18 + Math.min(1, (netDismantle - scrapWhole) / 6000) * 28;
      verdictReason = flipViable
        ? `Flip (~${CAD(flipNetMid)}) only beats dismantle (${CAD(netDismantle)}) by ${CAD(Math.max(0, flipNetMid - netDismantle))} — below your +${CAD(ECON.flipHurdle)} hurdle. Dismantle.`
        : flipBlockedBy
          ? `Flip blocked (${flipBlockedBy}). Live Car-Part Canada comps deliver ~${CAD(netDismantle)} net dismantle.`
          : `Live Car-Part Canada comps beat scrap floor by +${CAD(netDismantle - scrapWhole)} net CAD.`;
    } else {
      verdict = "crush";
      verdictLabel = "CRUSH / SCRAP FLOOR";
      recLivePath = "Scrap";
      gaugeDeg = -68;
      verdictReason = `Local NS salvage yards flood this model (${CAD(netDismantle)} net vs ${CAD(scrapWhole)} instant scrap) — pull cat/battery & crush unless it fires up as-is.`;
    }

    const bestCash = (verdict === "flip" || verdict === "test") ? flipNetMid : Math.max(scrapWhole, netDismantle);
    const siblings = (byFamilyCars.get(cv.family_id) || []).filter(id => id !== c.id);
    return {
      cv, fam, sim, parts, siblings, reuseCount: (byFamilyCars.get(cv.family_id) || []).length || 1,
      hasV1,
      weight, scrapWhole, strippedHulk, laborCost, grossLo, grossMid, grossHi,
      selHrs: Math.round(effHrs * 10) / 10, selCount,
      recLo, recMid, recHi, netDismantle, flipViable, flipNetMid, flipNetRange, flipBlockedBy,
      verdict, verdictLabel, verdictReason, gaugeDeg, bestCash, recLivePath,
    };
  }

  function gaugeSVG(deg, verdict) {
    const rad = (deg - 90) * Math.PI / 180, cx = 160, cy = 152;
    const nx = cx + Math.cos(rad) * 86, ny = cy + Math.sin(rad) * 86;
    const col = verdict === "flip" ? "#1f4e8c" : verdict === "test" ? "#9a5b00" : verdict === "crush" ? "#b3261e" : "#23753a";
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
      <div class="val-rtrack"><div class="val-rspan" style="left:${l}%;width:${w}%"></div><div class="val-rpin" style="left:${p}%" title="NS Local Pin: ${CAD(pin ?? mid)}"></div></div>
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
    for (const a of (e.cv.audit_catches || [])) push(a.kind || "fl", a.text);
    let majorSigCnt = 0;
    for (const item of e.parts) {
      const b = item.b, cnt = Number(b.cp_listings_canada || 0), ns = Number(b.cp_ns_local_pin_cad || 0);
      if (item.hit.kind === "major") {
        if (majorSigCnt < 2) { push("dn", `${b.part_name}: excluded from pull plan (${item.hit.note}).`); majorSigCnt++; }
      }
      else if (cnt > 0 && cnt <= 30 && item.mid >= 350) push("up", `Scarce in Canada: ${b.part_name} has only ${cnt} priced listings nationwide (NS/Atlantic pin ${CAD(ns)}, CA median ${CAD(b.cp_median_cad)}).`);
      else if (item.mid >= 1500 && item.selected) push("up", `Anchor Money Assembly: ${b.part_name} targets ${CAD(item.mid)} CAD locally (${b.cp_ns_local_note || cnt + " in CA"}).`);
      if (cnt >= 100 && ns > 0 && ns <= 250 && !item.selected) push("dn", `Oversupplied locally: ${b.part_name} is ${CAD(ns)} in NS (${cnt} in CA) — leave in chassis unless a buyer calls.`);
    }
    if (!c.odometer_km) push("fl", "Odometer unknown (impound): power up cluster with jump pack to read exact km before pricing or pulling drivetrain.");
    else push("up", `Odometer verified at ${c.odometer_km.toLocaleString("en-CA")} km — use exact mileage to hold top NS Grade A pricing.`);
    const ab = c.airbags?.v || "Not seen";
    if (ab === "Deployed") push("dn", "Airbags deployed: kills whole-car flip economics; verify which intact bags remain before parting.");
    else if (ab === "Not deployed") push("up", "Airbags not deployed: steering wheel & passenger dash airbags remain intact/pullable (or supports Flip Whole).");
    if (e.reuseCount > 1) push("fl", `${e.reuseCount} duplicate units on your lot share this platform family — stock the cleanest body panels & verify mileage on each.`);
    return out.slice(0, 7);
  }
  function buildAd(c, item) {
    const b = item.b;
    const rawOem = typeof b.oem_part_number === "string" ? b.oem_part_number : "";
    const oem = (rawOem || "Verify stamped OEM #").trim();
    const fits = (b.fits_models && b.fits_models.length ? b.fits_models : [ymmSafe(c)]).join(", ");
    const shortN = b.part_name.replace(/\s*\([^)]*\)/g, "").trim();
    const title = `OEM ${shortN} (${oem}) — Fits ${fits} | Halifax NS`;
    const body = [
      `Price: ${CAD(item.mid)} CAD (OEM Used — No aftermarket)`,
      `OEM Part # / Code: ${oem}`,
      `Pulled from: ${ymmSafe(c)} (${c.odometer_km ? c.odometer_km.toLocaleString("en-CA") + " km" : "km unverified"})`,
      `Compatible Vehicles: ${fits}`,
      `Condition: Grade ${item.grade}${b.cp_interchange_selected ? " — " + b.cp_interchange_selected : ""}`,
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
    const cls = e.verdict === "flip" ? "info" : e.verdict === "test" ? "warn" : e.verdict === "crush" ? "bad" : "good";
    const lbl = e.verdict === "flip" ? `Flip ${CAD(e.flipNetMid)}` : e.verdict === "test" ? `Test→Flip ${CAD(e.flipNetMid)}` : e.verdict === "crush" ? `Crush ${CAD(e.scrapWhole)}` : `Part ${CAD(e.netDismantle)}`;
    return `<span class="chip ${cls}" title="Halifax CAD valuation (editor only)">${lbl}</span>` + (e.reuseCount > 1 ? `<span class="chip">Dup ×${e.reuseCount}</span>` : "");
  }

  function carBaseHay(c, fam) {
    return [
      c.id,
      ymmSafe(c),
      c.vin?.v,
      c.plate,
      c.decoded?.trim,
      c.spec?.engine_code,
      c.spec?.transmission_code,
      c.colour,
      c.yard_spot,
      fam?.label,
    ].filter(Boolean).join(" ").toLowerCase();
  }

  function getCarSearchParts(c) {
    const cv = valuations.get(c.id);
    const famBenches = cv ? (benchmarks.get(cv.family_id) || []) : [];
    const v1Rows = verifiedByCar.get(c.id) || [];
    if (v1Rows.length > 0) {
      const benchByKey = new Map(famBenches.map(x => [String(x.part_key || "").toLowerCase(), x]));
      return v1Rows
        .filter(vp => vp.verified_status !== "Gone")
        .map(vp => {
          const ref = matchFamilyBenchmark(vp.part_key, benchByKey, famBenches);
          const fits = Array.isArray(ref?.fits_models) && ref.fits_models.length ? ref.fits_models : [];
          return {
            part_name: vp.part_name || "",
            part_key: vp.part_key || "",
            category: vp.category || "",
            oem_part_number: vp.oem_part_number || "",
            fits_models: fits,
            cp_ns_local_note: vp.cp_ns_local_note || "",
            status: vp.verified_status || "",
            price: v1PartPriceMid(vp),
          };
        });
    }
    return famBenches.map(b => ({
      part_name: b.part_name || "",
      part_key: b.part_key || "",
      category: b.category || "",
      oem_part_number: b.oem_part_number || "",
      fits_models: Array.isArray(b.fits_models) ? b.fits_models : [],
      cp_ns_local_note: b.cp_ns_local_note || "",
      status: "",
      price: Number(b.target_mid_cad || 0) || 0,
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

    const parts = getCarSearchParts(c);
    for (const p of parts) {
      const partHay = [
        p.part_name,
        p.part_key,
        p.category,
        p.oem_part_number,
        (p.fits_models || []).join(" "),
        p.cp_ns_local_note,
      ].filter(Boolean).join(" ").toLowerCase();
      const combined = baseHay + " " + partHay;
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
      const partHay = [
        item.b.part_name,
        item.b.part_key,
        item.b.category,
        item.b.oem_part_number,
        (item.b.fits_models || []).join(" "),
        item.b.cp_ns_local_note,
      ].filter(Boolean).join(" ").toLowerCase();
      const combined = baseHay + " " + partHay;
      if (!tokens.every(t => combined.includes(t))) continue;

      const fitMatch = (item.b.fits_models || []).find(f =>
        nonBaseTokens.some(t => String(f).toLowerCase().includes(t))
      ) || "";
      const oemMatch = nonBaseTokens.some(t => String(item.b.oem_part_number || "").toLowerCase().includes(t))
        ? String(item.b.oem_part_number || "")
        : "";
      hits.push({
        part: String(item.b.part_name || "").split("(")[0].trim(),
        fit: fitMatch || oemMatch || "",
        price: item.mid,
        status: item.b.verified_status || item.grade || "",
      });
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
      if (verdictFilter === "dismantle" && e.verdict !== "dismantle") return false;
      if (verdictFilter === "crush" && e.verdict !== "crush") return false;
    }
    if (tierFilter !== "all") {
      if (!e) return false;
      if (tierFilter === "dup" && e.reuseCount < 2) return false;
      if (["A", "B", "C"].includes(tierFilter) && (e.fam?.tier || "") !== tierFilter) return false;
    }
    return true;
  }

  function resetFilters() {
    verdictFilter = "all";
    tierFilter = "all";
  }

  function hasActiveFilter() {
    return verdictFilter !== "all" || tierFilter !== "all";
  }

  function sortScore(c, mode = "val") {
    if (!ctx?.isEditor() || !ready) return -1;
    const e = evalCar(c);
    if (!e) return -1;
    if (mode === "part") return e.netDismantle;
    if (mode === "reuse") return e.reuseCount * 100000 + e.bestCash;
    return e.bestCash;
  }

  function renderTable(list, pick, PATHS, STAGES, hasMoney, askingFn) {
    if (!ctx?.isEditor() || !ready) return "";
    const esc = ctx.esc;
    const rows = [...list];
    const rankPath = e => !e ? 9 : (e.verdict === "flip" ? 0 : e.verdict === "test" ? 1 : e.verdict === "dismantle" ? 2 : 3);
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
        ${th("rec", "Recommended Path")}
        ${th("scrap", "Scrap Floor", true)}
        ${th("part", "Net Part-Out (12-Mo)", true)}
        ${th("flip", "Flip Whole Net", true)}
        ${th("dup", "Family")}
        <th>Stage</th>
        <th>Your Decision</th>
      </tr></thead>
      <tbody>${rows.map(c => {
        const e = evalCar(c);
        const h = ctx.hero(c);
        const imgSrc = h ? ctx.img(h, "thumb") : "";
        const prim = c.damage?.primary || "None visible";
        const cls = !e ? "" : e.verdict === "flip" ? "info" : e.verdict === "test" ? "warn" : e.verdict === "crush" ? "bad" : "good";
        const recTxt = !e ? "Background / Unpriced" : e.verdict === "test" ? "Test → Flip Whole" : e.verdict === "flip" ? "Flip Whole" : e.verdict === "crush" ? "Crush / Scrap" : "Dismantle";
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
          <td><span class="chip ${cls}">${esc(recTxt)}</span></td>
          <td class="num">${e ? CAD(e.scrapWhole) : "<span style='color:var(--faint)'>—</span>"}</td>
          <td class="num" style="color:var(--good)">${e ? `<b>${CAD(e.netDismantle)}</b><small>Gross ${CAD(e.grossMid)}</small>` : "<span style='color:var(--faint)'>—</span>"}</td>
          <td class="num" style="color:${e?.flipViable ? "var(--info)" : "var(--faint)"}">${e?.flipViable ? `<b>${CAD(e.flipNetMid)}</b>` : "N/A"}</td>
          <td>${e ? `<span class="chip ${e.reuseCount > 1 ? "info" : ""}">${e.reuseCount > 1 ? `Dup ×${e.reuseCount}` : "Unique"}</span>` : "—"}</td>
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
    const maxScale = Math.max(e.scrapWhole, e.netDismantle, e.flipViable ? e.flipNetMid : 0, 4000);
    const topParts = [...e.parts].filter(x => x.selected && x.mid > 0).sort((a, b) => b.mid - a.mid).slice(0, 3);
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

    return `<article class="card val-card" data-id="${esc(c.id)}" tabindex="0" role="button" aria-label="${esc(ymmSafe(c))}">
      <div class="val-ph">
        ${imgSrc ? `<img loading="lazy" decoding="async" src="${imgSrc}" alt="${esc(ymmSafe(c))}">` : `<div class="val-noph">No lot photos yet (${esc(c.id)})</div>`}
        <div class="val-phgrad"></div>
        <span class="val-cbadge ${e.verdict}">${esc(e.verdictLabel)}</span>
        <span class="val-creuse">${e.reuseCount > 1 ? `Dup Family · ${e.reuseCount} cars` : `Tier ${esc(tier)} · ${e.parts.length} ${e.hasV1 ? "audited parts" : "live comps"}`}</span>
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
          <span class="chip ${isClean ? "good" : "bad"}">${esc(prim)}</span>
          <span class="chip ${bagsOk ? "good" : bagsBlown ? "bad" : ""}">${bagsOk ? "Airbags intact" : bagsBlown ? "Airbags deployed" : "Bags: " + esc(ab)}</span>
          <span class="chip info">Tier ${esc(tier)}</span>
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
            <span>${e.verdict === "flip" || e.verdict === "test" ? "Optimal Net Cash (If Runs Clean)" : e.verdict === "crush" ? "Scrap Floor (Best Path)" : "Est. 12-Mo Halifax Net Recovery"}</span>
            <b>${CAD(e.bestCash)} <small>CAD</small></b>
          </div>
          <div class="val-cmp3">
            <div><span class="cl">Scrap Floor</span><div class="ct"><i class="scrap" style="width:${Math.max(5, e.scrapWhole/maxScale*100)}%"></i></div><span class="cv">${CAD(e.scrapWhole)}</span></div>
            <div><span class="cl">Net Part-Out</span><div class="ct"><i class="part" style="width:${Math.max(5, e.netDismantle/maxScale*100)}%"></i></div><span class="cv" style="color:var(--good)">${CAD(e.netDismantle)}</span></div>
            <div><span class="cl">Flip Whole</span><div class="ct"><i class="flip" style="width:${e.flipViable ? Math.max(5, e.flipNetMid/maxScale*100) : 0}%"></i></div><span class="cv" style="color:${e.flipViable ? "var(--info)" : "var(--faint)"}">${e.flipViable ? CAD(e.flipNetMid) : "N/A"}</span></div>
          </div>
          <div class="val-top3">
            ${topParts.length ? topParts.map(x => `<span>${esc(x.b.part_name.split("(")[0].trim())} <b>${CAD(x.mid)}</b></span>`).join("") : `<span>Verify on lot / Scrap floor</span>`}
          </div>
        </div>

        <div class="val-ccta">
          <span>Selected gross: ${CAD(e.grossMid)} CAD</span>
          <span>Decision Gauge &amp; Price Bars &rarr;</span>
        </div>
      </div>
      ${window.LIVE?.cardBar?.(c) || ""}
    </article>`;
  }

  function renderHeader() {
    const on = Boolean(ctx?.isEditor() && ready);
    document.body.classList.toggle("has-val", on);
    if (!on) {
      document.getElementById("valHead")?.remove();
      document.getElementById("valTriage")?.remove();
      return;
    }
    const cars = ctx.getCars();
    const evals = cars.filter(c => c.sheet_match?.yard_id).map(c => ({ c, e: evalCar(c) })).filter(x => x.e);
    const totalBase = evals.reduce((s, x) => s + Math.max(x.e.scrapWhole, x.e.netDismantle), 0);
    const totalFlipUp = evals.reduce((s, x) => s + ((x.e.verdict === "flip" || x.e.verdict === "test") ? Math.max(0, x.e.flipNetMid - Math.max(x.e.scrapWhole, x.e.netDismantle)) : 0), 0);
    const totalScrap = evals.reduce((s, x) => s + x.e.scrapWhole, 0);
    const flipCnt = evals.filter(x => x.e.verdict === "flip" || x.e.verdict === "test").length;
    const dismCnt = evals.filter(x => x.e.verdict === "dismantle").length;
    const crushCnt = evals.filter(x => x.e.verdict === "crush").length;
    const dupCnt = evals.filter(x => x.e.reuseCount > 1).length;
    const tA = evals.filter(x => x.e.fam?.tier === "A").length;
    const tB = evals.filter(x => x.e.fam?.tier === "B").length;
    const tC = evals.filter(x => x.e.fam?.tier === "C").length;
    const ownedCnt = cars.filter(c => c.sheet_match?.yard_id).length;
    const otherCnt = cars.length - ownedCnt;
    const sheetVal = document.getElementById("fSheet")?.value ?? "in";
    let totalBench = 0;
    benchmarks.forEach(arr => totalBench += arr.length);
    let totalV1Parts = 0;
    verifiedByCar.forEach(arr => totalV1Parts += arr.length);

    const qIn = document.getElementById("q");
    if (qIn) qIn.placeholder = "Search unit, VIN, part (headlight, alternator, bumper), OEM #, or buyer model (Kona, Tucson, 370Z)...";

    let head = document.getElementById("valHead");
    if (!head) {
      head = document.createElement("div");
      head.id = "valHead";
      document.getElementById("stats")?.insertAdjacentElement("afterend", head);
    }
    const isMob = window.innerWidth <= 700;
    const isTopEconOpen = !isMob || Boolean(topEconOpen);
    const fmtEconSummary = () => `Assumptions: ${Math.round(ECON.sellThrough*100)}% sell · $${ECON.laborRate}/h · $${ECON.scrapPerTonne}/t · +${CAD(ECON.flipHurdle)} flip`;
    head.innerHTML = `
      <div class="val-kpis">
        <button type="button" class="val-kpi acc ${verdictFilter==="all" && tierFilter==="all"?"on":""}" data-vtf="all"><b>${CAD(totalBase)}</b><span>Verified Salvage (${evals.length})</span><small>${CAD(totalScrap)} scrap floor</small></button>
        <button type="button" class="val-kpi ${verdictFilter==="flip"?"on":""}" data-vtf="flip"><b>+${CAD(totalFlipUp)}</b><span>Flip Upside (${flipCnt})</span><small>If clean ≥+${CAD(ECON.flipHurdle)}</small></button>
        <button type="button" class="val-kpi ${verdictFilter==="dismantle"?"on":""}" data-vtf="dismantle"><b>${dismCnt} <small style="display:inline;color:var(--mute)">cars</small></b><span>Dismantle</span><small>Live Car-Part comps</small></button>
        <button type="button" class="val-kpi ${verdictFilter==="crush"?"on":""}" data-vtf="crush"><b>${crushCnt} <small style="display:inline;color:var(--mute)">cars</small></b><span>Crush Floor</span><small>Save bay hours</small></button>
        <button type="button" class="val-kpi ${tierFilter==="dup"?"on":""}" data-vtier="dup"><b>${(totalV1Parts || totalBench).toLocaleString("en-CA")} ${totalV1Parts ? "Audited" : "Live"}</b><span>${totalV1Parts ? "Audited Parts" : "Car-Part Comps"}</span><small>${families.size} families · ${dupCnt} dups</small></button>
      </div>
      <details class="val-econ-wrap" id="vTopEconDet" ${isTopEconOpen ? "open" : ""}>
        <summary class="val-econ-sum"><span id="vTopEconSum">${fmtEconSummary()}</span><em>Adjust ▾</em></summary>
        <div class="val-econ">
          <span class="val-et">Halifax Live Assumptions</span>
          <label>Sell-Through <input id="vTopSell" type="range" min="35" max="85" step="5" value="${Math.round(ECON.sellThrough*100)}"> <b>${Math.round(ECON.sellThrough*100)}%</b></label>
          <label>Labor <input id="vTopLab" type="range" min="0" max="85" step="5" value="${ECON.laborRate}"> <b>$${ECON.laborRate}/hr</b></label>
          <label>Scrap <input id="vTopScr" type="range" min="160" max="320" step="10" value="${ECON.scrapPerTonne}"> <b>$${ECON.scrapPerTonne}/t</b></label>
          <label>Flip Hurdle <input id="vTopHurd" type="range" min="1000" max="5000" step="500" value="${ECON.flipHurdle}"> <b>+${CAD(ECON.flipHurdle)}</b></label>
          <button type="button" class="ib" id="vTopReset" style="height:30px;font-size:12px;padding:0 10px">Reset</button>
          <span class="val-efx">Halifax, NS (B3K 1A1) · Editor Only</span>
        </div>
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
    head.querySelectorAll("[data-vtier]").forEach(b => b.onclick = () => {
      tierFilter = tierFilter === b.dataset.vtier ? "all" : b.dataset.vtier;
      const fs = document.getElementById("fSheet"); if (fs) fs.value = "in";
      ctx.render();
    });
    const wire = (id, fn, fmt) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.oninput = ev => {
        const v = +ev.target.value; fn(v);
        const b = el.nextElementSibling; if (b) b.textContent = fmt(v);
        const sumEl = document.getElementById("vTopEconSum"); if (sumEl) sumEl.textContent = fmtEconSummary();
      };
      el.onchange = () => { saveEconLocal(); ctx.render(); };
    };
    wire("vTopSell", v => ECON.sellThrough = v / 100, v => v + "%");
    wire("vTopLab", v => ECON.laborRate = v, v => "$" + v + "/hr");
    wire("vTopScr", v => ECON.scrapPerTonne = v, v => "$" + v + "/t");
    wire("vTopHurd", v => ECON.flipHurdle = v, v => "+" + CAD(v));
    const rst = document.getElementById("vTopReset");
    if (rst) rst.onclick = () => { ECON.sellThrough = 0.60; ECON.laborRate = 45; ECON.scrapPerTonne = 220; ECON.flipHurdle = 3000; saveEconLocal(); ctx.render(); };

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
        ${[["all", `All (${evals.length})`], ["flip", `Test → Flip (${flipCnt})`], ["dismantle", `Dismantle (${dismCnt})`], ["crush", `Crush (${crushCnt})`]]
          .map(([k, lbl]) => `<button type="button" class="val-tpill" data-vtf="${k}" aria-pressed="${verdictFilter===k}">${lbl}</button>`).join("")}
      </div>
      <div class="val-pgroup" style="margin-left:auto">
        ${[["all", "All Tiers"], ["A", `Tier A (${tA})`], ["B", `Tier B (${tB})`], ["C", `Tier C (${tC})`], ["dup", `Duplicates (${dupCnt})`]]
          .map(([k, lbl]) => `<button type="button" class="val-tpill" data-vtier="${k}" aria-pressed="${tierFilter===k}">${lbl}</button>`).join("")}
      </div>` : `<span style="font-size:12.5px;color:var(--mute);align-self:center">Out-Sheet background yard archive (${otherCnt} cars). Open any car → Summary tab to move it In-Sheet or link it to your ${families.size} priced platform families.</span>`}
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
      const ownedCnt = (ctx?.getCars?.() || []).filter(x => x.sheet_match?.yard_id).length;
      return `<div class="box"><h3>Halifax Valuation Engine <small>Live Comps · Editors only</small></h3>
        <p class="hint" style="margin:0">Valuation tables are not available right now${ownedCnt ? ` for your ${ownedCnt} In-Sheet cars` : ""}.</p></div>`;
    }
    const e = evalCar(c);
    if (!e) {
      return `<div class="box"><h3>Halifax Valuation <small>Not yet linked to a platform family</small></h3>
        <p class="hint" style="margin:0 0 12px">This car isn't linked to a live-priced platform family yet. Check if it already matches one of your ${families.size} live-priced platform families:</p>
        <button type="button" class="ib pri" id="vCheckFam">Check Existing ${families.size} Platform Families</button>
        <div id="vFamRes" class="hint"></div></div>`;
    }
    const maxBar = Math.max(e.scrapWhole, e.netDismantle, e.flipViable ? e.flipNetMid : 0, 5000);
    const flipWins = e.verdict === "flip" || e.verdict === "test";
    const rows = e.parts.filter(x => partFilter === "all" ? true : partFilter === "p1" ? x.b.pull_priority === "P1" : partFilter === "cross" ? x.b.cross_model : true);
    const simCtrls = [
      ["engine", "Engine Start / Compression", [["untested", "Untested"], ["good", "Runs Clean (+18%)"], ["bad", "Knocking / Seized (Core)"]]],
      ["trans", "Transmission Shift", [["untested", "Untested"], ["good", "Shifts Clean (+12%)"], ["bad", "Slipping / Bad"]]],
      ["title", "Title & Tow Lien", [["unchecked", "Unchecked"], ["clear", "Clear Title"], ["blocked", "Lien Blocked"]]],
      ["rust", "NS Rust & MVI", [["unchecked", "Unchecked"], ["clean", "Solid Rockers (-$400)"], ["needs_work", "Needs Work (+$1.2k)"], ["rotted", "Rotted Out (Kills Flip)"]]],
    ];

    const isMob = window.innerWidth <= 700;
    const isModEconOpen = !isMob || Boolean(modalEconOpen);
    const isModSimOpen = !isMob || Boolean(modalSimOpen);
    const econTxt = `Assumptions: ${Math.round(ECON.sellThrough*100)}% · $${ECON.laborRate}/h · $${ECON.scrapPerTonne}/t · +${CAD(ECON.flipHurdle)} flip`;
    return `
      <details class="val-econ-wrap" id="vModEconDet" ${isModEconOpen ? "open" : ""}>
        <summary class="val-econ-sum"><span id="vModEconSum">${econTxt}</span><em>Adjust ▾</em></summary>
        <div class="val-econ">
          <span class="val-et">Halifax Assumptions</span>
          <label>Sell-Through <input id="vSlSell" type="range" min="35" max="85" step="5" value="${Math.round(ECON.sellThrough*100)}"> <b>${Math.round(ECON.sellThrough*100)}%</b></label>
          <label>Labor <input id="vSlLab" type="range" min="0" max="85" step="5" value="${ECON.laborRate}"> <b>$${ECON.laborRate}/hr</b></label>
          <label>Scrap <input id="vSlScr" type="range" min="160" max="320" step="10" value="${ECON.scrapPerTonne}"> <b>$${ECON.scrapPerTonne}/t</b></label>
          <label>Flip Hurdle <input id="vSlHurd" type="range" min="1000" max="5000" step="500" value="${ECON.flipHurdle}"> <b>+${CAD(ECON.flipHurdle)}</b></label>
          <button type="button" class="ib" id="vModReset" style="height:30px;font-size:12px;padding:0 10px">Reset</button>
        </div>
      </details>

      <div class="split val-msplit">
        <div>
          <div class="box val-gbox">
            <h3>Decision Gauge <small>Halifax Comps · Verify on lot</small></h3>
            ${gaugeSVG(e.gaugeDeg, e.verdict)}
            <div><span class="val-vbadge ${e.verdict}">${esc(e.verdictLabel)}</span></div>
            <div class="val-big">${CAD(e.bestCash)} <small>CAD est. net</small></div>
            <p class="val-sub">${esc(e.verdictReason)}</p>
            <div class="val-m3row">
              <div class="${e.verdict==="crush"?"on":""}"><span>Scrap</span><b>${CAD(e.scrapWhole)}</b></div>
              <div class="${e.verdict==="dismantle"?"on":""}"><span>Part-Out</span><b style="color:var(--good)">${CAD(e.netDismantle)}</b></div>
              <div class="${flipWins?"on flip":""}"><span>Flip Net</span><b style="color:${e.flipViable?"var(--info)":"var(--faint)"}">${e.flipViable ? CAD(e.flipNetMid) : "N/A"}</b></div>
            </div>
            <button type="button" class="ib pri val-applybtn" id="vApplyPath" style="margin-top:8px">Apply “${esc(e.recLivePath)}” to Car Path</button>

            <details class="val-sim" id="vModSimDet" ${isModSimOpen ? "open" : ""}>
              <summary class="val-simt"><span>Yard Diagnostic Simulator (Saves live)</span><em>Toggle ▾</em></summary>
              <div class="val-simbody">
                ${simCtrls.map(([k, lbl, opts]) => `
                  <div class="val-simg"><span>${lbl}</span>
                    <div class="seg">${opts.map(([v, t]) => `<button type="button" data-vsim="${k}" data-vval="${v}" aria-pressed="${e.sim[k] === v}">${t}</button>`).join("")}</div>
                  </div>`).join("")}
              </div>
            </details>
          </div>

          <div class="box">
            <h3>Duplicate Cars Already in Your Yard <small>${e.reuseCount} unit${e.reuseCount > 1 ? "s" : ""} share pricing</small></h3>
            <div style="font-weight:700;font-size:14px;margin-bottom:8px">${esc(e.fam?.label || e.cv.family_id)}</div>
            <div class="summary">
              <span class="chip path">${esc(c.id)} (this car)</span>
              ${e.siblings.map(sid => `<button type="button" class="chip info" data-vjump="${esc(sid)}">${esc(sid)} →</button>`).join("")}
            </div>
            <div style="margin-top:10px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding-top:8px;border-top:1px solid var(--line);font-size:12.5px;color:var(--mute)">
              <span>Your own yard duplicates — not full buyer interchange.</span>
              <button type="button" class="ib" data-go="Interchange" style="height:32px;font-size:12.5px">Full Buyer Interchange →</button>
            </div>
          </div>
        </div>

        <div>
          <div class="box val-e3box">
            <h3>3-Way Cash Comparison (Halifax CAD)</h3>
            <div class="val-e3">
              <div class="val-ec ${e.verdict === "crush" ? "win" : ""}">
                <div><span>1. Crush / Scrap Floor</span><b>${CAD(e.scrapWhole)}</b></div>
                <div class="val-ebar"><i style="width:${Math.max(5, e.scrapWhole/maxBar*100)}%;background:#9e9a91"></i></div>
                <small>~${e.weight}t × $${ECON.scrapPerTonne}/t + cat/battery floor (0 shop hrs).</small>
              </div>
              <div class="val-ec ${e.verdict === "dismantle" ? "win" : ""}">
                <div><span>2. Dismantle &amp; Part Out (12-Mo Net)</span><b style="color:var(--good)">${CAD(e.netDismantle)}</b></div>
                <div class="val-ebar"><i style="width:${Math.max(5, e.netDismantle/maxBar*100)}%;background:#23753a"></i></div>
                <small>${e.selCount} selected live benchmarks gross ${CAD(e.grossMid)} × ${Math.round(ECON.sellThrough*100)}% = ${CAD(e.recMid)} − ${CAD(e.laborCost)} labor (${e.selHrs.toFixed(1)}h) + ${CAD(e.strippedHulk)} hulk.</small>
              </div>
              <div class="val-ec ${flipWins ? "win flip" : ""}">
                <div><span>3. Flip Whole (Halifax Market)</span><b style="color:${e.flipViable ? "var(--info)" : "var(--faint)"}">${e.flipViable ? CAD(e.flipNetMid) : "Not Viable"}</b></div>
                <div class="val-ebar"><i style="width:${e.flipViable ? Math.max(5, e.flipNetMid/maxBar*100) : 0}%;background:#1f4e8c"></i></div>
                <small>${esc(e.cv.flip_note || "See damage/age gate.")} ${e.flipViable ? `<b>Net band: ${e.flipNetRange}</b>.` : ""}</small>
              </div>
            </div>
          </div>

          <div class="box">
            <h3>Yard Audit &amp; Market Signals <small>Live Car-Part scarcity, damage &amp; yard checks</small></h3>
            <ul class="val-aud">${buildSignals(c, e).map(a => `<li><span class="val-ab ${a.kind}">${a.kind === "up" ? "+ SIGNAL" : a.kind === "dn" ? "− SKIP/DMG" : "! CHECK"}</span><span>${esc(a.text)}</span></li>`).join("")}</ul>
          </div>
        </div>
      </div>

      <div class="box">
        <div class="val-pullsum">
          <div><span>Pull Plan Selected</span><b>${e.selCount} / ${e.parts.length} parts</b></div>
          <div><span>Est. Pull Time</span><b>${e.selHrs.toFixed(1)} hrs <small>(${CAD(e.laborCost)})</small></b></div>
          <div><span>Selected Gross</span><b>${CAD(e.grossMid)}</b></div>
          <div><span>12-Mo Recovery (${Math.round(ECON.sellThrough*100)}%)</span><b>${CAD(e.recMid)}</b></div>
          <div><span>Est. Net After Labor</span><b class="grn">${CAD(e.netDismantle)}</b></div>
        </div>
        <div class="val-phdr">
          <h3 style="margin:0">${e.hasV1 ? "Audited Parts &amp; Live Car-Part.com Canada Price Bars" : "Live Car-Part.com Canada Price Bars"} <small>${e.parts.length} ${e.hasV1 ? "discrete audited parts" : "benchmarked assemblies"} · Halifax NS (B3K 1A1)</small></h3>
          <div class="summary">
            <button type="button" class="ib" data-vpf="all" aria-pressed="${partFilter==="all"}" style="height:32px;font-size:12.5px">All (${e.parts.length})</button>
            <button type="button" class="ib" data-vpf="p1" aria-pressed="${partFilter==="p1"}" style="height:32px;font-size:12.5px">Pull 1st</button>
            <button type="button" class="ib" data-vpf="cross" aria-pressed="${partFilter==="cross"}" style="height:32px;font-size:12.5px">Fits Other Models</button>
          </div>
        </div>
        <div class="val-plist">
          ${rows.map(item => {
            const b = item.b, bidStr = String(b.id), ad = buildAd(c, item), isOpen = openAds.has(bidStr);
            const caCnt = Number(b.cp_listings_canada || 0);
            const scarce = caCnt > 0 && caCnt <= 25 ? `<em class="val-sc">SCARCE · ${caCnt} IN CA</em>` : `<em class="val-cnt">${caCnt} in CA</em>`;
            const barNote = b.cp_ns_local_note
              ? `<b>NS Local:</b> ${esc(b.cp_ns_local_note)}`
              : (item.hit.note ? `<b>Audit:</b> ${esc(item.hit.note)}` : `<b>Channel:</b> ${esc(b.best_channel || "Halifax Local")}`);
            const gradeCls = item.grade.startsWith("A") ? "good" : item.grade.startsWith("D") || item.grade.includes("Core") ? "bad" : item.grade.includes("Suspect") ? "warn" : "info";
            return `<div class="val-pcard ${item.selected ? "" : "off"}">
              <div class="val-ptop">
                <input type="checkbox" class="val-pchk" data-vpchk="${esc(b.part_key)}" ${item.selected ? "checked" : ""} aria-label="Include ${esc(b.part_name)}">
                <div class="val-pinfo">
                  <div class="val-phead-m">
                    <div class="val-pname">${esc(b.part_name)}</div>
                    <div class="val-ptgt-m"><b>${CAD(item.mid)}</b><span>${esc(item.grade)} · ${item.hrs}h</span></div>
                  </div>
                  <div class="val-pmeta">
                    <span class="chip path">${esc(PULL_LABEL[b.pull_priority] || b.pull_priority)}</span>
                    <span class="chip good val-hide-m">${b._v1 ? "Audited" : "Live Car-Part"}</span>
                    <span class="chip ${gradeCls} val-hide-m">${esc(item.grade)}</span>
                    <span class="chip val-hide-m">${item.hrs}h</span>
                    ${caCnt > 0 && caCnt <= 25 ? `<span class="chip warn">Scarce: ${caCnt} in CA</span>` : `<span class="chip val-only-m">${caCnt} in CA</span>`}
                  </div>
                </div>
              </div>
              <div class="val-pbar-col">${barHTML(Number(b.cp_low_cad||0), Number(b.cp_median_cad||0), Number(b.cp_high_cad||0), Number(b.cp_ns_local_pin_cad||0), barNote, scarce)}</div>
              <div class="val-ptgt"><b>${CAD(item.mid)}</b><span>${CAD(item.lo)} – ${CAD(item.hi)}</span>${b.demand_est ? `<em>${esc(b.demand_est)} demand</em>` : ""}</div>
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
    if (!e) return `<div class="box"><h3>Buyer Interchange</h3><p class="hint" style="margin:0">Not linked to a priced platform family yet. Open the Summary tab to check existing families.</p></div>`;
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
          <thead><tr><th>Assembly</th><th>OEM # / Tag</th><th>Fits (Real Buyer Market)</th><th>Interchange / Watchout</th><th style="text-align:right">Est. CAD</th></tr></thead>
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
    // Persist mobile accordion state across redraws so tapping simulator or sliders never snaps shut
    const modEconDet = dlg.querySelector("#vModEconDet");
    if (modEconDet) modEconDet.ontoggle = () => { modalEconOpen = modEconDet.open; };
    const modSimDet = dlg.querySelector("#vModSimDet");
    if (modSimDet) modSimDet.ontoggle = () => { modalSimOpen = modSimDet.open; };
    const fmtModEcon = () => `Assumptions: ${Math.round(ECON.sellThrough*100)}% · $${ECON.laborRate}/h · $${ECON.scrapPerTonne}/t · +${CAD(ECON.flipHurdle)} flip`;
    // Live assumptions sliders — smooth live readout on drag, re-render on release so iPhone thumb never drops!
    const wireSl = (id, fn, fmt) => {
      const el = dlg.querySelector("#" + id);
      if (!el) return;
      el.oninput = ev => {
        const v = +ev.target.value; fn(v);
        const b = el.nextElementSibling; if (b) b.textContent = fmt(v);
        const s = dlg.querySelector("#vModEconSum"); if (s) s.textContent = fmtModEcon();
      };
      el.onchange = () => { saveEconLocal(); ctx.redraw(c); };
    };
    wireSl("vSlSell", v => ECON.sellThrough = v / 100, v => v + "%");
    wireSl("vSlLab", v => ECON.laborRate = v, v => "$" + v + "/hr");
    wireSl("vSlScr", v => ECON.scrapPerTonne = v, v => "$" + v + "/t");
    wireSl("vSlHurd", v => ECON.flipHurdle = v, v => "+" + CAD(v));
    const modRst = dlg.querySelector("#vModReset");
    if (modRst) modRst.onclick = () => { ECON.sellThrough = 0.60; ECON.laborRate = 45; ECON.scrapPerTonne = 220; ECON.flipHurdle = 3000; saveEconLocal(); ctx.redraw(c); };

    // Apply recommended path button
    const ap = dlg.querySelector("#vApplyPath");
    if (ap) ap.onclick = () => { const e = evalCar(c); if (e) ctx.quick(c.id, { path: e.recLivePath }, `Path set to ${e.recLivePath}`); };

    // Persistent 4-switch Yard Simulator -> saves to Supabase car_valuations.sim_state
    dlg.querySelectorAll("[data-vsim]").forEach(b => b.onclick = async () => {
      const cv = valuations.get(c.id); if (!cv) return;
      const nextSim = { ...(cv.sim_state || {}), [b.dataset.vsim]: b.dataset.vval };
      cv.sim_state = nextSim;
      ctx.redraw(c);
      const { error } = await sb.from("car_valuations").update({ sim_state: nextSim, updated_at: new Date().toISOString() }).eq("car_id", c.id);
      ctx.toast(error ? ctx.why(error) : "Diagnostic saved");
    });

    // Pull checkboxes -> saves to Supabase car_valuations.pull_overrides
    dlg.querySelectorAll("[data-vpchk]").forEach(cb => cb.onchange = async () => {
      const cv = valuations.get(c.id); if (!cv) return;
      const nextOv = { ...(cv.pull_overrides || {}), [cb.dataset.vpchk]: cb.checked };
      cv.pull_overrides = nextOv;
      ctx.redraw(c);
      const { error } = await sb.from("car_valuations").update({ pull_overrides: nextOv, updated_at: new Date().toISOString() }).eq("car_id", c.id);
      if (error) ctx.toast(ctx.why(error));
    });

    // Part filter pills, Ad drawers, Save OEM #, Copy Ad, Jump to sibling car
    dlg.querySelectorAll("[data-vpf]").forEach(b => b.onclick = () => { partFilter = b.dataset.vpf; ctx.redraw(c); });
    dlg.querySelectorAll("[data-vad]").forEach(b => b.onclick = () => { const id = String(b.dataset.vad); openAds.has(id) ? openAds.delete(id) : openAds.add(id); ctx.redraw(c); });
    // Live Ad preview update while typing Stamped OEM #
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
      if (!item?.b?._v1) {
        return ctx.toast("Read-only fallback benchmark — OEM # can only be saved on audited parts.");
      }
      let { error } = await sb.from("car_verified_parts").update({ oem_part_number: val, updated_at: new Date().toISOString() }).eq("id", item.b.id);
      if (error && /updated_at/i.test(String(error.message || ""))) {
        ({ error } = await sb.from("car_verified_parts").update({ oem_part_number: val }).eq("id", item.b.id));
      }
      if (error) return ctx.toast(ctx.why(error));
      const row = (verifiedByCar.get(c.id) || []).find(x => String(x.id) === bid);
      if (row) row.oem_part_number = val || "";
      ctx.toast("OEM # saved to audited part");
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

    // Interchange cross-only toggle
    const icA = dlg.querySelector("#vIcAll"), icC = dlg.querySelector("#vIcCross");
    if (icA) icA.onclick = () => { icCrossOnly = false; ctx.redraw(c); };
    if (icC) icC.onclick = () => { icCrossOnly = true; ctx.redraw(c); };

    // Check existing platform families for unpriced cars
    const cf = dlg.querySelector("#vCheckFam");
    if (cf) cf.onclick = async () => {
      const resEl = dlg.querySelector("#vFamRes");
      resEl.textContent = `Checking ${families.size} platform families…`;
      const yr = +(String(c.decoded?.year || c.decoded?.year_est || "").match(/\d{4}/) || [0])[0] || null;
      const { data, error } = await sb.rpc("find_platform_family", { p_make: c.decoded?.make || "", p_model: c.decoded?.model || "", p_year: yr, p_engine_code: c.spec?.engine_code || null });
      if (error) { resEl.textContent = ctx.why(error); return; }
      if (!data?.length) { resEl.textContent = "No matching platform family yet — this model will need a fresh Car-Part lookup."; return; }
      const top = data[0];
      resEl.innerHTML = `Match found: <b>${ctx.esc(top.label)}</b> (${top.benchmarked_parts} live benchmarks). <button type="button" class="ib pri" id="vLinkFam" style="height:32px;font-size:12.5px;margin-left:8px">Link This Car</button>`;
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
