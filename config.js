/**
 * Citrojugo SC — Configuración centralizada del frontend
 * Empresa fija: CTJ (Citrojugo).
 * Almacenes: gestionados por Compras/puente (ocultos para el solicitante).
 *
 * Seguridad:
 * - Solo contiene la llave pública anon de Supabase (protegida por RLS estricto).
 * - NUNCA incluir service_role ni contraseñas aquí.
 */
window.CITROJUGO_SC_CONFIG = Object.freeze({
  APP_NAME: "Citrojugo SC",
  COMPANY: "CTJ",
  COMPANY_LABEL: "Citrojugo · Planta Tecomán (CTJ)",
  SUPABASE_URL: "https://svfpdejuhruojytqriji.supabase.co",
  SUPABASE_ANON_KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InN2ZnBkZWp1aHJ1b2p5dHFyaWppIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTI4ODg2NzcsImV4cCI6MjEwODQ2NDY3N30.vyBO6G4D00NGm5_3Lo4jSDcqDRrTumpmmFtSA_VMCmw",

  // Cambia a false cuando ya hayas ejecutado supabase/01_schema_citrojugo_sc.sql
  // y creado los usuarios (correo + contraseña) en Supabase Auth y en
  // sc_authorized_users. Mientras tanto, DEMO_PREVIEW_MODE permite abrir e
  // inspeccionar la interfaz de forma segura sin tocar datos reales.
  DEMO_PREVIEW_MODE: false,

  // Límites de estabilidad / anti-abuso en el cliente
  MAX_LINES_PER_REQUEST: 40,
  MAX_QUANTITY: 999999,
  SEARCH_DEBOUNCE_MS: 260,
  SEARCH_MIN_CHARS: 2,
  SEARCH_LIMIT: 25,
  BRIDGE_ONLINE_MAX_MINUTES: 12,
  DRAFT_STORAGE_KEY: "citrojugo_sc_draft_v1",

  // Almacenes / plantas destino autorizados (solo etiquetas amigables en frontend;
  // el mapeo a sitio/almacén AX real vive en Supabase sc_warehouses).
  WAREHOUSES: [
    { code: "planta_a_tecoman", label: "CJ Planta A Tecomán", is_default: true },
    { code: "apatzingan", label: "CJ Apatzingán", is_default: false },
    { code: "detecsa_tecoman", label: "DETECSA Tecomán", is_default: false }
  ],

  // Prioridades y justificaciones válidas en CTJ (respaldo si aún no se carga Supabase)
  PRIORITIES: [
    {
      code: "URGENTE-CJ",
      label: "Urgente (CTJ)",
      description: "Paro de línea, riesgo de inocuidad o falla crítica inmediata.",
      severity: "urgente"
    },
    {
      code: "MEDIA-CJT",
      label: "Media (CTJ)",
      description: "Necesidad operativa estándar para seguimiento regular.",
      severity: "media"
    },
    {
      code: "BAJA-CJT",
      label: "Baja (CTJ)",
      description: "Reposición o compra planeada sin urgencia.",
      severity: "baja"
    },
    {
      code: "MANTO. TEC",
      label: "Mantenimiento TEC",
      description: "Refacciones o servicios de mantenimiento planta Tecomán.",
      severity: "area"
    },
    {
      code: "MANTTO AUT",
      label: "Mtto. Automotriz",
      description: "Unidades, montacargas o flotilla.",
      severity: "area"
    },
    {
      code: "PROY.TECO",
      label: "Proyecto Tecomán",
      description: "Material o servicio para proyecto autorizado en planta.",
      severity: "area"
    },
    {
      code: "PRODUCCION",
      label: "Producción",
      description: "Insumos directos para operación de líneas productivas.",
      severity: "area"
    },
    {
      code: "VARIOS",
      label: "Usos varios",
      description: "Requisición general cuando no aplica otra categoría.",
      severity: "area"
    }
  ],

  // Cuentas contables para SERVICIOS (pendiente de mapeo oficial por Diego)
  // Se pueden cambiar aquí o directamente en la tabla sc_service_accounts.
  SERVICE_ACCOUNTS: [
    { code: "61102----", label: "Mantenimiento / Automotriz (por confirmar)", is_confirmed: false },
    { code: "63001----", label: "Laboratorio / Calibración (por confirmar)", is_confirmed: false },
    { code: "61101----", label: "Servicios generales 61101 (por confirmar)", is_confirmed: false },
    { code: "61103----", label: "Servicios 61103 (por confirmar)", is_confirmed: false },
    { code: "64112----", label: "Servicios 64112 (por confirmar)", is_confirmed: false }
  ],

  // Datos de muestra para inspección visual (SOLO cuando DEMO_PREVIEW_MODE = true)
  DEMO_CATALOG: [
    { item_number: "FER1354", description: "BOLSA ROLLO BAJA DENSIDAD 15X25", purchase_unit: "kg", product_group: "FER", category_name: "FERRETERIA" },
    { item_number: "COD0034", description: "CODO DE PVC HIDRAULICO 3 X 90° MOD. HID - 107", purchase_unit: "PZA", product_group: "COD", category_name: "CODOS" },
    { item_number: "CNX1475", description: "TEE PVC HID. 3\"", purchase_unit: "PZA", product_group: "CNX", category_name: "CONEXIONES" },
    { item_number: "VAL0170", description: "VALVULA ESFERA CEMENTABLE PVC HID. 3\"", purchase_unit: "PZA", product_group: "VAL", category_name: "VALVULAS" },
    { item_number: "TUB0631", description: "TUBO PVC HID DE 3\" C-40 CEMENTAR MARCA CRESCO", purchase_unit: "TRM", product_group: "TUB", category_name: "TUBERIAS" },
    { item_number: "CNX1572", description: "BRIDA P/STUB END 3\" INOX 304", purchase_unit: "PZA", product_group: "CNX", category_name: "CONEXIONES" },
    { item_number: "FER0238", description: "CEMENTO PARA PVC WELD-ON 717 DE 1/2 LT. GRIS", purchase_unit: "PZA", product_group: "FER", category_name: "FERRETERIA" },
    { item_number: "PYS0060", description: "TANGIT LIMPIADOR P/PVC 240GR HENKEL", purchase_unit: "PZA", product_group: "PYS", category_name: "FERRETERIA" }
  ],

  DEMO_REQUESTS: [
    {
      id: "demo-1",
      local_folio: 104,
      title: "Agustín Zepeda - Material PVC agua tratada PT2",
      priority_code: "MANTO. TEC",
      justification_details: "Reemplazo de línea para instalación de medidor de flujo en área de servicios.",
      requested_date: "2026-12-22",
      status: "en_oc",
      ax_req_number: "046294",
      ax_po_numbers: ["OCC-000118815"],
      created_at: "2026-12-18T15:12:00Z",
      lines_count: 9
    },
    {
      id: "demo-2",
      local_folio: 105,
      title: "Miguel Jiménez - Bolsa pequeña para materiales",
      priority_code: "VARIOS",
      justification_details: "Empaque y organización interna en almacén general.",
      requested_date: "2026-12-21",
      status: "aprobada",
      ax_req_number: "046287",
      ax_po_numbers: [],
      created_at: "2026-12-18T18:40:00Z",
      lines_count: 1
    },
    {
      id: "demo-3",
      local_folio: 106,
      title: "Dulce López - Calibración refractómetro Abbemat",
      priority_code: "MEDIA-CJT",
      justification_details: "Servicio anual de calibración y mantenimiento preventivo laboratorio fisicoquímico.",
      requested_date: "2026-12-29",
      status: "borrador_ax",
      ax_req_number: "046314",
      ax_po_numbers: [],
      created_at: "2026-12-19T16:10:00Z",
      lines_count: 2
    }
  ]
});
