/* Excel Auto Salvage — Public Buyer Catalog Application */
(function () {
  "use strict";

  const PAGE_FETCH_SIZE = 1000;
  const PARTS_RENDER_PAGE = 60;
  const SEARCH_DEBOUNCE_MS = 120;

  const CATEGORY_ORDER = [
    "Body & Doors",
    "Drivetrain",
    "Lighting",
    "Electrical & Modules",
    "Interior & SRS",
    "Wheels & Tires",
    "Suspension & Steering",
    "Catalytic & Core",
    "Other"
  ];

  const state = {
    loading: true,
    error: null,
    vehicles: [],
    vehiclesById: new Map(),
    parts: [],
    partsById: new Map(),
    partsByCarId: new Map(),

    // Global controls
    mode: "vehicles", // "vehicles" | "parts"
    query: "",
    tokens: [],

    // Vehicle filters
    vStat: "all", // "all" | "pulled" | "recent"
    vMake: "",
    vSort: "newest",

    // Parts filters
    pCategory: "",
    pAvail: "",
    pMake: "",
    pSort: "pulled",
    pVisibleCount: PARTS_RENDER_PAGE,

    // Active modals
    activeVehicleId: null,
    vmPhotoIndex: 0,
    vmPartQuery: "",
    vmPartCategory: "",
    quoteContext: null, // { vehicle, part }
    pushedModalHash: false,
    lastFocusEl: null
  };

  let sbClient = null;
  let searchTimer = null;
  let toastTimer = null;

  // ==================== DOM References ====================
  const $ = (id) => document.getElementById(id);

  const els = {
    brandHome: $("brandHome"),
    brandName: $("brandName"),
    brandLocation: $("brandLocation"),
    liveInventoryPill: $("liveInventoryPill"),
    heroHours: $("heroHours"),
    footerBusiness: $("footerBusiness"),
    footerLocation: $("footerLocation"),
    footerHours: $("footerHours"),
    footerGeneralInquiry: $("footerGeneralInquiry"),

    globalSearch: $("globalSearch"),
    clearGlobalSearch: $("clearGlobalSearch"),
    quickTerms: $("quickTerms"),

    tabVehicles: $("tabVehicles"),
    tabParts: $("tabParts"),
    tabVehiclesCount: $("tabVehiclesCount"),
    tabPartsCount: $("tabPartsCount"),
    resultsCount: $("resultsCount"),
    resetFiltersBtn: $("resetFiltersBtn"),

    vehicleFiltersRow: $("vehicleFiltersRow"),
    partsFiltersRow: $("partsFiltersRow"),
    statAllCount: $("statAllCount"),
    statPulledCount: $("statPulledCount"),
    statRecentCount: $("statRecentCount"),
    vehicleMakeFilter: $("vehicleMakeFilter"),
    vehicleSort: $("vehicleSort"),

    partCategoryPills: $("partCategoryPills"),
    partAvailFilter: $("partAvailFilter"),
    partMakeFilter: $("partMakeFilter"),
    partSort: $("partSort"),

    catalogStage: $("catalogStage"),

    // Vehicle Modal
    vmBackdrop: $("vehicleModalBackdrop"),
    vmTitle: $("vmTitle"),
    vmHeadBadges: $("vmHeadBadges"),
    vmInquireBtn: $("vmInquireBtn"),
    vmCloseBtn: $("vmCloseBtn"),
    vmBody: $("vmBody"),
    vmMainPhoto: $("vmMainPhoto"),
    vmNoPhoto: $("vmNoPhoto"),
    vmPrevPhoto: $("vmPrevPhoto"),
    vmNextPhoto: $("vmNextPhoto"),
    vmPhotoCaption: $("vmPhotoCaption"),
    vmOpenFull: $("vmOpenFull"),
    vmThumbs: $("vmThumbs"),
    vmSpecsGrid: $("vmSpecsGrid"),
    vmSpecsSection: $("vmSpecsSection"),
    vmPartsHeading: $("vmPartsHeading"),
    vmPartsSub: $("vmPartsSub"),
    vmPartSearch: $("vmPartSearch"),
    vmCatPills: $("vmCatPills"),
    vmPartsList: $("vmPartsList"),

    // Quote Modal
    qmBackdrop: $("quoteModalBackdrop"),
    qmTitle: $("qmTitle"),
    qmCloseBtn: $("qmCloseBtn"),
    qmSummary: $("qmSummary"),
    qmBuyerVehicle: $("qmBuyerVehicle"),
    qmBuyerNote: $("qmBuyerNote"),
    qmRefBadge: $("qmRefBadge"),
    qmMessagePreview: $("qmMessagePreview"),
    qmCopyBtn: $("qmCopyBtn"),
    qmDirectLinks: $("qmDirectLinks"),

    toast: $("toast")
  };

  // ==================== Escaping & URL Safety ====================
  function esc(val) {
    if (val === null || val === undefined) return "";
    return String(val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeHttpUrl(raw) {
    if (!raw || typeof raw !== "string") return "";
    const trimmed = raw.trim();
    if (!/^https?:\/\//i.test(trimmed)) return "";
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
      return parsed.href;
    } catch (_) {
      return "";
    }
  }

  function photoUrl(storagePath) {
    if (!storagePath || typeof storagePath !== "string") return "";
    const base = (window.SB && window.SB.url ? String(window.SB.url) : "").replace(/\/+$/, "");
    if (!base) return "";
    const clean = storagePath.replace(/^\/+/, "");
    const encoded = clean
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    return `${base}/storage/v1/object/public/photos/${encoded}`;
  }

  // ==================== Formatting Helpers ====================
  function parseYearNum(yearVal) {
    if (!yearVal) return 0;
    const match = String(yearVal).match(/\b(19|20)\d{2}\b/);
    return match ? parseInt(match[0], 10) : 0;
  }

  function isRecentVehicle(v) {
    return v._yearNum >= 2018;
  }

  function formatVehicleTitle(v) {
    if (!v) return "Donor Vehicle";
    const main = [v.year, v.make, v.model].filter(Boolean).join(" ").trim();
    if (main) {
      return v.trim ? `${main} ${v.trim}` : main;
    }
    // Graceful public fallback if year/make/model are not yet populated (never exposes raw YD-/NS- IDs)
    const parts = [];
    if (v.colour) parts.push(v.colour);
    if (v.body_class) parts.push(v.body_class);
    else parts.push("Donor Vehicle");
    return parts.join(" ");
  }

  function formatVehicleShortTitle(v) {
    if (!v) return "Donor Vehicle";
    const main = [v.year, v.make, v.model].filter(Boolean).join(" ").trim();
    if (main) return main;
    if (v.engine_code) return `${v.colour ? v.colour + " " : ""}Donor (${v.engine_code})`;
    return `${v.colour ? v.colour + " " : ""}Donor Vehicle`;
  }

  function formatOdometer(km) {
    if (km === null || km === undefined || km === "") return "";
    const num = Number(km);
    if (!Number.isFinite(num) || num <= 0) return "";
    return `${num.toLocaleString("en-CA")} km`;
  }

  function formatPhotoType(type) {
    if (!type) return "Photo";
    const clean = String(type).replace(/[-_]+/g, " ").trim();
    return clean.charAt(0).toUpperCase() + clean.slice(1);
  }

  function formatCondition(grade) {
    if (!grade) return "";
    const s = String(grade).trim();
    if (!s) return "";
    if (/^[A-C]\s*·/i.test(s)) return `Grade ${s}`;
    return s;
  }

  function isPulled(part) {
    return part && part.availability === "In Stock (Pulled)";
  }

  function getVehicleCover(v) {
    if (!v || !Array.isArray(v.photos) || v.photos.length === 0) return "";
    const first = v.photos[0];
    return photoUrl(first.thumb_path || first.full_path);
  }

  function getPartThumb(part, vehicle) {
    if (part && Array.isArray(part.part_photos) && part.part_photos.length > 0) {
      const p0 = part.part_photos[0];
      const u = safeHttpUrl(p0 && (p0.thumb || p0.url));
      if (u) return u;
    }
    return getVehicleCover(vehicle);
  }

  function tokenize(str) {
    return String(str || "")
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  }

  const SEARCH_SYNONYMS = {
    headlight: ["headlight", "headlamp"],
    headlights: ["headlight", "headlamp"],
    headlamp: ["headlamp", "headlight"],
    headlamps: ["headlamp", "headlight"],
    taillight: ["taillight", "taillamp", "tail light", "tail lamp"],
    taillights: ["taillight", "taillamp", "tail light", "tail lamp"],
    taillamp: ["taillamp", "taillight"],
    taillamps: ["taillamp", "taillight"],
    ecu: ["ecu", "ecm", "computer"],
    ecm: ["ecm", "ecu", "computer"],
    computer: ["computer", "ecm", "ecu", "srs"],
    trans: ["trans", "transmission", "gearbox", "cvt"],
    gearbox: ["gearbox", "transmission", "trans"],
    motor: ["motor", "engine"],
    rim: ["rim", "wheel", "wheels"],
    rims: ["rim", "wheel", "wheels"],
    wheel: ["wheel", "wheels", "rim"],
    wheels: ["wheels", "wheel", "rim"],
    trunk: ["trunk", "lid", "gate", "tailgate", "hatch", "liftgate"],
    tailgate: ["tailgate", "lid", "gate", "liftgate", "trunk"],
    liftgate: ["liftgate", "lid", "gate", "tailgate", "hatch"],
    hatch: ["hatch", "lid", "gate", "liftgate"],
    cat: ["cat", "catalytic"],
    converter: ["converter", "catalytic"],
    ac: ["ac", "a/c", "compressor", "condenser"],
    rad: ["rad", "radiator"],
    speedometer: ["speedometer", "cluster", "gauge"],
    stereo: ["stereo", "radio", "screen", "infotainment"],
    shock: ["shock", "strut", "knuckle"],
    shocks: ["shock", "strut", "knuckle"],
    diff: ["diff", "differential", "carrier"],
    driver: ["driver", "lh", "left", "fl"],
    passenger: ["passenger", "rh", "right", "fr"]
  };

  function matchesAllTokens(haystack, tokens) {
    if (!tokens.length) return true;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const alts = SEARCH_SYNONYMS[tok];
      if (alts) {
        let hit = false;
        for (let j = 0; j < alts.length; j++) {
          if (haystack.indexOf(alts[j]) !== -1) { hit = true; break; }
        }
        if (!hit) return false;
      } else if (haystack.indexOf(tok) === -1) {
        return false;
      }
    }
    return true;
  }

  function sortCategories(cats) {
    return cats.slice().sort((a, b) => {
      const ia = CATEGORY_ORDER.indexOf(a);
      const ib = CATEGORY_ORDER.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });
  }

  // ==================== Data Loading (Paginated) ====================
  async function fetchAllRows(table, selectCols, orderCol) {
    const all = [];
    let from = 0;
    while (true) {
      const { data, error } = await sbClient
        .from(table)
        .select(selectCols)
        .order(orderCol, { ascending: true })
        .range(from, from + PAGE_FETCH_SIZE - 1);

      if (error) {
        throw new Error(`${table}: ${error.message || "Unable to fetch rows"}`);
      }
      const batch = Array.isArray(data) ? data : [];
      all.push(...batch);
      if (batch.length < PAGE_FETCH_SIZE) break;
      from += PAGE_FETCH_SIZE;
    }
    return all;
  }

  function indexCatalogData(rawVehicles, rawParts) {
    const vehiclesById = new Map();
    const partsByCarId = new Map();

    const vehicles = rawVehicles.map((v) => {
      const photos = Array.isArray(v.photos) ? v.photos : [];
      const title = formatVehicleTitle(v);
      const shortTitle = formatVehicleShortTitle(v);
      const yearNum = parseYearNum(v.year);

      const vehicleSearchText = [
        v.year,
        v.make,
        v.model,
        v.trim,
        v.body_class,
        v.colour,
        v.engine,
        v.engine_code,
        v.transmission,
        v.drive,
        v.primary_damage,
        v.status_label
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

      const enriched = {
        ...v,
        photos,
        parts_count: Number(v.parts_count) || 0,
        pulled_count: Number(v.pulled_count) || 0,
        _title: title,
        _shortTitle: shortTitle,
        _yearNum: yearNum,
        _vSearch: vehicleSearchText,
        _combinedSearch: vehicleSearchText
      };

      vehiclesById.set(enriched.id, enriched);
      partsByCarId.set(enriched.id, []);
      return enriched;
    });

    const parts = [];
    const partsById = new Map();
    for (let i = 0; i < rawParts.length; i++) {
      const p = rawParts[i];
      const v = vehiclesById.get(p.car_id);
      if (!v) continue;

      const fits = Array.isArray(p.fits_models) ? p.fits_models.filter(Boolean) : [];
      const partPhotos = Array.isArray(p.part_photos) ? p.part_photos : [];
      const partOnlySearch = [
        p.part_name,
        p.part_key ? String(p.part_key).replace(/_/g, " ") : "",
        p.category,
        p.oem_part_number,
        p.condition_grade,
        p.availability,
        fits.join(" ")
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

      const enrichedPart = {
        ...p,
        category: p.category || "Other",
        fits_models: fits,
        part_photos: partPhotos,
        _pulled: isPulled(p),
        _pSearch: partOnlySearch,
        _fullSearch: `${partOnlySearch} ${v._vSearch}`
      };

      parts.push(enrichedPart);
      partsById.set(enrichedPart.id, enrichedPart);
      partsByCarId.get(p.car_id).push(enrichedPart);
    }

    // Sort each car's parts: pulled first, then category order, then name
    for (const [carId, carParts] of partsByCarId.entries()) {
      carParts.sort((a, b) => {
        if (a._pulled !== b._pulled) return a._pulled ? -1 : 1;
        const ca = CATEGORY_ORDER.indexOf(a.category);
        const cb = CATEGORY_ORDER.indexOf(b.category);
        if (ca !== cb) return (ca === -1 ? 99 : ca) - (cb === -1 ? 99 : cb);
        return String(a.part_name).localeCompare(String(b.part_name));
      });

      const v = vehiclesById.get(carId);
      if (v) {
        // Keep counts accurate even if synced counts lag slightly
        if (!v.parts_count && carParts.length) v.parts_count = carParts.length;
        const pulledActual = carParts.filter((x) => x._pulled).length;
        if (pulledActual > v.pulled_count) v.pulled_count = pulledActual;

        const partsBlob = carParts.map((x) => x._pSearch).join(" ");
        v._combinedSearch = `${v._vSearch} ${partsBlob}`;
      }
    }

    state.vehicles = vehicles;
    state.vehiclesById = vehiclesById;
    state.parts = parts;
    state.partsById = partsById;
    state.partsByCarId = partsByCarId;
  }

  async function loadCatalog() {
    state.loading = true;
    state.error = null;
    renderSkeleton();

    try {
      if (!window.supabase || !window.SB || !window.SB.url || !window.SB.key) {
        throw new Error("Catalog configuration is missing.");
      }

      if (!sbClient) {
        sbClient = window.supabase.createClient(window.SB.url, window.SB.key, {
          auth: { persistSession: false, autoRefreshToken: false }
        });
      }

      const [vehicles, parts] = await Promise.all([
        fetchAllRows(
          "buyer_vehicles",
          "id,year,make,model,trim,body_class,colour,engine,engine_code,transmission,drive,odometer_km,primary_damage,status_label,photos,parts_count,pulled_count,updated_at",
          "id"
        ),
        fetchAllRows(
          "buyer_parts",
          "id,car_id,part_key,part_name,category,availability,condition_grade,oem_part_number,fits_models,part_photos,updated_at",
          "id"
        )
      ]);

      indexCatalogData(vehicles, parts);
      state.loading = false;

      populateFilterControls();
      updateHeaderCounts();
      renderAll();
      checkInitialHash();
    } catch (err) {
      state.loading = false;
      state.error = err && err.message ? err.message : "Could not load live inventory.";
      updateHeaderCounts();
      renderErrorState();
    }
  }

  // ==================== Filter Population & Header ====================
  function applyBranding() {
    const c = window.BUYER_CONTACT || {};
    const name = c.businessName || "Excel Auto Salvage";
    const loc = c.location || "Halifax, Nova Scotia";
    const hours = c.hours || "Mon–Fri · Halifax Pickup & Maritime Shipping";

    els.brandName.textContent = name;
    els.brandLocation.textContent = loc.replace("Nova Scotia", "NS");
    els.heroHours.textContent = hours;
    els.footerBusiness.textContent = name;
    els.footerLocation.textContent = loc;
    els.footerHours.textContent = hours;
  }

  function updateHeaderCounts() {
    if (state.error) {
      els.liveInventoryPill.innerHTML = `<span class="live-dot" style="background:#b45309;box-shadow:none" aria-hidden="true"></span><span>Inventory temporarily unavailable</span>`;
      return;
    }
    const vCount = state.vehicles.length;
    const pCount = state.parts.length;
    els.liveInventoryPill.innerHTML =
      `<span class="live-dot" aria-hidden="true"></span>` +
      `<span>${vCount.toLocaleString("en-CA")} Donor Vehicle${vCount === 1 ? "" : "s"} · ${pCount.toLocaleString("en-CA")} Parts Available</span>`;

    const pulledCars = state.vehicles.filter((v) => v.pulled_count > 0).length;
    const recentCars = state.vehicles.filter(isRecentVehicle).length;

    els.statAllCount.textContent = String(vCount);
    els.statPulledCount.textContent = String(pulledCars);
    els.statRecentCount.textContent = String(recentCars);
  }

  function populateFilterControls() {
    const makes = [...new Set(state.vehicles.map((v) => v.make).filter(Boolean))].sort((a, b) =>
      a.localeCompare(b)
    );

    const makeOptionsHtml =
      `<option value="">All Makes${makes.length ? ` (${makes.length})` : ""}</option>` +
      makes.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join("");

    els.vehicleMakeFilter.innerHTML = makeOptionsHtml;
    els.partMakeFilter.innerHTML = makeOptionsHtml;
    els.vehicleMakeFilter.disabled = makes.length === 0;
    els.partMakeFilter.disabled = makes.length === 0;

    // Categories
    const catCounts = new Map();
    for (let i = 0; i < state.parts.length; i++) {
      const c = state.parts[i].category;
      catCounts.set(c, (catCounts.get(c) || 0) + 1);
    }
    const cats = sortCategories([...catCounts.keys()]);

    const catButtons = [
      `<button type="button" class="cat-pill${state.pCategory === "" ? " active" : ""}" data-pcat="">All Categories <span>${state.parts.length.toLocaleString("en-CA")}</span></button>`
    ];
    for (let i = 0; i < cats.length; i++) {
      const cat = cats[i];
      catButtons.push(
        `<button type="button" class="cat-pill${state.pCategory === cat ? " active" : ""}" data-pcat="${esc(cat)}">${esc(cat)} <span>${catCounts.get(cat).toLocaleString("en-CA")}</span></button>`
      );
    }
    els.partCategoryPills.innerHTML = catButtons.join("");
  }

  // ==================== Filtering & Matching ====================
  function getFilteredVehicles() {
    const tokens = state.tokens;
    const out = [];

    for (let i = 0; i < state.vehicles.length; i++) {
      const v = state.vehicles[i];

      if (state.vStat === "pulled" && v.pulled_count <= 0) continue;
      if (state.vStat === "recent" && !isRecentVehicle(v)) continue;
      if (state.vMake && v.make !== state.vMake) continue;

      let matchedParts = [];
      if (tokens.length > 0) {
        if (!matchesAllTokens(v._combinedSearch, tokens)) continue;
        // Identify specific parts on this vehicle that match the query
        const carParts = state.partsByCarId.get(v.id) || [];
        const vehicleMatchesDirectly = matchesAllTokens(v._vSearch, tokens);
        for (let j = 0; j < carParts.length; j++) {
          const p = carParts[j];
          // Prefer parts where at least one token hits the part's own text and all tokens hit full text
          if (matchesAllTokens(p._fullSearch, tokens)) {
            const hitsPartText = tokens.some((t) => p._pSearch.indexOf(t) !== -1);
            if (hitsPartText || !vehicleMatchesDirectly) {
              matchedParts.push(p);
            }
          }
        }
      }

      out.push({ vehicle: v, matchedParts });
    }

    out.sort((a, b) => {
      const va = a.vehicle;
      const vb = b.vehicle;
      if (state.vSort === "parts") {
        if (vb.parts_count !== va.parts_count) return vb.parts_count - va.parts_count;
      } else if (state.vSort === "pulled") {
        if (vb.pulled_count !== va.pulled_count) return vb.pulled_count - va.pulled_count;
        if (vb.parts_count !== va.parts_count) return vb.parts_count - va.parts_count;
      } else if (state.vSort === "make") {
        const ma = [va.make, va.model, va.trim].filter(Boolean).join(" ") || va._title;
        const mb = [vb.make, vb.model, vb.trim].filter(Boolean).join(" ") || vb._title;
        const cmp = ma.localeCompare(mb);
        if (cmp !== 0) return cmp;
        if (vb._yearNum !== va._yearNum) return vb._yearNum - va._yearNum;
      } else {
        // newest year default
        if (vb._yearNum !== va._yearNum) return vb._yearNum - va._yearNum;
        if (vb.pulled_count !== va.pulled_count) return vb.pulled_count - va.pulled_count;
        if (vb.parts_count !== va.parts_count) return vb.parts_count - va.parts_count;
      }
      return va._title.localeCompare(vb._title);
    });

    return out;
  }

  function getFilteredParts() {
    const tokens = state.tokens;
    const out = [];

    for (let i = 0; i < state.parts.length; i++) {
      const p = state.parts[i];
      if (state.pCategory && p.category !== state.pCategory) continue;
      if (state.pAvail && p.availability !== state.pAvail) continue;
      const v = state.vehiclesById.get(p.car_id);
      if (state.pMake && (!v || v.make !== state.pMake)) continue;
      if (tokens.length > 0 && !matchesAllTokens(p._fullSearch, tokens)) continue;
      out.push({ part: p, vehicle: v });
    }

    out.sort((a, b) => {
      if (state.pSort === "name") {
        const cmp = String(a.part.part_name).localeCompare(String(b.part.part_name));
        if (cmp !== 0) return cmp;
        return (b.part._pulled ? 1 : 0) - (a.part._pulled ? 1 : 0);
      }
      if (state.pSort === "newest") {
        const ya = a.vehicle ? a.vehicle._yearNum : 0;
        const yb = b.vehicle ? b.vehicle._yearNum : 0;
        if (yb !== ya) return yb - ya;
      }
      // pulled first default
      if (a.part._pulled !== b.part._pulled) return a.part._pulled ? -1 : 1;
      const ya = a.vehicle ? a.vehicle._yearNum : 0;
      const yb = b.vehicle ? b.vehicle._yearNum : 0;
      if (yb !== ya) return yb - ya;
      return String(a.part.part_name).localeCompare(String(b.part.part_name));
    });

    return out;
  }

  function hasActiveFilters() {
    if (state.query.trim()) return true;
    if (state.mode === "vehicles") {
      return state.vStat !== "all" || state.vMake !== "" || state.vSort !== "newest";
    }
    return state.pCategory !== "" || state.pAvail !== "" || state.pMake !== "" || state.pSort !== "pulled";
  }

  // ==================== Rendering ====================
  function renderSkeleton() {
    const cards = Array.from({ length: 8 }, () => `
      <div class="skel-card" aria-hidden="true">
        <div class="skel-media"></div>
        <div class="skel-body">
          <div class="skel-line w75"></div>
          <div class="skel-line w55"></div>
          <div class="skel-line w40"></div>
        </div>
      </div>
    `).join("");
    els.catalogStage.innerHTML = `<div class="skeleton-grid" aria-label="Loading catalog">${cards}</div>`;
  }

  function renderErrorState() {
    els.catalogStage.innerHTML = `
      <div class="state-panel">
        <h2>Couldn't load live inventory</h2>
        <p>${esc(state.error || "Please check your internet connection and try again.")}</p>
        <div class="state-actions">
          <button type="button" class="btn-primary" id="retryLoadBtn">Try Again</button>
          <button type="button" class="btn-secondary" id="errorInquiryBtn">Send a General Inquiry</button>
        </div>
      </div>
    `;
    const retry = $("retryLoadBtn");
    if (retry) retry.addEventListener("click", loadCatalog);
    const inq = $("errorInquiryBtn");
    if (inq) inq.addEventListener("click", () => openQuoteModal(null, null));
  }

  function renderEmptyState(kind) {
    const term = state.query.trim();
    const heading = term
      ? `No matching ${kind} for "${esc(term)}"`
      : `No ${kind} match the current filters`;
    const body = term
      ? "Try a shorter keyword (like an engine code, model name, or part type) or send us a quick inquiry — new vehicles arrive regularly."
      : "Reset your filters to browse all available donor vehicles and OEM parts.";

    els.catalogStage.innerHTML = `
      <div class="state-panel">
        <h2>${heading}</h2>
        <p>${body}</p>
        <div class="state-actions">
          <button type="button" class="btn-primary" id="emptyResetBtn">Clear Search &amp; Filters</button>
          <button type="button" class="btn-secondary" id="emptyInquiryBtn">Ask About This Part</button>
        </div>
      </div>
    `;
    const resetBtn = $("emptyResetBtn");
    if (resetBtn) resetBtn.addEventListener("click", resetFilters);
    const inqBtn = $("emptyInquiryBtn");
    if (inqBtn) inqBtn.addEventListener("click", () => openQuoteModal(null, null));
  }

  function renderVehicleCard(item) {
    const v = item.vehicle;
    const matchedParts = item.matchedParts;
    const cover = getVehicleCover(v);
    const photoCount = v.photos.length;

    const specs = [];
    if (v.engine) specs.push(v.engine);
    else if (v.engine_code) specs.push(v.engine_code);
    if (v.transmission) specs.push(v.transmission);
    if (v.drive) specs.push(v.drive);
    if (v.colour && v._title.toLowerCase().indexOf(v.colour.toLowerCase()) === -1) {
      specs.push(v.colour);
    }

    const subtitleBits = [];
    if (v.body_class && v._title.toLowerCase().indexOf(v.body_class.toLowerCase()) === -1) {
      subtitleBits.push(v.body_class);
    }
    const odo = formatOdometer(v.odometer_km);
    if (odo) subtitleBits.push(odo);

    const damageText =
      v.primary_damage && v.primary_damage.toLowerCase() !== "none visible"
        ? `<div class="vc-damage"><strong>Damage:</strong> <span>${esc(v.primary_damage)}</span></div>`
        : "";

    let matchHtml = "";
    if (matchedParts.length > 0) {
      const top3 = matchedParts.slice(0, 3);
      const extra = matchedParts.length - top3.length;
      const chips = top3
        .map(
          (p) =>
            `<span class="match-chip${p._pulled ? " pulled" : ""}">${esc(p.part_name)}</span>`
        )
        .join("");
      matchHtml = `
        <div class="vc-matches">
          <span class="vc-matches-label">Matching parts on this donor</span>
          <div class="vc-match-chips">
            ${chips}
            ${extra > 0 ? `<span class="match-chip">+${extra} more</span>` : ""}
          </div>
        </div>
      `;
    }

    const mediaHtml = cover
      ? `<img src="${esc(cover)}" alt="${esc(v._title)}" loading="lazy" decoding="async" onerror="this.style.display='none';this.nextElementSibling.hidden=false;">` +
        `<div class="vc-media-fallback" hidden><span>Photo unavailable</span></div>`
      : `<div class="vc-media-fallback"><span>No photos yet</span></div>`;

    return `
      <article class="vehicle-card" tabindex="0" role="button" data-vehicle-id="${esc(v.id)}" aria-label="View ${esc(v._title)}, ${v.parts_count} parts available">
        <div class="vc-media">
          ${mediaHtml}
          ${v.pulled_count > 0 ? `<span class="vc-badge-tl">Pulled &amp; Ready</span>` : ""}
          ${photoCount > 0 ? `<span class="vc-photo-count">${photoCount} photo${photoCount === 1 ? "" : "s"}</span>` : ""}
        </div>
        <div class="vc-body">
          <h2 class="vc-title">${esc(v._title)}</h2>
          ${subtitleBits.length ? `<div class="vc-sub">${esc(subtitleBits.join(" · "))}</div>` : ""}
          ${specs.length ? `<div class="vc-chips">${specs.slice(0, 4).map((s) => `<span class="spec-chip">${esc(s)}</span>`).join("")}</div>` : ""}
          ${damageText}
          ${matchHtml}
          <div class="vc-footer">
            <div class="vc-counts">
              <span class="parts-pill">${v.parts_count} part${v.parts_count === 1 ? "" : "s"} available</span>
              ${v.pulled_count > 0 ? `<span class="parts-pill pulled">${v.pulled_count} pulled &amp; ready</span>` : ""}
            </div>
            <span class="vc-cta-text">View parts →</span>
          </div>
        </div>
      </article>
    `;
  }

  function renderPartCard(item) {
    const p = item.part;
    const v = item.vehicle;
    const thumb = getPartThumb(p, v);
    const donorTitle = v ? v._title : "Donor Vehicle";
    const donorExtra = v && v.engine_code ? ` · ${v.engine_code}` : "";
    const cond = formatCondition(p.condition_grade);

    const thumbHtml = thumb
      ? `<img src="${esc(thumb)}" alt="${esc(p.part_name)}" loading="lazy" decoding="async" onerror="this.style.display='none'">`
      : `<div class="pc-thumb-empty" aria-hidden="true">
           <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10.5" r="1.5"/><path d="m21 15-5-5L5 19"/></svg>
         </div>`;

    const fitsHtml =
      p.fits_models.length > 0
        ? `<div class="pc-fits"><strong>Interchange:</strong> ${esc(p.fits_models.slice(0, 2).join(" · "))}${p.fits_models.length > 2 ? ` <span>(+${p.fits_models.length - 2} more)</span>` : ""}</div>`
        : "";

    return `
      <article class="part-card">
        <div class="pc-top">
          <button type="button" class="pc-thumb-btn" data-open-donor="${esc(p.car_id)}" aria-label="View donor vehicle for ${esc(p.part_name)}">
            ${thumbHtml}
          </button>
          <div class="pc-info">
            <h2 class="pc-name">${esc(p.part_name)}</h2>
            <div class="pc-donor">${esc(donorTitle)}${esc(donorExtra)}</div>
            <div class="pc-badges">
              <span class="avail-pill ${p._pulled ? "pulled" : "on-vehicle"}">${p._pulled ? "In Stock (Pulled)" : "On Vehicle (Pull to Order)"}</span>
              <span class="meta-pill">${esc(p.category)}</span>
              ${cond ? `<span class="meta-pill">${esc(cond)}</span>` : ""}
              ${p.oem_part_number ? `<span class="meta-pill oem">OEM ${esc(p.oem_part_number)}</span>` : ""}
            </div>
          </div>
        </div>
        ${fitsHtml}
        <div class="pc-actions">
          <button type="button" class="btn-primary btn-sm" data-quote-part="${esc(p.id)}">Request Quote</button>
          <button type="button" class="btn-secondary btn-sm" data-open-donor="${esc(p.car_id)}">View Donor</button>
        </div>
      </article>
    `;
  }

  function renderAll() {
    if (state.loading) return;
    if (state.error) {
      renderErrorState();
      return;
    }

    const filteredVehicles = getFilteredVehicles();
    const filteredParts = getFilteredParts();

    // Update mode tab UI and counts
    els.tabVehicles.classList.toggle("active", state.mode === "vehicles");
    els.tabVehicles.setAttribute("aria-selected", String(state.mode === "vehicles"));
    els.tabParts.classList.toggle("active", state.mode === "parts");
    els.tabParts.setAttribute("aria-selected", String(state.mode === "parts"));

    els.tabVehiclesCount.textContent = filteredVehicles.length.toLocaleString("en-CA");
    els.tabPartsCount.textContent = filteredParts.length.toLocaleString("en-CA");

    els.vehicleFiltersRow.hidden = state.mode !== "vehicles";
    els.partsFiltersRow.hidden = state.mode !== "parts";

    // Sync filter active visuals
    els.vehicleMakeFilter.classList.toggle("is-set", state.vMake !== "");
    els.partMakeFilter.classList.toggle("is-set", state.pMake !== "");
    els.partAvailFilter.classList.toggle("is-set", state.pAvail !== "");
    els.resetFiltersBtn.hidden = !hasActiveFilters();

    document.querySelectorAll("[data-vstat]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-vstat") === state.vStat);
    });
    els.partCategoryPills.querySelectorAll("[data-pcat]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-pcat") === state.pCategory);
    });

    if (state.mode === "vehicles") {
      els.resultsCount.textContent = `${filteredVehicles.length.toLocaleString("en-CA")} donor vehicle${filteredVehicles.length === 1 ? "" : "s"}`;
      if (filteredVehicles.length === 0) {
        renderEmptyState("donor vehicles");
        return;
      }
      els.catalogStage.innerHTML = `<div class="vehicle-grid">${filteredVehicles.map(renderVehicleCard).join("")}</div>`;
    } else {
      const total = filteredParts.length;
      const shown = Math.min(total, state.pVisibleCount);
      els.resultsCount.textContent = `${total.toLocaleString("en-CA")} available part${total === 1 ? "" : "s"}`;

      if (total === 0) {
        renderEmptyState("parts");
        return;
      }

      const slice = filteredParts.slice(0, shown);
      const moreHtml =
        shown < total
          ? `<div class="load-more-wrap">
               <span class="load-more-info">Showing ${shown.toLocaleString("en-CA")} of ${total.toLocaleString("en-CA")} matching parts</span>
               <button type="button" class="btn-secondary" id="showMorePartsBtn">Show More Parts (+${Math.min(PARTS_RENDER_PAGE, total - shown)})</button>
             </div>`
          : total > PARTS_RENDER_PAGE
          ? `<div class="load-more-wrap"><span class="load-more-info">Showing all ${total.toLocaleString("en-CA")} matching parts</span></div>`
          : "";

      els.catalogStage.innerHTML =
        `<div class="parts-grid">${slice.map(renderPartCard).join("")}</div>` + moreHtml;

      const moreBtn = $("showMorePartsBtn");
      if (moreBtn) {
        moreBtn.addEventListener("click", () => {
          state.pVisibleCount += PARTS_RENDER_PAGE;
          renderAll();
        });
      }
    }
  }

  // ==================== Vehicle Detail Modal ====================
  function openVehicleModal(carId, opts) {
    const options = opts || {};
    const v = state.vehiclesById.get(carId);
    if (!v) return;

    state.lastFocusEl = document.activeElement;
    state.activeVehicleId = carId;
    state.vmPhotoIndex = 0;
    state.vmPartCategory = "";

    // If user searched for a part globally, pre-filter the vehicle's parts list only if it matches parts on this car
    const carParts = state.partsByCarId.get(carId) || [];
    const globalTokens = state.tokens;
    const partSpecificMatch =
      globalTokens.length > 0 &&
      carParts.some((p) => globalTokens.some((t) => p._pSearch.indexOf(t) !== -1));

    state.vmPartQuery = partSpecificMatch ? state.query.trim() : "";
    els.vmPartSearch.value = state.vmPartQuery;

    // Header
    els.vmTitle.textContent = v._title;
    const badges = [
      `<span class="parts-pill">${v.parts_count} part${v.parts_count === 1 ? "" : "s"} available</span>`
    ];
    if (v.pulled_count > 0) {
      badges.push(`<span class="parts-pill pulled">${v.pulled_count} pulled &amp; ready</span>`);
    }
    if (v.status_label) {
      badges.push(`<span class="meta-pill">${esc(v.status_label)}</span>`);
    }
    els.vmHeadBadges.innerHTML = badges.join("");

    renderVehicleGallery(v);
    renderVehicleSpecs(v);
    renderVehicleParts(v);

    els.vmBackdrop.hidden = false;
    els.vmBackdrop.setAttribute("aria-hidden", "false");
    document.body.classList.add("modal-open");
    els.vmBody.scrollTop = 0;

    // Push deep-link hash so mobile Back button cleanly closes the modal
    const targetHash = `#vehicle/${encodeURIComponent(carId)}`;
    if (!options.fromHash && window.location.hash !== targetHash) {
      try {
        history.pushState({ buyerModal: "vehicle", carId }, "", targetHash);
        state.pushedModalHash = true;
      } catch (_) {
        window.location.hash = targetHash;
      }
    }

    els.vmCloseBtn.focus({ preventScroll: true });
  }

  function closeVehicleModal(opts) {
    const options = opts || {};
    if (!state.activeVehicleId) return;

    state.activeVehicleId = null;
    els.vmBackdrop.hidden = true;
    els.vmBackdrop.setAttribute("aria-hidden", "true");
    if (els.qmBackdrop.hidden) {
      document.body.classList.remove("modal-open");
    }

    if (!options.fromPopState && window.location.hash.startsWith("#vehicle/")) {
      if (state.pushedModalHash) {
        state.pushedModalHash = false;
        history.back();
      } else {
        try {
          history.replaceState(null, "", window.location.pathname + window.location.search);
        } catch (_) {
          window.location.hash = "";
        }
      }
    } else {
      state.pushedModalHash = false;
    }

    if (state.lastFocusEl && typeof state.lastFocusEl.focus === "function") {
      try {
        state.lastFocusEl.focus({ preventScroll: true });
      } catch (_) {}
    }
  }

  function renderVehicleGallery(v) {
    const photos = v.photos || [];
    if (photos.length === 0) {
      els.vmMainPhoto.hidden = true;
      els.vmNoPhoto.hidden = false;
      els.vmPrevPhoto.hidden = true;
      els.vmNextPhoto.hidden = true;
      els.vmPhotoCaption.hidden = true;
      els.vmOpenFull.hidden = true;
      els.vmThumbs.hidden = true;
      els.vmThumbs.innerHTML = "";
      return;
    }

    els.vmNoPhoto.hidden = true;
    els.vmMainPhoto.hidden = false;
    els.vmPrevPhoto.hidden = photos.length <= 1;
    els.vmNextPhoto.hidden = photos.length <= 1;
    els.vmPhotoCaption.hidden = false;
    els.vmOpenFull.hidden = false;
    els.vmThumbs.hidden = photos.length <= 1;

    els.vmThumbs.innerHTML = photos
      .map((ph, idx) => {
        const tUrl = photoUrl(ph.thumb_path || ph.full_path);
        return `
          <button type="button" class="thumb-btn${idx === state.vmPhotoIndex ? " active" : ""}" data-thumb-idx="${idx}" aria-label="Show photo ${idx + 1} (${esc(formatPhotoType(ph.type))})">
            <img src="${esc(tUrl)}" alt="" loading="lazy" decoding="async">
          </button>
        `;
      })
      .join("");

    updateActiveGalleryPhoto(v);
  }

  function updateActiveGalleryPhoto(v) {
    const photos = v.photos || [];
    if (!photos.length) return;

    const idx = ((state.vmPhotoIndex % photos.length) + photos.length) % photos.length;
    state.vmPhotoIndex = idx;
    const ph = photos[idx];
    const full = photoUrl(ph.full_path || ph.thumb_path);
    const thumb = photoUrl(ph.thumb_path || ph.full_path);

    els.vmMainPhoto.dataset.fallbackThumb = thumb || "";
    els.vmMainPhoto.dataset.fallbackTried = "0";
    els.vmMainPhoto.src = full || thumb;
    els.vmMainPhoto.alt = `${v._title} — ${formatPhotoType(ph.type)} photo ${idx + 1} of ${photos.length}`;
    els.vmPhotoCaption.textContent = `${formatPhotoType(ph.type)} · ${idx + 1} / ${photos.length}`;
    els.vmOpenFull.href = full || thumb;

    els.vmThumbs.querySelectorAll(".thumb-btn").forEach((btn, i) => {
      const isAct = i === idx;
      btn.classList.toggle("active", isAct);
      if (isAct && typeof btn.scrollIntoView === "function") {
        btn.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
      }
    });
  }

  function renderVehicleSpecs(v) {
    const specs = [
      ["Year", v.year],
      ["Make", v.make],
      ["Model", v.model],
      ["Trim", v.trim],
      ["Body Style", v.body_class],
      ["Colour", v.colour],
      ["Engine", v.engine],
      ["Engine Code", v.engine_code],
      ["Transmission", v.transmission],
      ["Drivetrain", v.drive],
      ["Odometer", formatOdometer(v.odometer_km)],
      ["Primary Damage", v.primary_damage]
    ].filter((pair) => pair[1] !== null && pair[1] !== undefined && String(pair[1]).trim() !== "");

    if (specs.length === 0) {
      els.vmSpecsSection.hidden = true;
      return;
    }

    els.vmSpecsSection.hidden = false;
    els.vmSpecsGrid.innerHTML = specs
      .map(
        ([label, val]) => `
          <div class="spec-item">
            <dt>${esc(label)}</dt>
            <dd>${esc(val)}</dd>
          </div>
        `
      )
      .join("");

    // Ensure mobile inquire button exists inside specs section
    let mobBtn = $("vmMobileInquireBtn");
    if (!mobBtn) {
      mobBtn = document.createElement("button");
      mobBtn.type = "button";
      mobBtn.id = "vmMobileInquireBtn";
      mobBtn.className = "btn-primary vm-mobile-inquire";
      mobBtn.textContent = "Inquire About Parts on This Vehicle";
      mobBtn.addEventListener("click", () => {
        const cur = state.vehiclesById.get(state.activeVehicleId);
        if (cur) openQuoteModal(cur, null);
      });
      els.vmSpecsSection.appendChild(mobBtn);
    }
  }

  function renderVehicleParts(v) {
    const allCarParts = state.partsByCarId.get(v.id) || [];
    const pulledCount = allCarParts.filter((p) => p._pulled).length;

    els.vmPartsHeading.textContent = `Available Parts on This Vehicle (${allCarParts.length})`;
    els.vmPartsSub.textContent =
      pulledCount > 0
        ? `${pulledCount} pulled & ready for immediate pickup/shipping · ${allCarParts.length - pulledCount} pull to order`
        : "All listed parts are available to pull to order — request a quote for fast pricing & timing.";

    // Build category pills present on this vehicle
    const catCounts = new Map();
    for (let i = 0; i < allCarParts.length; i++) {
      const c = allCarParts[i].category;
      catCounts.set(c, (catCounts.get(c) || 0) + 1);
    }
    const cats = sortCategories([...catCounts.keys()]);

    els.vmCatPills.innerHTML =
      `<button type="button" class="cat-pill${state.vmPartCategory === "" ? " active" : ""}" data-vmcat="">All <span>${allCarParts.length}</span></button>` +
      cats
        .map(
          (cat) =>
            `<button type="button" class="cat-pill${state.vmPartCategory === cat ? " active" : ""}" data-vmcat="${esc(cat)}">${esc(cat)} <span>${catCounts.get(cat)}</span></button>`
        )
        .join("");

    // Filter parts
    const tokens = tokenize(state.vmPartQuery);
    const filtered = allCarParts.filter((p) => {
      if (state.vmPartCategory && p.category !== state.vmPartCategory) return false;
      if (tokens.length && !matchesAllTokens(p._pSearch, tokens)) return false;
      return true;
    });

    if (filtered.length === 0) {
      els.vmPartsList.innerHTML = `
        <div class="vm-parts-empty">
          No matching parts in this filter.
          <button type="button" class="reset-btn" id="vmClearPartsFilter">Show all ${allCarParts.length} parts</button>
        </div>
      `;
      const clr = $("vmClearPartsFilter");
      if (clr) {
        clr.addEventListener("click", () => {
          state.vmPartQuery = "";
          state.vmPartCategory = "";
          els.vmPartSearch.value = "";
          renderVehicleParts(v);
        });
      }
      return;
    }

    els.vmPartsList.innerHTML = filtered
      .map((p) => {
        const cond = formatCondition(p.condition_grade);
        const pThumb =
          p.part_photos.length > 0
            ? safeHttpUrl(p.part_photos[0].thumb || p.part_photos[0].url)
            : "";

        return `
          <div class="vm-part-row${p._pulled ? " is-pulled" : ""}">
            <div class="vm-part-main">
              ${pThumb ? `<img class="vm-part-thumb" src="${esc(pThumb)}" alt="${esc(p.part_name)}" loading="lazy" decoding="async">` : ""}
              <div class="vm-part-text">
                <div class="vm-part-title">${esc(p.part_name)}</div>
                <div class="vm-part-meta">
                  <span class="avail-pill ${p._pulled ? "pulled" : "on-vehicle"}">${p._pulled ? "In Stock (Pulled)" : "On Vehicle (Pull to Order)"}</span>
                  <span class="meta-pill">${esc(p.category)}</span>
                  ${cond ? `<span class="meta-pill">${esc(cond)}</span>` : ""}
                  ${p.oem_part_number ? `<span class="meta-pill oem">OEM ${esc(p.oem_part_number)}</span>` : ""}
                </div>
                ${p.fits_models.length ? `<div class="vm-part-fits"><strong>Interchange:</strong> ${esc(p.fits_models.join(" · "))}</div>` : ""}
              </div>
            </div>
            <button type="button" class="btn-primary btn-sm" data-quote-part="${esc(p.id)}">Request Quote</button>
          </div>
        `;
      })
      .join("");
  }

  // ==================== Request Quote Modal ====================
  function openQuoteModal(vehicle, part) {
    state.quoteContext = { vehicle: vehicle || null, part: part || null };

    els.qmBuyerVehicle.value = "";
    els.qmBuyerNote.value = "";

    const sumParts = [];
    if (part) {
      els.qmTitle.textContent = "Request a Part Quote";
      sumParts.push(`<div class="qm-sum-part">${esc(part.part_name)}</div>`);
      if (vehicle) {
        sumParts.push(`<div class="qm-sum-vehicle">From: ${esc(vehicle._title)}${vehicle.engine_code ? ` · ${esc(vehicle.engine_code)}` : ""}</div>`);
      }
      const badges = [
        `<span class="avail-pill ${part._pulled ? "pulled" : "on-vehicle"}">${part._pulled ? "In Stock (Pulled)" : "On Vehicle (Pull to Order)"}</span>`
      ];
      const cond = formatCondition(part.condition_grade);
      if (cond) badges.push(`<span class="meta-pill">${esc(cond)}</span>`);
      if (part.oem_part_number) badges.push(`<span class="meta-pill oem">OEM ${esc(part.oem_part_number)}</span>`);
      sumParts.push(`<div class="qm-sum-badges">${badges.join("")}</div>`);
    } else if (vehicle) {
      els.qmTitle.textContent = "Inquire About Donor Parts";
      sumParts.push(`<div class="qm-sum-part">${esc(vehicle._title)}</div>`);
      const extra = [vehicle.engine || vehicle.engine_code, vehicle.colour, `${vehicle.parts_count} parts available`]
        .filter(Boolean)
        .join(" · ");
      sumParts.push(`<div class="qm-sum-vehicle">${esc(extra)}</div>`);
    } else {
      els.qmTitle.textContent = "General Parts Inquiry";
      const searched = state.query.trim();
      sumParts.push(
        `<div class="qm-sum-part">${searched ? `Looking for: ${esc(searched)}` : "Parts Availability & Pricing Inquiry"}</div>`
      );
      sumParts.push(`<div class="qm-sum-vehicle">${esc((window.BUYER_CONTACT && window.BUYER_CONTACT.businessName) || "Excel Auto Salvage")} · Halifax, NS</div>`);
    }

    els.qmSummary.innerHTML = sumParts.join("");

    // Subtle internal Ref # ONLY inside the Quote modal for staff lookup
    if (vehicle) {
      const refStr = part ? `Ref # ${vehicle.id} · ${part.part_key}` : `Ref # ${vehicle.id}`;
      els.qmRefBadge.textContent = refStr;
      els.qmRefBadge.hidden = false;
    } else {
      els.qmRefBadge.hidden = true;
    }

    updateQuoteMessage();
    renderDirectContactButtons();

    els.qmBackdrop.hidden = false;
    els.qmBackdrop.setAttribute("aria-hidden", "false");
    document.body.classList.add("modal-open");
    els.qmCopyBtn.focus({ preventScroll: true });
  }

  function closeQuoteModal() {
    els.qmBackdrop.hidden = true;
    els.qmBackdrop.setAttribute("aria-hidden", "true");
    state.quoteContext = null;
    if (!state.activeVehicleId) {
      document.body.classList.remove("modal-open");
    }
  }

  function buildInquiryMessage() {
    const ctx = state.quoteContext || {};
    const v = ctx.vehicle;
    const p = ctx.part;
    const contact = window.BUYER_CONTACT || {};
    const biz = contact.businessName || "Excel Auto Salvage";

    const lines = [`Hi ${biz},`];

    if (p && v) {
      lines.push(`I'd like a price & availability quote for:`);
      lines.push(`• Part: ${p.part_name} (${p.availability})`);
      if (p.oem_part_number) lines.push(`• OEM #: ${p.oem_part_number}`);
      if (p.condition_grade) lines.push(`• Grade: ${formatCondition(p.condition_grade)}`);
      lines.push(`• Donor Vehicle: ${v._title}${v.engine_code ? ` (${v.engine_code})` : ""}`);
      lines.push(`• Ref #: ${v.id} / ${p.part_key}`);
    } else if (v) {
      lines.push(`I'm inquiring about parts from this donor vehicle:`);
      lines.push(`• Donor Vehicle: ${v._title}${v.engine_code ? ` (${v.engine_code})` : ""}`);
      if (v.colour) lines.push(`• Colour: ${v.colour}`);
      lines.push(`• Ref #: ${v.id}`);
    } else {
      const q = state.query.trim();
      lines.push(q ? `I'm looking for a used OEM part ("${q}").` : `I'm looking for a used OEM auto part.`);
    }

    const buyerVeh = els.qmBuyerVehicle.value.trim();
    const buyerNote = els.qmBuyerNote.value.trim();
    if (buyerVeh) lines.push(`• My Vehicle / VIN: ${buyerVeh}`);
    if (buyerNote) lines.push(`• Note: ${buyerNote}`);

    lines.push(`Thanks!`);
    return lines.join("\n");
  }

  function updateQuoteMessage() {
    const msg = buildInquiryMessage();
    els.qmMessagePreview.value = msg;
    renderDirectContactButtons(msg);
  }

  function renderDirectContactButtons(messageText) {
    const c = window.BUYER_CONTACT || {};
    const phone = String(c.phone || "").trim();
    const sms = String(c.sms || "").trim();
    const email = String(c.email || "").trim();

    const msg = messageText || els.qmMessagePreview.value || "";
    const links = [];

    if (phone) {
      const telClean = phone.replace(/[^+\d]/g, "");
      if (telClean) {
        links.push(`<a class="btn-secondary btn-sm" href="tel:${esc(telClean)}">Call ${esc(phone)}</a>`);
      }
    }

    if (sms) {
      const smsClean = sms.replace(/[^+\d]/g, "");
      if (smsClean) {
        links.push(`<a class="btn-secondary btn-sm" href="sms:${esc(smsClean)}?&body=${encodeURIComponent(msg)}">Text Inquiry</a>`);
      }
    }

    if (email) {
      const ctx = state.quoteContext || {};
      const subj = ctx.part
        ? `Parts Quote Request: ${ctx.part.part_name}`
        : ctx.vehicle
        ? `Parts Inquiry: ${ctx.vehicle._title}`
        : "Used Auto Parts Inquiry";
      links.push(
        `<a class="btn-secondary btn-sm" href="mailto:${esc(email)}?subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(msg)}">Email Inquiry</a>`
      );
    }

    if (links.length > 0) {
      els.qmDirectLinks.innerHTML = links.join("");
      els.qmDirectLinks.hidden = false;
    } else {
      els.qmDirectLinks.innerHTML = "";
      els.qmDirectLinks.hidden = true;
    }
  }

  async function copyInquiryToClipboard() {
    const text = els.qmMessagePreview.value;
    let copied = false;

    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch (_) {
        copied = false;
      }
    }

    if (!copied) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.top = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, text.length);
        copied = document.execCommand("copy");
        document.body.removeChild(ta);
      } catch (_) {
        copied = false;
      }
    }

    if (copied) {
      showToast("Inquiry message copied — paste into Messenger, Kijiji, SMS, or email");
    } else {
      els.qmMessagePreview.focus();
      els.qmMessagePreview.select();
      showToast("Message selected — press Copy to paste into Messenger or email");
    }
  }

  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, 3400);
  }

  // ==================== Navigation & Reset ====================
  function setQuery(val) {
    state.query = val;
    state.tokens = tokenize(val);
    state.pVisibleCount = PARTS_RENDER_PAGE;

    els.globalSearch.value = val;
    const hasVal = val.trim().length > 0;
    els.clearGlobalSearch.hidden = !hasVal;
    els.globalSearch.parentElement.classList.toggle("has-value", hasVal);
  }

  function resetFilters() {
    setQuery("");
    state.vStat = "all";
    state.vMake = "";
    state.vSort = "newest";
    state.pCategory = "";
    state.pAvail = "";
    state.pMake = "";
    state.pSort = "pulled";
    state.pVisibleCount = PARTS_RENDER_PAGE;

    els.vehicleMakeFilter.value = "";
    els.vehicleSort.value = "newest";
    els.partAvailFilter.value = "";
    els.partMakeFilter.value = "";
    els.partSort.value = "pulled";

    renderAll();
  }

  function setMode(mode) {
    if (mode !== "vehicles" && mode !== "parts") return;
    if (state.mode === mode) return;
    state.mode = mode;
    state.pVisibleCount = PARTS_RENDER_PAGE;
    renderAll();
  }

  function parseHashVehicleId() {
    const h = window.location.hash || "";
    const m = h.match(/^#vehicle\/(.+)$/);
    if (!m) return null;
    try {
      return decodeURIComponent(m[1]);
    } catch (_) {
      return m[1];
    }
  }

  function checkInitialHash() {
    const id = parseHashVehicleId();
    if (id && state.vehiclesById.has(id)) {
      openVehicleModal(id, { fromHash: true });
    }
  }

  // ==================== Event Listeners ====================
  function bindEvents() {
    // Brand home resets view cleanly
    els.brandHome.addEventListener("click", (e) => {
      e.preventDefault();
      if (state.activeVehicleId) closeVehicleModal();
      resetFilters();
      setMode("vehicles");
      window.scrollTo({ top: 0, behavior: "smooth" });
    });

    // Debounced global search (120ms)
    els.globalSearch.addEventListener("input", () => {
      const val = els.globalSearch.value;
      const hasVal = val.trim().length > 0;
      els.clearGlobalSearch.hidden = !hasVal;
      els.globalSearch.parentElement.classList.toggle("has-value", hasVal);

      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.query = val;
        state.tokens = tokenize(val);
        state.pVisibleCount = PARTS_RENDER_PAGE;
        renderAll();
      }, SEARCH_DEBOUNCE_MS);
    });

    els.clearGlobalSearch.addEventListener("click", () => {
      setQuery("");
      renderAll();
      els.globalSearch.focus();
    });

    els.quickTerms.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-term]");
      if (!btn) return;
      const term = btn.getAttribute("data-term") || "";
      setQuery(term);
      renderAll();
    });

    // Mode tabs
    els.tabVehicles.addEventListener("click", () => setMode("vehicles"));
    els.tabParts.addEventListener("click", () => setMode("parts"));
    els.resetFiltersBtn.addEventListener("click", resetFilters);

    // Vehicle stat filters
    els.vehicleFiltersRow.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-vstat]");
      if (!btn) return;
      state.vStat = btn.getAttribute("data-vstat") || "all";
      renderAll();
    });

    els.vehicleMakeFilter.addEventListener("change", () => {
      state.vMake = els.vehicleMakeFilter.value;
      renderAll();
    });

    els.vehicleSort.addEventListener("change", () => {
      state.vSort = els.vehicleSort.value;
      renderAll();
    });

    // Parts filters
    els.partCategoryPills.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pcat]");
      if (!btn) return;
      state.pCategory = btn.getAttribute("data-pcat") || "";
      state.pVisibleCount = PARTS_RENDER_PAGE;
      renderAll();
    });

    els.partAvailFilter.addEventListener("change", () => {
      state.pAvail = els.partAvailFilter.value;
      state.pVisibleCount = PARTS_RENDER_PAGE;
      renderAll();
    });

    els.partMakeFilter.addEventListener("change", () => {
      state.pMake = els.partMakeFilter.value;
      state.pVisibleCount = PARTS_RENDER_PAGE;
      renderAll();
    });

    els.partSort.addEventListener("change", () => {
      state.pSort = els.partSort.value;
      state.pVisibleCount = PARTS_RENDER_PAGE;
      renderAll();
    });

    // Delegated clicks in catalog stage (vehicle cards + part cards)
    els.catalogStage.addEventListener("click", (e) => {
      const quoteBtn = e.target.closest("[data-quote-part]");
      if (quoteBtn) {
        e.stopPropagation();
        const partId = quoteBtn.getAttribute("data-quote-part");
        const part = state.partsById.get(partId);
        if (part) openQuoteModal(state.vehiclesById.get(part.car_id), part);
        return;
      }

      const donorBtn = e.target.closest("[data-open-donor]");
      if (donorBtn) {
        e.stopPropagation();
        openVehicleModal(donorBtn.getAttribute("data-open-donor"));
        return;
      }

      const card = e.target.closest("[data-vehicle-id]");
      if (card) {
        openVehicleModal(card.getAttribute("data-vehicle-id"));
      }
    });

    // Keyboard activation on vehicle cards
    els.catalogStage.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const card = e.target.closest("[data-vehicle-id]");
      if (!card) return;
      e.preventDefault();
      openVehicleModal(card.getAttribute("data-vehicle-id"));
    });

    // Footer general inquiry
    els.footerGeneralInquiry.addEventListener("click", () => openQuoteModal(null, null));

    // Vehicle modal controls
    els.vmCloseBtn.addEventListener("click", () => closeVehicleModal());
    els.vmBackdrop.addEventListener("click", (e) => {
      if (e.target === els.vmBackdrop) closeVehicleModal();
    });

    els.vmInquireBtn.addEventListener("click", () => {
      const v = state.vehiclesById.get(state.activeVehicleId);
      if (v) openQuoteModal(v, null);
    });

    els.vmPrevPhoto.addEventListener("click", () => {
      const v = state.vehiclesById.get(state.activeVehicleId);
      if (!v) return;
      state.vmPhotoIndex -= 1;
      updateActiveGalleryPhoto(v);
    });

    els.vmNextPhoto.addEventListener("click", () => {
      const v = state.vehiclesById.get(state.activeVehicleId);
      if (!v) return;
      state.vmPhotoIndex += 1;
      updateActiveGalleryPhoto(v);
    });

    els.vmThumbs.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-thumb-idx]");
      if (!btn) return;
      const v = state.vehiclesById.get(state.activeVehicleId);
      if (!v) return;
      state.vmPhotoIndex = parseInt(btn.getAttribute("data-thumb-idx"), 10) || 0;
      updateActiveGalleryPhoto(v);
    });

    els.vmPartSearch.addEventListener("input", () => {
      const v = state.vehiclesById.get(state.activeVehicleId);
      if (!v) return;
      state.vmPartQuery = els.vmPartSearch.value;
      renderVehicleParts(v);
    });

    els.vmCatPills.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-vmcat]");
      if (!btn) return;
      const v = state.vehiclesById.get(state.activeVehicleId);
      if (!v) return;
      state.vmPartCategory = btn.getAttribute("data-vmcat") || "";
      renderVehicleParts(v);
    });

    els.vmPartsList.addEventListener("click", (e) => {
      const quoteBtn = e.target.closest("[data-quote-part]");
      if (!quoteBtn) return;
      const partId = quoteBtn.getAttribute("data-quote-part");
      const part = state.partsById.get(partId);
      if (part) openQuoteModal(state.vehiclesById.get(part.car_id), part);
    });

    els.vmMainPhoto.addEventListener("error", () => {
      if (els.vmMainPhoto.dataset.fallbackTried === "1") return;
      const fb = els.vmMainPhoto.dataset.fallbackThumb;
      if (fb && els.vmMainPhoto.src !== fb) {
        els.vmMainPhoto.dataset.fallbackTried = "1";
        els.vmMainPhoto.src = fb;
      }
    });

    // Quote modal controls
    els.qmCloseBtn.addEventListener("click", closeQuoteModal);
    els.qmBackdrop.addEventListener("click", (e) => {
      if (e.target === els.qmBackdrop) closeQuoteModal();
    });
    els.qmBuyerVehicle.addEventListener("input", updateQuoteMessage);
    els.qmBuyerNote.addEventListener("input", updateQuoteMessage);
    els.qmCopyBtn.addEventListener("click", copyInquiryToClipboard);

    // Global keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      const tag = document.activeElement ? document.activeElement.tagName : "";
      const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

      if (e.key === "Escape") {
        if (!els.qmBackdrop.hidden) {
          e.preventDefault();
          closeQuoteModal();
        } else if (state.activeVehicleId) {
          e.preventDefault();
          closeVehicleModal();
        }
        return;
      }

      if (e.key === "/" && !inInput && !state.activeVehicleId && els.qmBackdrop.hidden) {
        e.preventDefault();
        els.globalSearch.focus();
        els.globalSearch.select();
        return;
      }

      if (state.activeVehicleId && els.qmBackdrop.hidden && !inInput) {
        const v = state.vehiclesById.get(state.activeVehicleId);
        if (v && v.photos.length > 1) {
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            state.vmPhotoIndex -= 1;
            updateActiveGalleryPhoto(v);
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            state.vmPhotoIndex += 1;
            updateActiveGalleryPhoto(v);
          }
        }
      }
    });

    // Browser / phone Back button support
    window.addEventListener("popstate", () => {
      const id = parseHashVehicleId();
      if (id && state.vehiclesById.has(id)) {
        if (state.activeVehicleId !== id) {
          openVehicleModal(id, { fromHash: true });
        }
      } else {
        if (!els.qmBackdrop.hidden) closeQuoteModal();
        if (state.activeVehicleId) closeVehicleModal({ fromPopState: true });
      }
    });
  }

  // ==================== Boot ====================
  applyBranding();
  bindEvents();
  loadCatalog();
})();
