# Contrato de selección semanal de agenda musical

La selección reutiliza los registros actuales de `PressDatabase.events` y los feeds RSS/Atom configurados. No crea eventos nuevos ni escribe sobre los existentes.

## Consumo

- HTTP: `GET /api/public/agenda/weekly?days=7&zone=<zona>`
- MCP: `seleccion_semanal_agenda`, con `agenda:read`
- Respuesta versionada: `afterstage.weekly-music-agenda.v1`

El consumo primario de `selection[]` es el borrador editorial para Instagram y su supervisor autónomo; la próxima sesión de agenda web indexable puede reutilizar este contrato después, manteniendo enlaces a `event.url`, `verification.sourceUrl` y `trace.eventId`. El API público de agenda existente sigue siendo el catálogo; esta selección no crea rutas web ni publicaciones.

## Configuración

`AGENDA_VERIFIED_SOURCE_DOMAINS` acepta una lista de dominios separados por coma, con tipo explícito: `organizador.example=organizer,sala.example=venue,tickets.example=ticketing`. No se confía en el texto de descripción de un evento para identificar su fuente.

`AGENDA_ZONES_JSON` acepta un objeto de zonas: `{"Zona Norte":{"cities":["San Martín","Vicente López"],"latitude":-34.5,"longitude":-58.5,"radiusKm":40}}`. La ciudad agrupa aunque falten coordenadas. Si hay centro y coordenadas para el evento, se calcula distancia y se aplica el radio. Sin zona solicitada, el resultado agrupa por ciudad.

`AGENDA_RANKING_WEIGHTS_JSON` permite ajustar puntajes sin cambiar código. Acepta `base`, `genres`, `address`, `confirmedPrice`, `image`, `distance`, `distanceKmDivisor`, `organizer`, `venueSource` y `ticketing`; por ejemplo `{"base":35,"genres":12,"organizer":12,"venueSource":10,"ticketing":8}`. Pesos ausentes o inválidos conservan los valores por defecto; el divisor de distancia debe ser mayor que cero.

## Reglas y campos

- Ventana próxima por defecto: siete días. `days` permite de 1 a 14.
- Requiere fecha próxima, estado planificado, artista, recinto, ciudad, URL HTTPS de evento en un dominio confiable y timestamp de verificación de los últimos siete días.
- Registros editoriales usan `updatedAt` como evidencia disponible; RSS/Atom usan `updated`/`pubDate`/`published`. La salida declara el tipo y el instante comprobado. Revalidar el origen al refrescar el feed y registrar sus cambios en esos campos.
- Cancelados, vencidos, sin fecha, incompletos, sin fuente confiable o evidencia vencida quedan fuera. Duplicados se comparan por artista/fecha/recinto/ciudad. El precio queda vacío si el origen no lo publica.
- `utilityScore`, `whyUseful`, `genres`, `zone`, `distanceKm`, `verification`, `visual` y `trace` están diseñados para reuso por web y MCP.
- `schedule` separa `date` y `time`, declara la zona horaria y marca `dateConfirmed`/`timeConfirmed`. Las fechas civiles y los registros legacy sin precisión que usan medianoche UTC se muestran como día sin hora; un horario `00:00Z` sólo se conserva si `datePrecision=instant` lo confirma.
- `visual.status=candidate` significa que un feed ofreció una URL de imagen; no implica origen oficial ni licencia acreditada. El supervisor autónomo comprueba pertinencia visual, contexto del evento y uso legítimo. Sin imagen en el feed se devuelve `visual.status=needs-selection` con derivación al flujo existente de búsqueda/rights de Instagram, sin descartar el candidato musical ni fabricar arte. No se exige aprobación humana como bloqueo.
- `destination.primary=instagram` y `destination.secondary=web` documentan el orden de uso; `publishingTriggered=false` confirma que generar la selección no publica.
- Si no hay suficientes eventos con evidencia completa, devuelve una selección vacía con `generation.reason=insufficient-verified-data`; no rellena con contenido genérico.

## Piloto

Elegir como primera zona la zona configurable que tenga más eventos verificados y vigentes en los siguientes siete días. No está fijada CABA ni otra ciudad. La API no publica automáticamente ni activa cambios de scheduler.
