import type { AppLocale } from "../i18n.js";

export const ES_LOCALE: AppLocale = {
  langCode: "es",
  defaultThreadName: "Principal",
  threadPrefix: "Hilo",
  staticText: {
    "top-settings-btn": "Ajustes",
    "skip-link": "Saltar a la transcripción",
    "location-choose": "Elegir lectura",
    "auth-signin-btn": "Iniciar sesión",
    "auth-dismiss-btn": "Ocultar",
    "empty-title": "Bienvenido a LongMorse",
    "empty-subtitle":
      "Abre el menú (≡) para explorar Fuentes o importar un documento local.",
    "empty-open-sources-btn": "Fuentes",
    "unit-start-btn-text": "Inicio",
    "prev-sentence-btn-text": "Ant",
    "next-sentence-btn-text": "Sig",
    "settings-drawer-title": "Ajustes",
    "settings-reset-btn": "Restablecer valores",
    "threads-search-label": "Filtrar hilos",
    "location-modal-title": "Elegir obra y sección",
    "location-search-label": "Filtrar obras y secciones",
    "banner-retry-btn": "Reintentar",
    "banner-undo-btn": "Deshacer",
    "tab-cw-short": "CW",
    "tab-cw-long": "Audio CW",
    "tab-text-short": "Texto",
    "tab-text-long": "Texto y lectura",
    "tab-src-short": "Fuente",
    "tab-src-long": "Fuente",
    "tab-style-short": "Estilo",
    "tab-style-long": "Apariencia",
    "tab-sys-short": "Sist",
    "tab-sys-long": "Sistema",
    "scope-thread": "Este hilo",
    "scope-synced": "Sincronizado",
    "scope-device": "Este dispositivo",
    "cw-speed-label": "Velocidad",
    "cw-pitch-label": "Tono",
    "cw-tone-shape-label": "Forma de tono",
    "cw-tone-sine": "Seno puro",
    "cw-tone-warm": "Cálido",
    "cw-tone-rich": "Rico",
    "cw-tone-ramp-label": "Subida y bajada de tono",
    "cw-volume-label": "Volumen",
    "cw-training-space-label": "Añadir espacio de práctica",
    "cw-effective-wpm-label": "WPM efectivos",
    "cw-additional-word-space-label": "Espacio adicional entre palabras",
    "cw-audio-engine-label": "Motor de audio",
    "cw-audio-web": "Web Audio API (AudioContext)",
    "cw-audio-wav": "Audio en búfer (<audio> WAV)",
    "text-display-label": "Mostrar texto",
    "text-display-after": "Después de reproducir",
    "text-display-before": "Antes de reproducir",
    "text-display-never": "Nunca (ocultar texto)",
    "text-word-expose-delay-label": "Retraso al mostrar palabra",
    "text-show-word-first-label": "Mostrar palabra antes",
    "text-lead-label": "Adelanto",
    "text-edition-label": "Edición",
    "text-language-label": "Idioma",
    "text-auto-advance-label": "Avance automático",
    "text-auto-advance-max-label": "Máx.",
    "text-auto-advance-unit": "unid.",
    "text-auto-advance-hint":
      "0 = sin límite; unidades totales por reproducción.",
    "text-paragraph-sep-label": "Separador de párrafo",
    "text-paragraph-sep-apply": "Aplicar",
    "text-paragraph-sep-hint":
      "Usa ~ para pausas de 7 dits y <AA> para prosignos (combinable, ej. ~=~).",
    "text-poetry-sep-label": "Separador de verso",
    "text-poetry-sep-apply": "Aplicar",
    "text-cw-abbreviations-label": "Abreviaturas CW",
    "text-cw-abbreviations-show-label": "Mostrar texto abreviado",
    "text-cw-abbreviations-unsupported":
      "No hay abreviaturas CW integradas para este idioma.",
    "text-omit-punctuation-label": "Omitir parte de la puntuación",
    "omit-punct-modal-title": "Omitir puntuación",
    "omit-punct-modal-hint":
      'Los signos marcados no se transmiten. "Espacio" solo separa caracteres adyacentes; los signos aislados se reducen a un espacio. No se aplica a encabezados ni separadores.',
    "omit-punct-keep-endings-btn": "Conservar . , ? ! /",
    "omit-punct-omit-all-btn": "Omitir todo",
    "omit-punct-clear-btn": "Limpiar",
    "omit-punct-done-btn": "Listo",
    "src-empty-state": "Esta Fuente no tiene ajustes configurables.",
    "style-theme-label": "Tema",
    "style-theme-system": "Sistema",
    "style-theme-dark": "Oscuro",
    "style-theme-light": "Claro",
    "style-font-family-label": "Tipografía",
    "style-font-mono": "Monoespaciada",
    "style-font-sans": "Sans-serif",
    "style-font-serif": "Serif",
    "style-font-size-label": "Tamaño de letra",
    "sys-wake-lock-label": "Mantener pantalla activa al reproducir",
    "sys-reload-app-btn": "Recargar app",
    "sys-clear-remote-btn": "Borrar contenido remoto",
    "sys-clear-local-btn": "Borrar importaciones locales",
    "sys-reset-state-btn": "Restablecer todos los datos locales",
    "sys-export-diag-btn": "Exportar diagnóstico",
    "sys-status-heading": "Estado / Diagnóstico",
    "sys-audio-dt": "Audio",
    "sys-wake-lock-dt": "Bloqueo de pantalla",
    "sys-storage-dt": "Almacenamiento",
    "nav-drawer-title": "Menú",
    "nav-library": "Biblioteca",
    "nav-sources": "Fuentes",
    "nav-account": "Cuenta y sincronización",
    "nav-help": "Ayuda y acerca de",
    "nav-admin": "Administración",
    "threads-modal-title": "Hilos de escucha",
    "threads-new-btn": "+ Nuevo hilo",
    "threads-close-btn": "Cerrar",
    "abbrev-modal-title": "Abreviaturas CW",
    "abbrev-modal-hint":
      "Si hay varias opciones activas para la misma palabra, se elige una al azar por sesión.",
    "abbrev-select-all-btn": "Todas",
    "abbrev-select-none-btn": "Ninguna",
    "abbrev-done-btn": "Listo",
  },
  staticAriaLabels: {
    "nav-menu-btn": "Abrir menú de navegación",
    "prev-unit-btn": "Unidad anterior",
    "location-picker-btn": "Elegir obra o unidad",
    "top-outer-group-select-aria": "Elegir grupo superior",
    "top-group-select-aria": "Elegir grupo",
    "top-unit-select-aria": "Elegir sección",
    "next-unit-btn": "Unidad siguiente",
    "settings-btn": "Abrir ajustes",
    "transcript-viewport": "Transcripción Morse",
    "threads-btn": "Hilos de escucha",
    "unit-start-btn": "Ir al inicio de la unidad",
    "prev-sentence-btn": "Frase anterior",
    "next-sentence-btn": "Frase siguiente",
    "settings-drawer": "Ajustes",
    "settings-tablist": "Categorías de ajustes",
    "settings-close-btn": "Cerrar ajustes",
    "nav-close-btn": "Cerrar menú de navegación",
    "nav-tabs": "Secciones principales",
    "threads-close-aria": "Cerrar hilos",
    "location-close-btn": "Cerrar selector de ubicación",
    "auth-dismiss-aria": "Ocultar aviso",
    "wpm-value": "Velocidad en WPM",
    "pitch-value": "Tono en Hz",
    "tone-ramp-value": "Duración de subida y bajada en ms",
    "volume-value": "Porcentaje de volumen",
    "effective-wpm-value": "WPM efectivos",
    "additional-word-space-value": "Espacio adicional entre palabras en ms",
    "word-expose-delay-value": "Retraso al mostrar palabra en ms",
    "expose-lead-value": "Adelanto al mostrar palabra en ms",
    "auto-advance-max-input": "Máximo de unidades en avance automático",
    "font-size-value": "Tamaño de letra en px",
    "cw-abbreviations-lang-select": "Idioma de abreviaturas CW",
  },
  staticPlaceholders: {
    "poetry-sep-input": "Espacio entre palabras (vacío)",
    "threads-search-input": "Buscar hilos, obras o Fuentes",
    "location-search-input": "Filtrar por título",
  },
  player: {
    playAriaLabel: "Reproducir",
    pauseAriaLabel: "Pausar",
    playUnavailableAriaLabel: "Reproducir (inactivo — sin lectura cargada)",
    unitStartUnavailableNoDocAriaLabel:
      "Ir al inicio de la unidad (inactivo — sin lectura cargada)",
    unitStartUnavailableAtStartAriaLabel:
      "Ir al inicio de la unidad (inactivo — ya estás al inicio)",
    prevSentenceUnavailableNoDocAriaLabel:
      "Frase anterior (inactivo — sin lectura cargada)",
    prevSentenceUnavailableAtStartAriaLabel:
      "Frase anterior (inactivo — al inicio de la lectura)",
    nextSentenceUnavailableNoDocAriaLabel:
      "Frase siguiente (inactivo — sin lectura cargada)",
    nextSentenceUnavailableAtEndAriaLabel:
      "Frase siguiente (inactivo — al final de la lectura)",
    prevUnitUnavailableAriaLabel:
      "Unidad anterior (inactivo — no hay unidad anterior)",
    nextUnitUnavailableAriaLabel:
      "Unidad siguiente (inactivo — no hay unidad siguiente)",
    locationUnavailableAriaLabel:
      "Elegir obra o unidad (inactivo — sin obras en la biblioteca)",
    threadsUnavailableAriaLabel:
      "Hilos de escucha (inactivo — aún no hay hilos)",
    formatSentenceProgress: (current, total) => `Frase ${current} / ${total}`,
    mutedLabel: "Mudo",
    undoUnitStartDefault: "Inicio de la unidad.",
    wakeLockDeniedDefault: "La pantalla puede apagarse (Wake Lock denegado)",
    wakeLockDeniedWithDetail: (detail) =>
      `La pantalla puede apagarse: ${detail}`,
    wakeLockUnsupported: "Bloqueo de pantalla no compatible en este navegador",
    noActiveUnit: "Abre Fuentes o Biblioteca para elegir una obra.",
  },
  settings: {
    configureAbbrevLabel: (enabled, total) =>
      `Configurar (${enabled}/${total})`,
    configureAbbrevUnavailableAriaLabel:
      "Configurar abreviaturas CW (inactivo — idioma no compatible)",
    selectAllUnavailableAriaLabel:
      "Todas (inactivo — ya están todas seleccionadas)",
    selectNoneUnavailableAriaLabel:
      "Ninguna (inactivo — ninguna seleccionada)",
    abbrevLanguageName: (langCode) => {
      if (langCode === "en") return "Inglés";
      if (langCode === "es") return "Español";
      return langCode.toUpperCase();
    },
    abbrevModalTitle: (langName) => `Abreviaturas CW — ${langName}`,
    toneRampCap: (effectiveMs, wpm) =>
      `Limitado a ${effectiveMs} ms (${wpm} WPM)`,
    effectiveWpmCapped: (wpm) =>
      `Limitado a la velocidad de carácter (${wpm} WPM)`,
    effectiveWpmMatches: (wpm) =>
      `Igual a la velocidad de carácter (${wpm} WPM)`,
    paragraphSepName: "Separador de párrafo",
    poetrySepName: "Separador de verso",
    separatorEmpty: (fieldName) => `${fieldName} debe tener entre 1 y 8 elementos.`,
    separatorTooLong: (fieldName, allowEmpty) =>
      `${fieldName} debe tener entre ${allowEmpty ? "0" : "1"} y 8 elementos (máx. 32 caracteres).`,
    separatorContainsSpace: (fieldName) =>
      `${fieldName} no puede contener espacios.`,
    separatorUnsupportedChar: (fieldName, ch) =>
      `Carácter Morse no compatible '${ch}' en ${fieldName.toLowerCase()}.`,
    separatorUnclosedProsign: (fieldName) =>
      `Prosigno '<' sin cerrar en ${fieldName.toLowerCase()}.`,
    separatorUnexpectedCloseProsign: (fieldName) =>
      `'>' inesperado sin '<' en ${fieldName.toLowerCase()}.`,
    separatorProsignLength: (fieldName) =>
      `El prosigno en ${fieldName.toLowerCase()} debe tener entre 2 y 8 caracteres.`,
    separatorProsignInvalidChar: (fieldName, ch) =>
      `Carácter Morse no compatible '${ch}' dentro del prosigno en ${fieldName.toLowerCase()}.`,
    separatorInvalidFallback: (allowEmpty) =>
      allowEmpty
        ? "Separador de verso no válido."
        : "Separador de párrafo no válido.",
    confirmClearRemote:
      "¿Eliminar de este dispositivo todas las obras remotas descargadas? Los hilos sincronizados se conservan.",
    confirmClearLocal:
      "¿Eliminar de este dispositivo las importaciones locales y sus hilos locales?",
    confirmResetAll:
      "¿Restablecer todos los ajustes locales, obras en caché e hilos locales? Los datos del servidor se conservan.",
  },
  threads: {
    currentWorkHeading: (workTitle) => `Actual: ${workTitle}`,
    otherWorksHeading: "Otras obras",
    offlineConflictBanner: (count) =>
      `${count} conflicto${count === 1 ? "" : "s"} sin conexión en otras obras`,
    downloadWorkAction: (workTitle) => `Añadir ${workTitle}`,
    sourceUnavailable: "Fuente no disponible",
    localBadge: "Local",
    useThisPositionAction: "Usar esta posición (reemplazar sincronizado)",
    saveSeparateAction: "Guardar como hilo sincronizado independiente",
    renameButton: "Renombrar",
    deleteButton: "Eliminar",
    saveButton: "Guardar",
    cancelButton: "Cancelar",
    renameInputAriaLabel: (name) => `Renombrar ${name}`,
    confirmDelete: (name) => `¿Eliminar el hilo de escucha "${name}"?`,
    newThreadUnavailableAriaLabel: "Nuevo hilo (inactivo — sin lectura activa)",
    newThreadQuotaReachedAriaLabel: (max) =>
      `Nuevo hilo (deshabilitado — se alcanzó el límite del servidor de ${max} hilos; elimina un hilo para crear uno nuevo)`,
    notSyncedBadge: "No sincronizado",
    quotaExceededReason: "Límite de hilos alcanzado",
    quotaStatus: (count, max) => `${count} / ${max} hilos sincronizados`,
    quotaReachedStatus: (count, max) =>
      `${count} / ${max} hilos sincronizados — límite alcanzado; elimina un hilo para sincronizar o crear otro`,
  },
  errors: {
    schemaTooNew:
      "Este contenido usa un formato de documento más reciente. Recarga LongMorse para actualizar.",
    parseError: "No se pudo procesar el contenido de la Fuente.",
    unsupportedScript:
      "Esta unidad no tiene caracteres compatibles con la reproducción Morse.",
    authRequired:
      "La sesión expiró. Inicia sesión para sincronizar y usar Fuentes privadas.",
    rateLimited:
      "Límite de solicitudes alcanzado; espera un momento y reintenta.",
    upstreamWithStatus: (status) =>
      `La Fuente devolvió un error (HTTP ${status}).`,
    upstreamGeneric: "La Fuente devolvió un error.",
    networkError:
      "Error de red. La reproducción sin conexión sigue disponible.",
    aborted: "Solicitud cancelada.",
    unexpectedError: "Se produjo un error inesperado.",
    noFileImporter: "Ninguna Fuente activa admite archivos locales.",
    unsupportedFileExt: (ext) =>
      `Ninguna Fuente disponible admite archivos ${ext}.`,
  },
};
