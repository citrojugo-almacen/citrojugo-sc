/**
 * Citrojugo SC — Frontend seguro y estable · v2.1
 * Reglas de seguridad aplicadas:
 *   • Cero uso de innerHTML con datos dinámicos (construcción segura vía DOM API).
 *   • Envío atómico e idempotente vía RPC submit_sc_request: un reintento tras
 *     un corte de red devuelve el mismo folio en lugar de duplicar o bloquear.
 *   • El servidor toma nombre/correo/número de empleado del perfil autorizado.
 *   • Borrador local separado por usuario (equipos compartidos en almacén).
 *   • Cero precios, costos ni información de proveedores.
 */
(() => {
  "use strict";

  const CFG = window.CITROJUGO_SC_CONFIG;
  if (!CFG) {
    throw new Error("No se encontró config.js");
  }

  const STATUS_LABELS = Object.freeze({
    pendiente_ax: "Enviada",
    creando_ax: "Procesando",
    borrador_ax: "Borrador en D365",
    en_revision: "En revisión",
    aprobada: "Aprobada",
    en_oc: "Con OC",
    rechazada: "Rechazada",
    cancelada: "Cancelada",
    error_ax: "Requiere revisión"
  });

  const IN_PROGRESS = ["pendiente_ax", "creando_ax", "borrador_ax", "en_revision"];
  const NEEDS_ATTENTION = ["error_ax", "rechazada"];
  const D365_REQ_NAME_MAX = 60;
  const HISTORY_POLL_MS = 60000;
  const MAX_TOASTS = 3;

  const state = {
    supabase: null,
    isDemo: Boolean(CFG.DEMO_PREVIEW_MODE),
    user: null, // { email, full_name, personnel_number, role }
    priorities: [...CFG.PRIORITIES],
    warehouses: [...(CFG.WAREHOUSES || [{ code: "planta_a_tecoman", label: "CJ Planta A Tecomán", is_default: true }])],
    serviceAccounts: [...CFG.SERVICE_ACCOUNTS],
    activeView: "home",
    historyFilter: "all",
    selectedPriority: "MEDIA-CJT",
    selectedWarehouse: "planta_a_tecoman",
    cart: [], // [{ uid, line_type, item_number, description, category_name, quantity, unit_symbol, ledger_account_code, notes }]
    clientRequestId: createUuid(),
    isSubmitting: false,
    searchSeq: 0,
    catalogSearchSeq: 0,
    searchTimer: null,
    catalogTimer: null,
    requests: [],
    requestsLoadedAt: null,
    historyInFlight: null,
    historyPollTimer: null,
    bridgeHealth: null,
    lastFocus: null
  };

  // ==================== UTILIDADES SEGURAS ====================
  function createUuid() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    if (window.crypto && typeof window.crypto.getRandomValues === "function") {
      const b = window.crypto.getRandomValues(new Uint8Array(16));
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "className") node.className = String(v);
      else if (k === "textContent") node.textContent = String(v);
      else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === "dataset" && typeof v === "object") {
        for (const [dk, dv] of Object.entries(v)) {
          node.dataset[dk] = String(dv);
        }
      } else {
        node.setAttribute(k, v === true ? "" : String(v));
      }
    }
    for (const child of Array.isArray(children) ? children : [children]) {
      if (child === null || child === undefined || child === false) continue;
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function clearNode(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  function todayISO() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function formatDateShort(iso) {
    if (!iso) return "—";
    const s = String(iso).slice(0, 10);
    const parts = s.split("-");
    if (parts.length !== 3) return s;
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }

  function formatTime(d) {
    try {
      return d.toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" });
    } catch {
      return "";
    }
  }

  function formatFolio(n) {
    return `SC-WEB-${String(n || 0).padStart(4, "0")}`;
  }

  function roundQty(n) {
    return Math.round(Number(n) * 1000) / 1000;
  }

  function plural(n, one, many) {
    return `${n} ${n === 1 ? one : many}`;
  }

  function showToast(message, kind = "info") {
    const container = $("toast-container");
    if (!container) return;
    const limit = window.innerWidth <= 820 ? 1 : MAX_TOASTS;
    while (container.childElementCount >= limit) {
      container.removeChild(container.firstElementChild);
    }
    const t = el("div", {
      className: `toast ${kind === "error" ? "is-error" : kind === "ok" ? "is-ok" : ""}`,
      role: kind === "error" ? "alert" : "status",
      textContent: message
    });
    container.appendChild(t);
    setTimeout(() => {
      if (t.parentNode) t.parentNode.removeChild(t);
    }, kind === "error" ? 6500 : 3800);
  }

  function sanitizeText(val, maxLen = 250) {
    return String(val ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, maxLen);
  }

  // Traduce errores técnicos a mensajes claros para el usuario
  function friendlyError(err, fallback) {
    const msg = String(err?.message || "");
    if (!msg) return fallback;
    if (/Failed to fetch|NetworkError|network|ERR_/i.test(msg)) {
      return "Sin conexión con el servidor. Revisa tu internet e intenta de nuevo.";
    }
    if (/JWT|expired|refresh_token/i.test(msg)) {
      return "Tu sesión expiró. Vuelve a iniciar sesión.";
    }
    if (/violates check constraint|invalid input syntax/i.test(msg)) {
      return "Algún dato no es válido. Revisa las partidas e intenta de nuevo.";
    }
    return msg.length > 220 ? `${msg.slice(0, 220)}…` : msg;
  }

  function priorityLabel(code) {
    const p = state.priorities.find((x) => x.code === code);
    return p ? p.label.replace(/\s*\(CTJ\)/i, "") : code || "—";
  }

  // Extrae "PrimerNombre PrimerApellido" (ej. "Miguel Ángel Jiménez Panduro" -> "Miguel Jiménez")
  function getShortRequesterName(fullName) {
    const raw = sanitizeText(fullName, 120);
    if (!raw) return "Usuario CTJ";
    const tokens = raw.split(/\s+/).filter(Boolean);
    if (tokens.length === 1) return formatProperWord(tokens[0]);
    const first = tokens[0];
    const last = tokens.length >= 4 ? tokens[2] : tokens[1];
    return `${formatProperWord(first)} ${formatProperWord(last)}`.trim();
  }

  function formatProperWord(w) {
    const s = String(w || "");
    if (!s) return "";
    return s.charAt(0).toLocaleUpperCase("es-MX") + s.slice(1).toLocaleLowerCase("es-MX");
  }

  function getTitlePrefix() {
    const shortName = getShortRequesterName(state.user?.full_name || "");
    return `${shortName} - `;
  }

  function getComposedRequisitionName(conceptRaw) {
    const prefix = getTitlePrefix();
    const concept = sanitizeText(conceptRaw, D365_REQ_NAME_MAX);
    return sanitizeText(`${prefix}${concept}`, D365_REQ_NAME_MAX);
  }

  function updateTitlePreview() {
    const prefix = getTitlePrefix();
    const maxConcept = Math.max(10, D365_REQ_NAME_MAX - prefix.length);
    const input = $("req-title");
    input.maxLength = maxConcept;
    if (input.value.length > maxConcept) {
      input.value = input.value.slice(0, maxConcept);
    }

    $("req-title-prefix").textContent = prefix.trim();
    const full = `${prefix}${input.value.trim()}`;
    $("req-title-preview-value").textContent = full.trim();
    $("req-title-count").textContent = `${full.length} / ${D365_REQ_NAME_MAX}`;
    $("req-title-preview").classList.toggle("is-limit", full.length >= D365_REQ_NAME_MAX);
  }

  // ==================== BORRADOR LOCAL (POR USUARIO) ====================
  function draftKey() {
    const who = state.user?.email || "anon";
    return `${CFG.DRAFT_STORAGE_KEY}:${who}`;
  }

  function normalizeCartLine(line) {
    if (!line || typeof line !== "object") return null;
    const type = line.line_type === "Category" ? "Category" : line.line_type === "Item" ? "Item" : null;
    if (!type) return null;
    const qty = roundQty(line.quantity);
    if (!Number.isFinite(qty) || qty <= 0 || qty > CFG.MAX_QUANTITY) return null;
    const description = sanitizeText(line.description, 250);
    if (description.length < 3) return null;
    const itemNumber = type === "Item" ? sanitizeText(line.item_number, 40) : null;
    if (type === "Item" && !itemNumber) return null;
    return {
      uid: typeof line.uid === "string" && line.uid ? line.uid.slice(0, 64) : createUuid(),
      line_type: type,
      item_number: itemNumber,
      description,
      category_name: sanitizeText(line.category_name || (type === "Item" ? "VARIOS" : "SERVICIOS"), 80),
      quantity: qty,
      unit_symbol: type === "Category" ? "SER" : (sanitizeText(line.unit_symbol, 20) || "PZA"),
      ledger_account_code: type === "Category" ? (sanitizeText(line.ledger_account_code, 30) || null) : null,
      notes: sanitizeText(line.notes, 300)
    };
  }

  let draftTimer = null;
  function saveDraft() {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraftNow, 250);
  }

  function saveDraftNow() {
    if (!state.user) return;
    try {
      const payload = {
        v: 2,
        title: $("req-title")?.value || "",
        requested_date: $("req-date")?.value || todayISO(),
        priority_code: state.selectedPriority,
        warehouse_code: state.selectedWarehouse,
        justification_details: $("req-justification")?.value || "",
        cart: state.cart,
        client_request_id: state.clientRequestId,
        saved_at: new Date().toISOString()
      };
      localStorage.setItem(draftKey(), JSON.stringify(payload));
    } catch {
      // Silencioso si storage está restringido o lleno
    }
  }

  function loadDraft() {
    try {
      // Migración: borrador v1 sin usuario -> solo se adopta si no hay otro
      let raw = localStorage.getItem(draftKey());
      if (!raw) {
        const legacy = localStorage.getItem(CFG.DRAFT_STORAGE_KEY);
        if (legacy) {
          raw = legacy;
          localStorage.removeItem(CFG.DRAFT_STORAGE_KEY);
        }
      }
      if (!raw) return;
      const d = JSON.parse(raw);
      if (!d || typeof d !== "object") return;
      if (typeof d.title === "string") $("req-title").value = d.title.slice(0, D365_REQ_NAME_MAX);
      if (typeof d.requested_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d.requested_date) && d.requested_date >= todayISO()) {
        $("req-date").value = d.requested_date;
      }
      if (typeof d.priority_code === "string" && state.priorities.some((p) => p.code === d.priority_code)) {
        state.selectedPriority = d.priority_code;
      }
      if (typeof d.warehouse_code === "string" && state.warehouses.some((w) => w.code === d.warehouse_code)) {
        state.selectedWarehouse = d.warehouse_code;
      }
      if (typeof d.justification_details === "string") {
        $("req-justification").value = d.justification_details.slice(0, 1000);
      }
      if (Array.isArray(d.cart)) {
        state.cart = d.cart.map(normalizeCartLine).filter(Boolean).slice(0, CFG.MAX_LINES_PER_REQUEST);
      }
      // Conserva el id de envío: si un envío anterior sí llegó al servidor
      // pero la respuesta se perdió, el reintento devuelve el mismo folio.
      if (typeof d.client_request_id === "string" && /^[0-9a-f-]{36}$/i.test(d.client_request_id)) {
        state.clientRequestId = d.client_request_id;
      }
    } catch {
      // Ignorar borrador dañado
    }
  }

  function clearDraftStorage() {
    clearTimeout(draftTimer);
    try {
      localStorage.removeItem(draftKey());
    } catch {}
  }

  // ==================== INICIALIZACIÓN SUPABASE ====================
  function initSupabaseClient() {
    if (state.isDemo) return null;
    if (!window.supabase || typeof window.supabase.createClient !== "function") {
      throw new Error("No se pudo cargar el cliente de Supabase. Recarga la página.");
    }
    return window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        storageKey: "citrojugo-sc-auth"
      }
    });
  }

  function updateFoldSummaries() {
    const pObj = state.priorities.find((p) => p.code === state.selectedPriority);
    const pLabel = pObj ? pObj.label.replace(/\s*\(CTJ\)/i, "") : state.selectedPriority;
    const wObj = state.warehouses.find((w) => w.code === state.selectedWarehouse);
    const wLabel = wObj ? wObj.label : "";
    const dateEl = $("req-date");
    const dateTxt = dateEl?.value ? formatDateShort(dateEl.value) : "Hoy";
    const hSum = $("header-fold-summary");
    if (hSum) hSum.textContent = [wLabel, pLabel, dateTxt].filter(Boolean).join(" · ");

    const iSum = $("items-fold-summary");
    if (iSum) {
      const n = state.cart.length;
      iSum.textContent = n > 0 ? plural(n, "partida agregada", "partidas agregadas") : "Artículo o servicio";
    }

    const moreLbl = $("more-priority-label");
    if (moreLbl) {
      const isArea = pObj && pObj.severity === "area";
      moreLbl.textContent = isArea
        ? `Motivo seleccionado: ${pObj.label} (cambiar)`
        : "Ver más motivos (Mantenimiento, Proyecto, Producción…)";
    }
  }

  // ==================== RENDER DE COMPONENTES ====================
  function selectPriority(code) {
    state.selectedPriority = code;
    $("priority-error").hidden = true;
    renderPriorities();
    saveDraft();
  }

  function renderPriorities() {
    const primaryRow = $("priority-primary-row");
    const areaRow = $("priority-area-row");
    if (!primaryRow || !areaRow) return;
    clearNode(primaryRow);
    clearNode(areaRow);

    const primaryList = state.priorities.filter((p) => ["urgente", "alta", "media", "baja"].includes(p.severity));
    const areaList = state.priorities.filter((p) => !["urgente", "alta", "media", "baja"].includes(p.severity));

    for (const p of primaryList) {
      const selected = state.selectedPriority === p.code;
      primaryRow.appendChild(el("button", {
        type: "button",
        role: "radio",
        title: p.description,
        "aria-checked": String(selected),
        className: ["priority-chip", `is-${p.severity}`, selected ? "is-selected" : ""].join(" ").trim(),
        onClick: () => selectPriority(p.code)
      }, [
        el("span", { className: "prio-dot", "aria-hidden": "true" }),
        el("span", { textContent: p.label.replace(/\s*\(CTJ\)/i, "") })
      ]));
    }

    for (const p of areaList) {
      const selected = state.selectedPriority === p.code;
      areaRow.appendChild(el("button", {
        type: "button",
        role: "radio",
        "aria-checked": String(selected),
        className: ["priority-option", selected ? "is-selected" : ""].join(" ").trim(),
        onClick: () => selectPriority(p.code)
      }, [
        el("strong", { textContent: p.label }),
        el("span", { textContent: p.description })
      ]));
    }

    // Si el motivo elegido es de área, mostrar el desplegable abierto
    const sel = state.priorities.find((p) => p.code === state.selectedPriority);
    if (sel && sel.severity === "area") $("sec-more-priorities").open = true;

    updateFoldSummaries();
  }

  function renderWarehouses() {
    const select = $("req-warehouse");
    if (!select) return;
    clearNode(select);
    for (const w of state.warehouses) {
      select.appendChild(el("option", { value: w.code, textContent: w.label }));
    }
    if (!state.warehouses.some((w) => w.code === state.selectedWarehouse)) {
      const def = state.warehouses.find((w) => w.is_default) || state.warehouses[0];
      state.selectedWarehouse = def ? def.code : "planta_a_tecoman";
    }
    select.value = state.selectedWarehouse;
  }

  function renderServiceAccounts() {
    const select = $("svc-account");
    clearNode(select);
    select.appendChild(el("option", { value: "", textContent: "Asignar después (Compras)" }));
    for (const acc of state.serviceAccounts) {
      select.appendChild(el("option", {
        value: acc.code,
        textContent: `${acc.code} — ${acc.label}`
      }));
    }
  }

  const D365_JUST_MAX = 1000;

  function getJustificationPrefix() {
    const shortName = getShortRequesterName(state.user?.full_name || "");
    return `(${shortName}) `;
  }

  function getComposedJustification(bodyRaw) {
    const prefix = getJustificationPrefix();
    const tag = prefix.trim().toLowerCase();
    const body = sanitizeText(bodyRaw, D365_JUST_MAX);
    if (!body) return "";
    if (body.toLowerCase().startsWith(tag)) return body.slice(0, D365_JUST_MAX);
    return sanitizeText(`${prefix}${body}`, D365_JUST_MAX);
  }

  function updateCharCount() {
    const prefix = getJustificationPrefix();
    const maxBody = Math.max(50, D365_JUST_MAX - prefix.length);
    const ta = $("req-justification");
    if (ta) {
      ta.maxLength = maxBody;
      if (ta.value.length > maxBody) ta.value = ta.value.slice(0, maxBody);
    }
    const raw = (ta?.value || "").trim();
    const composedLen = raw ? getComposedJustification(raw).length : prefix.length;
    const prefixEl = $("req-just-prefix");
    if (prefixEl) prefixEl.textContent = prefix.trim();
    const bodyEl = $("req-just-preview-body");
    if (bodyEl) bodyEl.textContent = raw ? (raw.length > 70 ? `${raw.slice(0, 70)}…` : raw) : "(tu motivo)";
    const countEl = $("just-count");
    if (countEl) countEl.textContent = `${composedLen} / ${D365_JUST_MAX}`;
    const previewEl = $("req-just-preview");
    if (previewEl) previewEl.classList.toggle("is-limit", composedLen >= D365_JUST_MAX);
  }

  const BRIDGE_ADMIN_EMAIL = "dvicencio@ucol.mx";

  function canSeeBridgeStatus() {
    return Boolean(
      state.user &&
      state.user.role === "admin" &&
      String(state.user.email || "").toLowerCase() === BRIDGE_ADMIN_EMAIL
    );
  }

  function getBridgeState() {
    if (state.isDemo) return { cls: "is-demo", text: "Puente D365: vista previa" };
    if (!state.bridgeHealth) return { cls: "is-offline", text: "Puente D365: sin señal" };
    const pingMs = new Date(state.bridgeHealth.last_ping_at).getTime();
    const ageMin = (Date.now() - pingMs) / 60000;
    const isFresh = Number.isFinite(ageMin) && ageMin <= CFG.BRIDGE_ONLINE_MAX_MINUTES;
    if (state.bridgeHealth.ax_session_ok && isFresh) return { cls: "is-online", text: "Puente D365: en línea" };
    return { cls: "is-offline", text: "Puente D365: en espera (tu solicitud se encola)" };
  }

  function renderBridgePill() {
    const show = canSeeBridgeStatus();
    if (!show) {
      document.querySelectorAll(".bridge-pill").forEach((pill) => {
        pill.hidden = true;
        pill.title = "";
      });
      return;
    }
    const s = getBridgeState();
    document.querySelectorAll(".bridge-pill").forEach((pill) => {
      pill.hidden = false;
      pill.classList.remove("is-online", "is-offline", "is-demo");
      pill.classList.add(s.cls);
      const txt = pill.querySelector(".bridge-status-text");
      if (txt) txt.textContent = s.text;
      pill.title = s.cls === "is-offline"
        ? "La extensión del puente no ha reportado señal reciente. Las solicitudes se guardan y se crean en D365 cuando el puente vuelva."
        : "";
    });
  }

  function findLine(uid) {
    return state.cart.find((l) => l.uid === uid);
  }

  function setLineQty(uid, value, inputEl) {
    const line = findLine(uid);
    if (!line) return;
    const num = roundQty(value);
    if (!Number.isFinite(num) || num <= 0 || num > CFG.MAX_QUANTITY) {
      if (inputEl) inputEl.value = String(line.quantity);
      showToast("Ingresa una cantidad válida mayor a 0.", "error");
      return;
    }
    line.quantity = num;
    if (inputEl) inputEl.value = String(num);
    saveDraft();
  }

  function renderCart() {
    const empty = $("cart-empty");
    const list = $("cart-list");
    const clearBtn = $("btn-clear-cart");
    const navBadge = $("nav-cart-count");

    const total = state.cart.length;
    const itemsCount = state.cart.filter((l) => l.line_type === "Item").length;
    const svcCount = total - itemsCount;

    $("cart-lines-summary").textContent = plural(total, "partida", "partidas");
    $("cart-breakdown").textContent = `${plural(itemsCount, "artículo", "artículos")} · ${plural(svcCount, "servicio", "servicios")}`;
    updateFoldSummaries();
    updateMobileSubmitBar();
    updateHomeDraftHint();

    navBadge.hidden = total === 0;
    navBadge.textContent = String(total);
    empty.hidden = total > 0;
    list.hidden = total === 0;
    clearBtn.hidden = total === 0;

    clearNode(list);
    for (const line of state.cart) {
      const uid = line.uid;
      const qtyInput = el("input", {
        type: "number",
        inputmode: "decimal",
        min: "0.001",
        max: String(CFG.MAX_QUANTITY),
        step: "any",
        value: String(line.quantity),
        "aria-label": `Cantidad para ${line.description}`,
        onChange: (e) => setLineQty(uid, e.target.value, e.target)
      });

      const step = (delta) => () => {
        const l = findLine(uid);
        if (!l) return;
        const next = roundQty(Number(l.quantity) + delta);
        if (next <= 0) return;
        setLineQty(uid, next, qtyInput);
      };

      const subParts = [];
      if (line.line_type === "Item") {
        subParts.push(line.item_number);
        if (line.category_name) subParts.push(line.category_name);
      } else {
        subParts.push("Servicio");
        if (line.ledger_account_code) subParts.push(`Cuenta ${line.ledger_account_code}`);
      }

      list.appendChild(el("div", { className: "cart-item" }, [
        el("div", { className: "cart-item-top" }, [
          el("div", { className: "cart-item-text" }, [
            el("div", { className: "cart-item-title", textContent: line.description }),
            el("div", { className: "cart-item-sub", textContent: subParts.join(" · ") }),
            line.notes ? el("div", { className: "cart-item-sub", textContent: `Nota: ${line.notes}` }) : null
          ]),
          el("button", {
            type: "button",
            className: "btn-remove",
            textContent: "Quitar",
            "aria-label": `Quitar ${line.description}`,
            onClick: () => {
              state.cart = state.cart.filter((l) => l.uid !== uid);
              renderCart();
              saveDraft();
            }
          })
        ]),
        el("div", { className: "cart-item-controls" }, [
          el("div", { className: "qty-control" }, [
            el("button", { type: "button", className: "qty-step", "aria-label": "Disminuir cantidad", textContent: "−", onClick: step(-1) }),
            qtyInput,
            el("button", { type: "button", className: "qty-step", "aria-label": "Aumentar cantidad", textContent: "+", onClick: step(1) })
          ]),
          el("span", {
            className: `unit-chip ${line.line_type === "Category" ? "service-chip" : ""}`,
            textContent: line.unit_symbol
          })
        ])
      ]));
    }

    refreshSearchButtons();
  }

  function updateMobileSubmitBar() {
    const bar = $("mobile-submit-bar");
    if (!bar) return;
    const n = state.cart.length;
    bar.hidden = !(n > 0 && state.activeView === "new");
    $("mobile-submit-count").textContent = plural(n, "partida", "partidas");
  }

  function updateHomeDraftHint() {
    const hint = $("home-draft-hint");
    if (!hint) return;
    const n = state.cart.length;
    hint.textContent = n > 0
      ? `Tienes un borrador con ${plural(n, "partida", "partidas")}`
      : "Artículos del catálogo o servicios";
  }

  // Marca en los resultados de búsqueda los artículos que ya están en la solicitud
  function refreshSearchButtons() {
    document.querySelectorAll(".result-row[data-item]").forEach((row) => {
      const line = state.cart.find((l) => l.line_type === "Item" && l.item_number === row.dataset.item);
      const btn = row.querySelector("button");
      if (!btn) return;
      btn.textContent = line ? `+1 (${line.quantity})` : "Agregar";
      btn.classList.toggle("is-in-cart", Boolean(line));
    });
  }

  function renderSearchResults(containerId, rows, { emptyMessage } = {}) {
    const box = $(containerId);
    clearNode(box);
    if (!rows || rows.length === 0) {
      box.appendChild(el("div", {
        className: "search-empty",
        textContent: emptyMessage || "Sin coincidencias en el catálogo de CTJ."
      }));
      return;
    }

    for (const row of rows) {
      box.appendChild(el("div", { className: "result-row", dataset: { item: row.item_number } }, [
        el("div", { className: "item-code", textContent: row.item_number }),
        el("div", { className: "result-text" }, [
          el("div", { className: "item-desc", textContent: row.description }),
          el("div", {
            className: "item-meta",
            textContent: [row.purchase_unit || "PZA", row.category_name || row.product_group || ""].filter(Boolean).join(" · ")
          })
        ]),
        el("button", {
          type: "button",
          className: "btn-secondary btn-small",
          textContent: "Agregar",
          "aria-label": `Agregar ${row.item_number} a la solicitud`,
          onClick: () => addItemToCart(row)
        })
      ]));
    }
    refreshSearchButtons();
  }

  function filteredRequests() {
    return state.requests.filter((r) => {
      switch (state.historyFilter) {
        case "pendiente": return IN_PROGRESS.includes(r.status);
        case "aprobada": return r.status === "aprobada";
        case "en_oc": return r.status === "en_oc" || (Array.isArray(r.ax_po_numbers) && r.ax_po_numbers.length > 0);
        case "atencion": return NEEDS_ATTENTION.includes(r.status);
        default: return true;
      }
    });
  }

  function renderHistory() {
    const tbody = $("history-tbody");
    clearNode(tbody);

    const updated = $("history-updated");
    if (updated) {
      updated.textContent = state.requestsLoadedAt ? `Actualizado a las ${formatTime(state.requestsLoadedAt)}` : "";
    }

    const filtered = filteredRequests();
    if (filtered.length === 0) {
      tbody.appendChild(el("tr", { className: "is-empty" }, [
        el("td", {
          colspan: "8",
          className: "table-empty-cell",
          textContent: state.requests.length === 0
            ? "Aún no tienes solicitudes. Crea la primera desde «Nueva solicitud»."
            : "No hay solicitudes para mostrar en este filtro."
        })
      ]));
      renderHome();
      return;
    }

    for (const r of filtered) {
      const axCell = r.ax_req_number
        ? el("span", { className: "item-code tabular", textContent: r.ax_req_number })
        : el("span", { className: "text-subtle", textContent: "Pendiente" });

      const poCell = Array.isArray(r.ax_po_numbers) && r.ax_po_numbers.length > 0
        ? el("div", { className: "po-chip-group" },
            r.ax_po_numbers.map((po) => el("span", { className: "po-chip", textContent: po }))
          )
        : el("span", { className: "text-subtle-sm", textContent: "Por asignar" });

      const statusCell = el("div", { className: "status-cell" }, [
        el("span", {
          className: `status-badge status-${r.status}`,
          textContent: STATUS_LABELS[r.status] || r.status
        }),
        r.status === "error_ax" && r.ax_error_message
          ? el("div", { className: "status-note", textContent: sanitizeText(r.ax_error_message, 160) })
          : null
      ]);

      const actions = r.status === "pendiente_ax"
        ? el("button", {
            type: "button",
            className: "btn-remove",
            textContent: "Cancelar",
            "aria-label": `Cancelar ${formatFolio(r.local_folio)}`,
            onClick: () => cancelRequest(r)
          })
        : null;

      tbody.appendChild(el("tr", {}, [
        el("td", { className: "tabular text-strong", "data-label": "Folio web", textContent: formatFolio(r.local_folio) }),
        el("td", { "data-label": "Folio SC" }, axCell),
        el("td", { className: "cell-title", "data-label": "Nombre" }, el("div", {}, [
          el("div", { className: "text-strong", textContent: r.title }),
          el("div", { className: "text-subtle-sm", textContent: `Creada ${formatDateShort(r.created_at)}` })
        ])),
        el("td", { "data-label": "Prioridad", textContent: priorityLabel(r.priority_code) }),
        el("td", { "data-label": "Estado" }, statusCell),
        el("td", { "data-label": "Orden de compra" }, poCell),
        el("td", { className: "tabular", "data-label": "Requerida", textContent: formatDateShort(r.requested_date) }),
        el("td", { className: "cell-actions" }, actions)
      ]));
    }
    renderHome();
  }

  function renderHome() {
    const reqs = state.requests;
    const set = (id, v) => { const n = $(id); if (n) n.textContent = String(v); };
    set("stat-proceso", reqs.filter((r) => IN_PROGRESS.includes(r.status)).length);
    set("stat-aprobadas", reqs.filter((r) => r.status === "aprobada").length);
    set("stat-oc", reqs.filter((r) => r.status === "en_oc" || (r.ax_po_numbers || []).length > 0).length);
    const attention = reqs.filter((r) => NEEDS_ATTENTION.includes(r.status)).length;
    set("stat-atencion", attention);
    const alertStat = document.querySelector(".stat.is-alert");
    if (alertStat) alertStat.classList.toggle("has-items", attention > 0);

    const list = $("home-recent-list");
    if (!list) return;
    clearNode(list);
    const recent = reqs.slice(0, 4);
    if (recent.length === 0) {
      list.appendChild(el("li", { className: "recent-empty", textContent: "Todavía no hay solicitudes registradas." }));
      return;
    }
    for (const r of recent) {
      list.appendChild(el("li", {}, [
        el("button", {
          type: "button",
          className: "recent-item",
          onClick: () => switchView("history")
        }, [
          el("span", { className: "recent-folio tabular", textContent: r.ax_req_number ? `SC ${r.ax_req_number}` : formatFolio(r.local_folio) }),
          el("span", { className: "recent-title", textContent: r.title }),
          el("span", { className: `status-badge status-${r.status}`, textContent: STATUS_LABELS[r.status] || r.status })
        ])
      ]));
    }
  }

  // ==================== LÓGICA DE CARRITO ====================
  function addItemToCart(item) {
    const existing = state.cart.find((l) => l.line_type === "Item" && l.item_number === item.item_number);
    if (existing) {
      existing.quantity = roundQty(Number(existing.quantity) + 1);
      renderCart();
      saveDraft();
      showToast(`${item.item_number}: cantidad ${existing.quantity}.`, "ok");
      return;
    }

    if (state.cart.length >= CFG.MAX_LINES_PER_REQUEST) {
      showToast(`Máximo ${CFG.MAX_LINES_PER_REQUEST} partidas por solicitud.`, "error");
      return;
    }

    const line = normalizeCartLine({
      uid: createUuid(),
      line_type: "Item",
      item_number: item.item_number,
      description: item.description,
      category_name: item.category_name || item.product_group || "VARIOS",
      quantity: 1,
      unit_symbol: item.purchase_unit || "PZA",
      ledger_account_code: null,
      notes: ""
    });
    if (!line) {
      showToast("Este artículo no tiene datos suficientes para agregarse.", "error");
      return;
    }
    state.cart.push(line);
    renderCart();
    saveDraft();
    showToast(`${item.item_number} agregado.`, "ok");
  }

  function addServiceToCart() {
    if (state.cart.length >= CFG.MAX_LINES_PER_REQUEST) {
      showToast(`Máximo ${CFG.MAX_LINES_PER_REQUEST} partidas por solicitud.`, "error");
      return;
    }

    const desc = sanitizeText($("svc-desc").value, 250);
    const qty = Number($("svc-qty").value);
    const account = sanitizeText($("svc-account").value, 30) || null;
    const notes = sanitizeText($("svc-notes").value, 300);

    if (desc.length < 5) {
      showToast("Describe el servicio con al menos 5 caracteres.", "error");
      $("svc-desc").focus();
      return;
    }
    if (!Number.isFinite(qty) || qty <= 0 || qty > CFG.MAX_QUANTITY) {
      showToast("Ingresa una cantidad válida mayor a 0.", "error");
      $("svc-qty").focus();
      return;
    }

    state.cart.push(normalizeCartLine({
      uid: createUuid(),
      line_type: "Category",
      item_number: null,
      description: desc,
      category_name: "SERVICIOS",
      quantity: qty,
      unit_symbol: "SER",
      ledger_account_code: account,
      notes
    }));

    $("svc-desc").value = "";
    $("svc-qty").value = "1";
    $("svc-notes").value = "";
    renderCart();
    saveDraft();
    showToast("Servicio agregado a la solicitud.", "ok");
    $("svc-desc").focus();
  }

  // ==================== BÚSQUEDA DE CATÁLOGO ====================
  async function executeCatalogSearch(query, targetId, isMainCatalog = false) {
    const clean = sanitizeText(query, 80);
    const box = $(targetId);
    const seq = isMainCatalog ? ++state.catalogSearchSeq : ++state.searchSeq;

    if (clean.length < CFG.SEARCH_MIN_CHARS) {
      clearNode(box);
      box.appendChild(el("div", {
        className: "search-empty",
        textContent: `Escribe al menos ${CFG.SEARCH_MIN_CHARS} letras o dígitos para buscar artículos.`
      }));
      return;
    }

    box.setAttribute("aria-busy", "true");
    if (!box.querySelector(".result-row")) {
      clearNode(box);
      box.appendChild(el("div", { className: "search-empty", textContent: "Buscando…" }));
    }

    try {
      let rows = [];
      if (state.isDemo) {
        const q = clean.toLowerCase();
        rows = CFG.DEMO_CATALOG.filter((p) =>
          p.item_number.toLowerCase().includes(q) ||
          p.description.toLowerCase().includes(q) ||
          (p.category_name || "").toLowerCase().includes(q)
        );
      } else {
        const { data, error } = await state.supabase.rpc("search_ax_catalog", {
          p_query: clean,
          p_limit: CFG.SEARCH_LIMIT
        });
        if (error) throw error;
        rows = Array.isArray(data) ? data : [];
      }

      // Evita condiciones de carrera si el usuario siguió escribiendo
      const latestSeq = isMainCatalog ? state.catalogSearchSeq : state.searchSeq;
      if (seq !== latestSeq) return;

      renderSearchResults(targetId, rows, {
        emptyMessage: `No se encontraron artículos para «${clean}». Si es un servicio, usa la pestaña Servicio.`
      });
    } catch (err) {
      const latestSeq = isMainCatalog ? state.catalogSearchSeq : state.searchSeq;
      if (seq !== latestSeq) return;
      clearNode(box);
      box.appendChild(el("div", {
        className: "search-empty text-danger",
        textContent: `No fue posible consultar el catálogo: ${friendlyError(err, "error de red")}`
      }));
    } finally {
      box.removeAttribute("aria-busy");
    }
  }

  // ==================== VALIDACIÓN Y ENVÍO ====================
  function validateRequest() {
    const concept = sanitizeText($("req-title").value, D365_REQ_NAME_MAX);
    const title = getComposedRequisitionName(concept);
    const reqDate = $("req-date").value;
    const justificationRaw = sanitizeText($("req-justification").value, D365_JUST_MAX);
    const justification = getComposedJustification(justificationRaw);

    const fail = (message, focus, section) => ({ ok: false, message, focus, section });

    if (concept.length < 4) return fail("Escribe un nombre o motivo breve de al menos 4 caracteres.", "req-title", "sec-header");
    if (!reqDate || !/^\d{4}-\d{2}-\d{2}$/.test(reqDate)) return fail("Selecciona una fecha requerida válida.", "req-date", "sec-header");
    if (reqDate < todayISO()) return fail("La fecha requerida no puede ser anterior a hoy.", "req-date", "sec-header");
    if (!state.selectedPriority || !state.priorities.some((p) => p.code === state.selectedPriority)) {
      return fail("Selecciona una prioridad o justificación.", null, "sec-header");
    }
    if (!state.selectedWarehouse || !state.warehouses.some((w) => w.code === state.selectedWarehouse)) {
      return fail("Selecciona el almacén destino.", "req-warehouse", "sec-header");
    }
    if (justificationRaw.length < 5) return fail("Explica brevemente para qué se necesita (mínimo 5 caracteres).", "req-justification", "sec-header");
    if (state.cart.length === 0) return fail("Agrega al menos un artículo o servicio antes de enviar.", "item-search-input", "sec-items");

    const lines = state.cart.map(normalizeCartLine);
    if (lines.some((l) => !l)) return fail("Hay una partida con datos incompletos. Quítala y vuelve a agregarla.", null, "sec-items");

    return {
      ok: true,
      data: {
        title,
        requested_date: reqDate,
        priority_code: state.selectedPriority,
        warehouse_code: state.selectedWarehouse,
        justification_details: justification,
        lines: lines.map((l) => ({
          line_type: l.line_type,
          item_number: l.line_type === "Item" ? l.item_number : null,
          description: l.description,
          category_name: l.category_name,
          quantity: l.quantity,
          unit_symbol: l.unit_symbol,
          ledger_account_code: l.line_type === "Category" ? l.ledger_account_code : null,
          notes: l.notes || null
        }))
      }
    };
  }

  function resetNewRequestForm() {
    state.cart = [];
    state.clientRequestId = createUuid();
    $("req-title").value = "";
    $("req-justification").value = "";
    $("req-date").value = todayISO();
    state.selectedPriority = "MEDIA-CJT";
    const defW = state.warehouses.find((w) => w.is_default) || state.warehouses[0];
    state.selectedWarehouse = defW ? defW.code : "planta_a_tecoman";
    clearDraftStorage();
    updateTitlePreview();
    updateCharCount();
    renderWarehouses();
    renderPriorities();
    renderCart();
  }

  async function submitRequest() {
    if (state.isSubmitting) return;
    const errBox = $("form-error");
    errBox.hidden = true;

    const validation = validateRequest();
    if (!validation.ok) {
      errBox.textContent = validation.message;
      errBox.hidden = false;
      if (validation.section && $(validation.section)) $(validation.section).open = true;
      if (validation.focus && $(validation.focus)) {
        $(validation.focus).focus();
        $(validation.focus).scrollIntoView({ block: "center", behavior: "smooth" });
      }
      return;
    }

    state.isSubmitting = true;
    saveDraftNow(); // asegura que el id de envío quede guardado antes de la red
    const btn = $("btn-submit-sc");
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    btn.textContent = "Enviando…";

    try {
      const payload = validation.data;
      let folio = 0;

      if (state.isDemo) {
        folio = Math.max(106, ...state.requests.map((r) => r.local_folio || 0)) + 1;
        state.requests.unshift({
          id: createUuid(),
          local_folio: folio,
          title: payload.title,
          priority_code: payload.priority_code,
          justification_details: payload.justification_details,
          requested_date: payload.requested_date,
          status: "pendiente_ax",
          ax_req_number: null,
          ax_po_numbers: [],
          created_at: new Date().toISOString(),
          lines_count: payload.lines.length
        });
      } else {
        const { data, error } = await state.supabase.rpc("submit_sc_request", {
          p_client_request_id: state.clientRequestId,
          p_header: {
            title: payload.title,
            priority_code: payload.priority_code,
            warehouse_code: payload.warehouse_code,
            justification_details: payload.justification_details,
            requested_date: payload.requested_date
          },
          p_lines: payload.lines
        });
        if (error) throw error;
        const row = Array.isArray(data) ? data[0] : data;
        if (!row || !row.local_folio) throw new Error("El servidor no devolvió folio. Intenta de nuevo; no se duplicará.");
        folio = row.local_folio;
      }

      resetNewRequestForm();
      if (!state.isDemo) refreshHistory({ silent: true });
      renderHistory();

      $("modal-title").textContent = state.isDemo ? "Solicitud de ejemplo registrada" : "Solicitud enviada";
      $("modal-text").textContent = state.isDemo
        ? "Vista previa: este folio es solo de ejemplo."
        : "Tu solicitud quedó registrada. El puente la creará como borrador en D365 y aquí verás el folio oficial.";
      $("modal-folio-value").textContent = formatFolio(folio);
      openModal();
    } catch (err) {
      // El id de envío se conserva: reintentar es seguro y no duplica.
      errBox.textContent = `No se pudo enviar la solicitud: ${friendlyError(err, "verifica tu conexión e intenta de nuevo.")} Puedes volver a intentarlo; no se duplicará.`;
      errBox.hidden = false;
    } finally {
      state.isSubmitting = false;
      btn.disabled = false;
      btn.removeAttribute("aria-busy");
      btn.textContent = "Enviar solicitud";
    }
  }

  async function cancelRequest(r) {
    if (!window.confirm(`¿Cancelar la solicitud ${formatFolio(r.local_folio)}?\n\n«${r.title}»`)) return;
    try {
      if (state.isDemo) {
        r.status = "cancelada";
      } else {
        const { error } = await state.supabase.rpc("cancel_my_sc_request", { p_request_id: r.id });
        if (error) throw error;
        await refreshHistory({ silent: true });
      }
      renderHistory();
      showToast("Solicitud cancelada.", "ok");
    } catch (err) {
      showToast(friendlyError(err, "No se pudo cancelar."), "error");
      refreshHistory({ silent: true });
    }
  }

  // ==================== DATOS DE SUPABASE ====================
  async function refreshHistory({ silent = false } = {}) {
    if (state.isDemo) {
      state.requestsLoadedAt = new Date();
      renderHistory();
      return true;
    }
    if (!state.supabase || !state.user) return false;
    if (state.historyInFlight) return state.historyInFlight;

    state.historyInFlight = (async () => {
      try {
        let q = state.supabase
          .from("sc_requests")
          .select("id, local_folio, title, priority_code, requested_date, status, ax_req_number, ax_po_numbers, ax_error_message, created_at")
          .order("created_at", { ascending: false })
          .limit(100);
        // "Mis solicitudes": aunque compras/admin pueden ver todas por RLS, aquí solo las propias
        q = q.eq("created_by_email", state.user.email);
        const { data, error } = await q;
        if (error) throw error;
        state.requests = Array.isArray(data) ? data : [];
        state.requestsLoadedAt = new Date();
        renderHistory();
        return true;
      } catch (err) {
        if (!silent) showToast(friendlyError(err, "No se pudo actualizar el listado de solicitudes."), "error");
        return false;
      } finally {
        state.historyInFlight = null;
      }
    })();
    return state.historyInFlight;
  }

  async function refreshBridgeHealth() {
    if (state.isDemo || !state.supabase || !canSeeBridgeStatus()) {
      state.bridgeHealth = null;
      renderBridgePill();
      return;
    }
    try {
      const { data, error } = await state.supabase.rpc("get_sc_bridge_health");
      if (error) throw error;
      state.bridgeHealth = Array.isArray(data) && data.length > 0 ? data[0] : null;
    } catch {
      state.bridgeHealth = null;
    }
    renderBridgePill();
  }

  async function loadCatalogMetadata() {
    if (state.isDemo) return;
    try {
      const [pRes, aRes, wRes] = await Promise.all([
        state.supabase.from("sc_priorities").select("code, label, description, severity").eq("is_selectable", true).order("sort_order"),
        state.supabase.from("sc_service_accounts").select("account_code, friendly_name, is_confirmed").order("sort_order"),
        state.supabase.from("sc_warehouses").select("code, label, is_default").eq("is_active", true).order("sort_order")
      ]);
      if (Array.isArray(pRes.data) && pRes.data.length > 0) {
        state.priorities = pRes.data;
      }
      if (Array.isArray(aRes.data) && aRes.data.length > 0) {
        state.serviceAccounts = aRes.data.map((a) => ({
          code: a.account_code,
          label: a.friendly_name,
          is_confirmed: a.is_confirmed
        }));
      }
      if (Array.isArray(wRes.data) && wRes.data.length > 0) {
        state.warehouses = wRes.data;
      }
    } catch {
      // Se usan los respaldos de config.js
    }
    if (!state.priorities.some((p) => p.code === state.selectedPriority) && state.priorities[0]) {
      state.selectedPriority = state.priorities[0].code;
    }
    if (!state.warehouses.some((w) => w.code === state.selectedWarehouse)) {
      const defW = state.warehouses.find((w) => w.is_default) || state.warehouses[0];
      if (defW) state.selectedWarehouse = defW.code;
    }
  }

  // Refresco automático del estatus mientras la pestaña está visible
  function startPolling() {
    stopPolling();
    state.historyPollTimer = setInterval(() => {
      if (document.hidden || !state.user) return;
      if (state.activeView === "history" || state.activeView === "home") {
        refreshHistory({ silent: true });
        refreshBridgeHealth();
      }
    }, HISTORY_POLL_MS);
  }

  function stopPolling() {
    if (state.historyPollTimer) clearInterval(state.historyPollTimer);
    state.historyPollTimer = null;
  }

  // ==================== NAVEGACIÓN & SESIÓN ====================
  const VIEW_META = {
    new: ["Nueva solicitud de compra", "Llena lo esencial, agrega tus partidas y obtén tu folio."],
    history: ["Mis solicitudes", "Consulta el avance de tus solicitudes y su orden de compra."],
    catalog: ["Catálogo", "Busca artículos y agrégalos directo a tu solicitud."]
  };

  function switchView(viewName) {
    if (!["home", "new", "history", "catalog"].includes(viewName)) viewName = "home";
    state.activeView = viewName;
    document.querySelectorAll(".nav-item").forEach((btn) => {
      const on = btn.dataset.view === viewName;
      btn.classList.toggle("is-active", on);
      if (on) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });
    const isHome = viewName === "home";
    $("view-home").hidden = !isHome;
    $("view-head").hidden = isHome;
    $("view-new").hidden = viewName !== "new";
    $("view-history").hidden = viewName !== "history";
    $("view-catalog").hidden = viewName !== "catalog";

    const activeEl = $(`view-${viewName}`);
    if (activeEl) {
      activeEl.classList.remove("view-enter");
      void activeEl.offsetWidth;
      activeEl.classList.add("view-enter");
    }

    if (!isHome) {
      $("page-title").textContent = VIEW_META[viewName][0];
      $("page-subtitle").textContent = VIEW_META[viewName][1];
    }
    if (viewName === "history" || viewName === "home") {
      refreshHistory({ silent: viewName === "home" });
    }
    updateMobileSubmitBar();
    window.scrollTo({ top: 0 });
  }

  function getInitials(fullName) {
    const shortName = getShortRequesterName(fullName);
    const parts = shortName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return (shortName.slice(0, 2) || "CJ").toUpperCase();
  }

  function applyTheme(theme) {
    const next = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", next);
    const lbl = $("theme-label");
    if (lbl) lbl.textContent = next === "dark" ? "Tema claro" : "Tema oscuro";
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", next === "dark" ? "#121C14" : "#3D6B41");
    try {
      localStorage.setItem("citrojugo_sc_theme", next);
    } catch {}
  }

  function applySidebarCollapsed(collapsed) {
    const sb = $("app-sidebar");
    const toggle = $("btn-sidebar-toggle");
    if (!sb) return;
    sb.classList.toggle("is-collapsed", Boolean(collapsed));
    if (toggle) {
      toggle.setAttribute("aria-expanded", String(!collapsed));
      toggle.title = collapsed ? "Expandir menú" : "Contraer menú";
    }
    try {
      localStorage.setItem("citrojugo_sc_sidebar_collapsed", collapsed ? "1" : "0");
    } catch {}
  }

  function openMobileSidebar() {
    $("app-sidebar").classList.add("is-mobile-open");
    $("sidebar-backdrop").hidden = false;
    $("btn-mobile-menu")?.setAttribute("aria-expanded", "true");
  }

  function closeMobileSidebar() {
    const sb = $("app-sidebar");
    const bd = $("sidebar-backdrop");
    if (sb) sb.classList.remove("is-mobile-open");
    if (bd) bd.hidden = true;
    $("btn-mobile-menu")?.setAttribute("aria-expanded", "false");
  }

  function initSidebar() {
    let collapsed = true;
    try {
      const saved = localStorage.getItem("citrojugo_sc_sidebar_collapsed");
      if (saved === "0") collapsed = false;
    } catch {}
    applySidebarCollapsed(collapsed);
  }

  function initTheme() {
    let saved = null;
    try {
      saved = localStorage.getItem("citrojugo_sc_theme");
    } catch {}
    if (!saved && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) saved = "dark";
    applyTheme(saved || "light");
  }

  function openModal() {
    state.lastFocus = document.activeElement;
    $("confirm-modal").hidden = false;
    document.body.classList.add("modal-open");
    setTimeout(() => $("btn-modal-close").focus(), 30);
  }

  function closeModal() {
    if ($("confirm-modal").hidden) return;
    $("confirm-modal").hidden = true;
    document.body.classList.remove("modal-open");
    if (state.lastFocus && typeof state.lastFocus.focus === "function") state.lastFocus.focus();
  }

  function enterApp(user) {
    state.user = {
      email: String(user.email || "").toLowerCase(),
      full_name: user.full_name || "Usuario",
      personnel_number: user.personnel_number || null,
      role: user.role || "requester"
    };
    state.clientRequestId = createUuid();
    state.cart = [];

    $("user-display-name").textContent = state.user.full_name;
    $("user-display-email").textContent = state.user.email;
    $("user-avatar").textContent = getInitials(state.user.full_name);
    const firstName = getShortRequesterName(state.user.full_name).split(/\s+/)[0] || "";
    $("welcome-title").textContent = firstName ? `Hola, ${firstName}` : "Bienvenido";

    $("auth-screen").hidden = true;
    $("app-shell").hidden = false;
    $("demo-banner").hidden = !state.isDemo;

    $("req-date").value = todayISO();
    $("req-date").min = todayISO();
    renderServiceAccounts();
    loadDraft();
    renderWarehouses();
    renderPriorities();
    updateTitlePreview();
    updateCharCount();
    renderCart();
    renderBridgePill();
    renderHistory();
    switchView("home");
    startPolling();
  }

  function leaveApp(message) {
    stopPolling();
    saveDraftNow();
    state.user = null;
    state.requests = [];
    state.requestsLoadedAt = null;
    state.cart = [];
    state.bridgeHealth = null;
    renderBridgePill();
    closeModal();
    closeMobileSidebar();
    clearNode($("history-tbody"));
    clearNode($("item-search-results"));
    clearNode($("catalog-search-results"));
    $("item-search-input").value = "";
    $("catalog-search-input").value = "";
    $("app-shell").hidden = true;
    $("auth-screen").hidden = false;
    $("auth-password").value = "";
    const errEl = $("auth-error");
    if (message) {
      errEl.textContent = message;
      errEl.hidden = false;
    } else {
      errEl.hidden = true;
    }
  }

  async function fetchProfile(email) {
    const { data, error } = await state.supabase
      .from("sc_authorized_users")
      .select("email, full_name, personnel_number, role, is_active")
      .eq("email", email)
      .maybeSingle();
    if (error) throw error;
    if (!data || !data.is_active) return null;
    if (data.role === "bridge") return null; // la cuenta del puente no usa la app web
    return data;
  }

  async function handlePasswordLogin(e) {
    e.preventDefault();
    const errEl = $("auth-error");
    errEl.hidden = true;

    const email = sanitizeText($("auth-email").value, 160).toLowerCase();
    const password = String($("auth-password").value || "");
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      errEl.textContent = "Ingresa un correo electrónico válido.";
      errEl.hidden = false;
      $("auth-email").focus();
      return;
    }
    if (password.length < 6) {
      errEl.textContent = "Ingresa tu contraseña (mínimo 6 caracteres).";
      errEl.hidden = false;
      $("auth-password").focus();
      return;
    }

    if (state.isDemo) {
      const localPart = email.split("@")[0].replace(/[._-]+/g, " ");
      const demoName = localPart.split(/\s+/).filter(Boolean).map(formatProperWord).join(" ") || "Usuario Demo";
      $("auth-password").value = "";
      state.requests = CFG.DEMO_REQUESTS.map((r) => ({ ...r }));
      enterApp({ email, full_name: demoName, personnel_number: null, role: "requester" });
      return;
    }

    if (!state.supabase) {
      errEl.textContent = "La aplicación no terminó de cargar. Recarga la página e intenta de nuevo.";
      errEl.hidden = false;
      return;
    }

    const btn = $("auth-submit");
    btn.disabled = true;
    btn.textContent = "Validando…";
    try {
      const { data, error } = await state.supabase.auth.signInWithPassword({ email, password });
      $("auth-password").value = "";
      if (error || !data?.user) {
        const msg = String(error?.message || "");
        if (/rate|too many/i.test(msg)) throw new Error("Demasiados intentos. Espera un minuto e intenta de nuevo.");
        if (/fetch|network/i.test(msg)) throw new Error("Sin conexión con el servidor. Revisa tu internet.");
        throw new Error("Correo o contraseña incorrectos.");
      }

      const profile = await fetchProfile(email);
      if (!profile) {
        await state.supabase.auth.signOut();
        throw new Error("Tu cuenta no está activa en Citrojugo SC. Solicita acceso a Almacén/TI.");
      }

      await loadCatalogMetadata();
      enterApp(profile);
      refreshBridgeHealth();
    } catch (err) {
      errEl.textContent = friendlyError(err, "No se pudo iniciar sesión. Intenta de nuevo.");
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = "Iniciar sesión";
    }
  }

  async function bootstrapAuth() {
    if (state.isDemo) {
      $("auth-demo-box").hidden = false;
      return;
    }

    state.supabase = initSupabaseClient();

    // Si la sesión se cierra en otra pestaña o el token ya no se puede renovar
    state.supabase.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT" && state.user) {
        leaveApp("Tu sesión terminó. Vuelve a iniciar sesión.");
      }
    });

    const { data: { session } } = await state.supabase.auth.getSession();
    if (!session || !session.user) return;

    const email = String(session.user.email || "").toLowerCase();
    let profile = null;
    try {
      profile = await fetchProfile(email);
    } catch (err) {
      // Error de red: no cerrar la sesión, solo avisar
      showToast(friendlyError(err, "No se pudo validar tu sesión."), "error");
      return;
    }

    if (!profile) {
      await state.supabase.auth.signOut();
      const errEl = $("auth-error");
      errEl.textContent = "Tu correo no está autorizado en Citrojugo SC. Solicita acceso a Almacén/TI.";
      errEl.hidden = false;
      return;
    }

    await loadCatalogMetadata();
    enterApp(profile);
    refreshBridgeHealth();
  }

  // ==================== EVENTOS ====================
  function selectTab(which) {
    const isItem = which === "item";
    const tItem = $("tab-item");
    const tSvc = $("tab-service");
    tItem.classList.toggle("is-active", isItem);
    tSvc.classList.toggle("is-active", !isItem);
    tItem.setAttribute("aria-selected", String(isItem));
    tSvc.setAttribute("aria-selected", String(!isItem));
    tItem.tabIndex = isItem ? 0 : -1;
    tSvc.tabIndex = isItem ? -1 : 0;
    $("pane-item").hidden = !isItem;
    $("pane-service").hidden = isItem;
    (isItem ? $("item-search-input") : $("svc-desc")).focus();
  }

  function bindSearch(inputId, buttonId, resultsId, isMain) {
    const input = $(inputId);
    const timerKey = isMain ? "catalogTimer" : "searchTimer";
    input.addEventListener("input", () => {
      clearTimeout(state[timerKey]);
      state[timerKey] = setTimeout(() => executeCatalogSearch(input.value, resultsId, isMain), CFG.SEARCH_DEBOUNCE_MS);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        clearTimeout(state[timerKey]);
        executeCatalogSearch(input.value, resultsId, isMain);
      }
    });
    $(buttonId).addEventListener("click", () => {
      clearTimeout(state[timerKey]);
      executeCatalogSearch(input.value, resultsId, isMain);
    });
  }

  function bindEvents() {
    $("auth-form").addEventListener("submit", handlePasswordLogin);
    $("btn-toggle-password").addEventListener("click", () => {
      const input = $("auth-password");
      const btn = $("btn-toggle-password");
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      btn.textContent = show ? "Ocultar" : "Mostrar";
      btn.setAttribute("aria-pressed", String(show));
      btn.setAttribute("aria-label", show ? "Ocultar contraseña" : "Mostrar contraseña");
    });
    $("btn-enter-demo").addEventListener("click", () => {
      state.requests = CFG.DEMO_REQUESTS.map((r) => ({ ...r }));
      enterApp({
        email: "diego.vicencio@citrojugo.com.mx",
        full_name: "Diego Uriel Vicencio Alvarez",
        personnel_number: null,
        role: "requester"
      });
    });

    $("btn-logout").addEventListener("click", async () => {
      if (!state.isDemo && state.supabase) {
        try { await state.supabase.auth.signOut(); } catch {}
      }
      leaveApp();
    });

    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchView(btn.dataset.view);
        closeMobileSidebar();
      });
    });
    document.querySelectorAll("[data-go]").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchView(btn.dataset.go);
        closeMobileSidebar();
      });
    });

    $("btn-sidebar-toggle").addEventListener("click", () => {
      if (window.innerWidth <= 820) {
        closeMobileSidebar();
        return;
      }
      applySidebarCollapsed(!$("app-sidebar").classList.contains("is-collapsed"));
    });

    $("btn-mobile-menu").addEventListener("click", openMobileSidebar);
    $("sidebar-backdrop").addEventListener("click", closeMobileSidebar);

    // Pestañas Artículo / Servicio (con flechas de teclado)
    $("tab-item").addEventListener("click", () => selectTab("item"));
    $("tab-service").addEventListener("click", () => selectTab("service"));
    document.querySelector(".segmented").addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        selectTab($("tab-item").classList.contains("is-active") ? "service" : "item");
        (document.querySelector(".segmented .is-active") || {}).focus?.();
      }
    });

    bindSearch("item-search-input", "btn-item-search", "item-search-results", false);
    bindSearch("catalog-search-input", "btn-catalog-search", "catalog-search-results", true);

    $("btn-add-service").addEventListener("click", addServiceToCart);
    $("svc-desc").addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); addServiceToCart(); }
    });
    $("btn-submit-sc").addEventListener("click", submitRequest);
    $("btn-clear-cart").addEventListener("click", () => {
      if (state.cart.length === 0) return;
      if (!window.confirm(`¿Quitar las ${state.cart.length} partidas de la solicitud?`)) return;
      state.cart = [];
      renderCart();
      saveDraft();
    });
    $("btn-mobile-review").addEventListener("click", () => {
      $("cart-panel").scrollIntoView({ behavior: "smooth", block: "start" });
    });

    // Auto-guardado de borrador + vista previa del Nombre de la SC en D365
    $("req-title").addEventListener("input", () => {
      updateTitlePreview();
      saveDraft();
    });
    $("req-warehouse").addEventListener("change", (e) => {
      state.selectedWarehouse = e.target.value;
      updateFoldSummaries();
      saveDraft();
    });
    $("req-date").addEventListener("change", () => {
      updateFoldSummaries();
      saveDraft();
    });
    $("req-justification").addEventListener("input", () => {
      updateCharCount();
      saveDraft();
    });

    // Filtros de historial
    document.querySelectorAll(".filter-pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        document.querySelectorAll(".filter-pill").forEach((p) => {
          p.classList.remove("is-active");
          p.setAttribute("aria-pressed", "false");
        });
        pill.classList.add("is-active");
        pill.setAttribute("aria-pressed", "true");
        state.historyFilter = pill.dataset.filter;
        renderHistory();
      });
    });

    $("btn-refresh-history").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      const [ok] = await Promise.all([refreshHistory(), refreshBridgeHealth()]);
      btn.disabled = false;
      if (ok) showToast("Estatus actualizado.", "ok");
    });

    // Modal
    $("btn-modal-close").addEventListener("click", closeModal);
    $("btn-modal-history").addEventListener("click", () => {
      closeModal();
      switchView("history");
    });
    $("confirm-modal").addEventListener("click", (e) => {
      if (e.target === e.currentTarget) closeModal();
    });

    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (!$("confirm-modal").hidden) closeModal();
      else if ($("app-sidebar").classList.contains("is-mobile-open")) closeMobileSidebar();
    });

    $("btn-theme-toggle").addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme") || "light";
      applyTheme(cur === "dark" ? "light" : "dark");
    });

    // Al volver a la pestaña, refrescar estatus
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.user && (state.activeView === "history" || state.activeView === "home")) {
        refreshHistory({ silent: true });
        refreshBridgeHealth();
      }
    });

    // Guardar borrador al cerrar la pestaña
    window.addEventListener("pagehide", saveDraftNow);
  }

  // ==================== ANIMACIÓN DE ENTRADA (ESTILO APP RESGUARDOS) ====================
  const SPLASH_KEY = "citrojugo_sc_splash_seen";

  function showSplash() {
    let skip = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    try {
      if (sessionStorage.getItem(SPLASH_KEY)) skip = true;
      sessionStorage.setItem(SPLASH_KEY, "1");
    } catch {}
    if (skip) return;

    const dropsWrap = el("div", { className: "splashDrops" });
    for (let i = 0; i < 16; i++) dropsWrap.appendChild(document.createElement("i"));

    const wordWrap = el("div", { className: "splashWord" });
    for (const ch of "Citrojugo") wordWrap.appendChild(el("span", { textContent: ch }));

    const logoImg = el("img", { className: "splashLogo", src: "logo-cj-oficial.png", alt: "" });

    const splash = el("div", { className: "splash", "aria-hidden": "true" }, [
      el("div", { className: "splashGlow" }),
      el("div", { className: "splashRings" }, [el("span"), el("span"), el("span")]),
      dropsWrap,
      el("div", { className: "splashCore" }, [logoImg]),
      wordWrap,
      el("div", { className: "splashSub", textContent: "Solicitudes de compra" }),
      el("div", { className: "splashBar", "aria-hidden": "true" }, [el("i")]),
      el("div", { className: "sp-sign on-dark splashSign" }, [
        el("span", { textContent: "Arquitectura y desarrollo" }),
        el("b", { textContent: "Diego Uriel Vicencio Álvarez" })
      ])
    ]);

    document.body.appendChild(splash);
    document.body.classList.add("splashing");

    let done = false;
    let timer = null;

    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      document.removeEventListener("keydown", finish, true);

      document.body.classList.remove("splashing");
      document.body.classList.add("afterSplash");
      splash.classList.add("out");

      setTimeout(() => {
        if (splash.parentNode) splash.parentNode.removeChild(splash);
        setTimeout(() => document.body.classList.remove("afterSplash"), 850);
      }, 980);
    }

    // Antes eran 7 s obligatorios; ahora 2.8 s (se puede saltar con clic o tecla)
    timer = setTimeout(finish, 2800);
    splash.addEventListener("click", finish);
    document.addEventListener("keydown", finish, true);
  }

  document.addEventListener("DOMContentLoaded", () => {
    initTheme();
    initSidebar();
    bindEvents();
    showSplash();
    bootstrapAuth().catch((err) => {
      showToast(friendlyError(err, "Error al iniciar la aplicación."), "error");
    });
  });
})();
