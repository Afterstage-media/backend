# Gestor editorial y de redes de afterstage

Backend Node.js desacoplado para gestionar el ciclo completo de una pieza editorial: idea, nota, material visual, copys, aprobación, programación y publicación. La interfaz React/Vite vive en `../frontend` y consume esta API.

## Norte del producto

afterstage busca convertirse en un medio reconocido para acceder a pases de prensa en eventos y recitales. El gestor debe ayudar a demostrar trabajo periodístico real: archivo de coberturas, notas consistentes, fotos correctamente acreditadas, métricas y seguimiento de contactos. La automatización de redes es el último tramo de ese proceso, no un sustituto de la edición ni de la relación con productoras y salas.

El dominio de prensa ya incorpora:

- eventos y artistas vinculados a cada nota y cobertura;
- dossier de prensa público con audiencia, equipo, servicios y ejemplos;
- agenda de productoras, sellos, salas y contactos de prensa;
- solicitudes de acreditación con estados `borrador`, `enviada`, `aceptada`, `rechazada`, `cubierta` y `seguimiento`;
- historial de enlaces y métricas para adjuntar a cada nuevo pedido.

## Arquitectura

- **Frontend:** React 19 + Vite, servido como SPA por Nginx y conectado a esta API.
- **API:** Node.js 22, Express y TypeScript estricto.
- **Persistencia:** MongoDB obligatorio; los stores JSON sólo existen para tests unitarios aislados.
- **IA:** cliente Gemini reutilizable para novedades temáticas y copy social; proveedor OpenAI-compatible disponible para regeneración editorial existente.
- **Meta:** Instagram Content Publishing API y Facebook Pages API.
- **MCP:** servidor remoto Streamable HTTP con OAuth 2.1, PKCE, scopes y perfiles por cuenta; nunca guarda tokens de usuarios en variables de entorno.
- **Operación:** logs JSON, health/readiness, estado del scheduler, rate limit, auditoría `data/audit.jsonl` y script de backup.
- **Operación:** imagen Docker multi-stage, usuario sin privilegios y healthcheck.

La estructura de `src` sigue una arquitectura por capas:

```text
src/
├── domain/                    # tipos, schemas y reglas puras
│   ├── content/
│   └── press/
├── application/               # casos de uso y scheduler
├── infrastructure/
│   ├── persistence/            # JSON/MongoDB
│   └── integrations/           # Meta, IA, SMTP, RSS y medios
├── interfaces/
│   ├── http/                   # Express, seguridad y endpoints
│   └── mcp/                    # transporte MCP
└── bootstrap/                  # arranque del proceso
```

Las colecciones `contents`, `press_events`, `press_contacts`, `press_accreditations`, `press_coverages`, `press_settings`, `directory`, `users`, `mail_threads` y `mail_messages` se inicializan con índices para estados, fechas, agenda, directorio, búsquedas de contactos y conversaciones de correo. Sin `MONGODB_URI` el servicio no inicia.

No se automatiza Chrome. La API oficial de Meta evita selectores rotos, sesiones vencidas, captchas y almacenamiento de contraseñas. También ofrece IDs, estados y errores auditables. Si una función no está disponible para la cuenta, se puede añadir otro adaptador detrás de `MetaPublisher` sin cambiar el panel ni MCP.

## Inicio rápido

```bash
cp .env.example .env
# Generar un token seguro, por ejemplo: openssl rand -hex 32
docker compose up --build
```

La interfaz queda disponible en `http://localhost:8080` y la redacción en `http://localhost:8080/admin`. El backend directo queda en `http://localhost:8787`.

Para desarrollo sin Docker:

```bash
cd backend
npm install
npm run dev
```

## Variables

| Variable                                          | Uso                                                                                                                                                                                                                          |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MONGODB_URI`                                     | URI obligatoria de MongoDB Atlas.                                                                                                                                                                                            |
| `MONGODB_DB`                                      | Base de datos, por defecto `afterstage`.                                                                                                                                                                                     |
| `PUBLIC_BASE_URL`                                 | Origen HTTPS público desde el que Meta descargará imágenes y Mercado Pago volverá al checkout.                                                                                                                               |
| `MERCADOPAGO_ACCESS_TOKEN`                        | Token privado para crear preferencias y validar pagos desde el webhook.                                                                                                                                                      |
| `MONETIZATION_PRODUCTS_JSON`                      | Catálogo opcional configurable en JSON; si se omite se usa el catálogo inicial de monetización.                                                                                                                              |
| `MEDIA_ROOT`                                      | Raíz local autorizada para archivos que se sirven bajo `/media`.                                                                                                                                                             |
| `PUBLIC_MEDIA_BASE_URL`                           | Base pública alternativa para medios locales.                                                                                                                                                                                |
| `MEDIA_GATEWAY_URL`                               | URL del Worker `afterstage-storage-gateway`; habilita grants y mantenimiento R2.                                                                                                                                             |
| `MEDIA_GATEWAY_SERVICE_TOKEN`                     | Token servidor-a-servidor para el gateway; nunca se envía al navegador.                                                                                                                                                      |
| `MEDIA_PUBLIC_BASE_URL`                           | Base pública del gateway para servir fotos, por ejemplo `https://media.afterstage.ar`.                                                                                                                                       |
| `MEDIA_MAX_OBJECT_BYTES`                          | Máximo por foto; por defecto 5 MiB.                                                                                                                                                                                          |
| `MEDIA_MAX_TOTAL_BYTES`                           | Cuota total reservada en Mongo; por defecto 25 GiB.                                                                                                                                                                          |
| `MEDIA_MAX_MONTHLY_UPLOAD_BYTES`                  | Cuota mensual de nuevas fotos; por defecto 2 GiB.                                                                                                                                                                            |
| `MEDIA_RESERVATION_TTL_MS`                        | Vida operativa de una reserva pendiente; por defecto 24 horas.                                                                                                                                                               |
| `MEDIA_ORPHAN_GRACE_MS`                           | Período de gracia antes de borrar fotos no vinculadas; por defecto 48 horas.                                                                                                                                                 |
| `MEDIA_MAINTENANCE_INTERVAL_MS`                   | Frecuencia de limpieza y reconciliación R2 ↔ Mongo; por defecto diaria.                                                                                                                                                      |
| `VITE_R2_MEDIA_UPLOADS`                           | Variable del frontend; cuando vale `true`, el navegador sube fotos directamente al gateway R2.                                                                                                                               |
| `CLOUDFLARE_TUNNEL_URL`                           | URL HTTPS vigente del túnel Cloudflare que apunta al puerto del gestor.                                                                                                                                                      |
| `AI_API_KEY`                                      | Opcional para las herramientas internas de regeneración editorial (`/api/content/:id/generate`); no es necesaria para el MCP, porque el agente genera la nota. Nunca debe configurarse en el cliente, Git o la conexión MCP. |
| `GEMINI_API_KEY`                                  | Opcional para el módulo de novedades y generación estructurada de copy; se conserva solo en el backend.                                                                                                                      |
| `GEMINI_MODEL`                                    | Modelo Gemini habilitado para la cuenta; por defecto `gemini-3.8-flash`.                                                                                                                                                     |
| `AI_BASE_URL`                                     | Base OpenAI-compatible; por defecto `https://api.openai.com/v1`.                                                                                                                                                             |
| `AI_MODEL`                                        | Modelo de redacción.                                                                                                                                                                                                         |
| `OPENVERSE_CLIENT_ID` / `OPENVERSE_CLIENT_SECRET` | Opcionales, en pareja, para autenticar búsquedas de fotos en Openverse y acceder al límite estándar. La búsqueda anónima funciona sin credenciales; cada resultado requiere verificación independiente de derechos.          |
| `META_INSTAGRAM_APP_ID`                           | ID de la app Meta usada para OAuth de Instagram. Debe corresponder al secreto de la misma app.                                                                                                                               |
| `META_INSTAGRAM_APP_SECRET`                       | Secreto servidor de la app Meta, usado para canjear el código OAuth.                                                                                                                                                         |
| `META_INSTAGRAM_REDIRECT_URI`                     | Callback registrado en Meta; por defecto `/api/integrations/instagram/callback` en `PUBLIC_BASE_URL`.                                                                                                                        |
| `META_TOKEN_ENCRYPTION_KEY`                       | Clave base64url de 32 bytes que cifra tokens conectados en MongoDB.                                                                                                                                                          |
| `META_ACCESS_TOKEN`                               | Fallback heredado de Page token si no hay una cuenta conectada mediante Facebook Login.                                                                                                                                      |
| `META_INSTAGRAM_ACCOUNT_ID`                       | ID de la cuenta profesional vinculada; también permite elegirla si hay varias páginas.                                                                                                                                       |
| `META_PAGE_ID`                                    | ID de la página de Facebook.                                                                                                                                                                                                 |
| `META_API_VERSION`                                | Versión de Graph API, configurable para facilitar upgrades.                                                                                                                                                                  |
| `CORS_ORIGINS`                                    | Lista opcional de orígenes permitidos, separada por comas.                                                                                                                                                                   |
| `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`             | Habilitan el envío de solicitudes de acreditación, seguros, respuestas desde la bandeja y enlaces de recuperación de acceso.                                                                                                 |
| `SMTP_PORT`, `SMTP_SECURE`, `SMTP_FROM`           | Ajustes del transporte de correo.                                                                                                                                                                                            |
| `INSURANCE_FROM_EMAIL`                            | Identidad del circuito de seguros; por defecto `seguros@afterstage.ar`.                                                                                                                                                      |
| `INSURANCE_RECIPIENT_EMAIL`                       | Destinatario del productor/aseguradora para las solicitudes de seguros. Si falta, la solicitud se guarda y queda marcada como no configurada.                                                                                |
| `INBOUND_EMAIL_WEBHOOK_SECRET`                    | Secreto compartido con el Email Worker de Cloudflare para aceptar mensajes entrantes.                                                                                                                                        |
| `INBOUND_EMAIL_DOMAIN`                            | Dominio permitido para destinatarios entrantes; por defecto `afterstage.ar`.                                                                                                                                                 |
| `JWT_SECRET`                                      | Clave obligatoria para firmar y validar los JWT del login.                                                                                                                                                                   |
| `JWT_ISSUER`                                      | Emisor esperado y firmado en el JWT; por defecto `afterstage`.                                                                                                                                                               |
| `JWT_AUDIENCE`                                    | Audiencia esperada y firmada en el JWT; por defecto `afterstage-web`.                                                                                                                                                        |
| `JWT_ACCESS_TTL_SECONDS`                          | Duración de la sesión emitida por `/api/auth/login` (mínimo 5 minutos; por defecto 15).                                                                                                                                      |
| `MCP_PUBLIC_URL`                                  | URL pública HTTPS del recurso MCP y su Authorization Server; por defecto usa `PUBLIC_BASE_URL`.                                                                                                                              |
| `JSON_BODY_LIMIT`                                 | Límite del cuerpo JSON para notas con imágenes base64; por defecto `32mb`.                                                                                                                                                   |
| `RATE_LIMIT`                                      | Máximo de requests por IP y ventana de un minuto (default 120).                                                                                                                                                              |
| `EVENTS_RSS_URLS`                                 | URLs RSS/Atom públicas separadas por coma. Sus eventos se combinan con la agenda editorial, con caché de 5 minutos.                                                                                                          |

En `/admin/instagram`, conectá la cuenta con Facebook para colaboraciones para usar inbox, comentarios, métricas, publicación y aceptación automática de colaboraciones. La cuenta debe ser profesional y estar vinculada a una página de Facebook; si el usuario administra varias páginas, configurá `META_INSTAGRAM_ACCOUNT_ID` para elegir la de Afterstage. El OAuth solicita permisos de contenido, insights, mensajes y comentarios. Los tokens se cifran en MongoDB.

Para publicar imágenes locales, `PUBLIC_BASE_URL` debe resolver por HTTPS hacia este servicio o hacia un storage/CDN. `localhost` no es accesible para los servidores de Meta.

Para Atlas, agregá la IP del servidor en Network Access, creá un usuario de base de datos y copiá la URI SRV completa en `MONGODB_URI`. El driver mantiene un único pool por proceso con `maxPoolSize=20`, `maxIdleTimeMS=5 min`, `serverSelectionTimeoutMS=5 s` y `waitQueueTimeoutMS=5 s`, valores conservadores para un servidor editorial de baja concurrencia.

El login se administra en MongoDB. Para crear o rotar un usuario ejecutá `USER_PASSWORD='una-clave-de-12-o-más-caracteres' MONGODB_URI='...' npm run users:upsert -- redaccion editor redaccion@medio.example true`. El backend nunca guarda la contraseña en claro: usa hashes `scrypt`, emite JWT HS256 de corta duración y vuelve a consultar en Mongo el usuario activo y su rol en cada request.
El flujo de archivos locales y Cloudflare está detallado en [`documentacion/06-publicacion-local-cloudflare.md`](../documentacion/06-publicacion-local-cloudflare.md). La URL estable se configura con `CLOUDFLARE_TUNNEL_URL`; no se crea un container de Meta hasta que llega la fecha programada.

### Bandeja de correo

El Worker de Cloudflare Email Routing vive en `cloudflare/email-worker`. Procesa cualquier dirección de `afterstage.ar`, conserva el destinatario real del sobre (`deliveredTo`), firma el JSON y lo envía a `POST /api/inbound/email`. El backend deduplica por `Message-ID`, agrupa conversaciones por remitente, asunto y bandeja destinataria en MongoDB y expone la bandeja en `/admin/correo`. Las respuestas salen por SMTP usando esa bandeja como identidad remitente cuando está disponible y se guardan como mensajes salientes en la misma conversación. El Worker necesita el secreto `INBOUND_EMAIL_WEBHOOK_SECRET` cargado con `wrangler secret put` y el dominio debe tener una ruta de Email Routing hacia el Worker.

## Sitio público conectado

El `docker-compose.yml` incluye un proxy Nginx en el puerto `8080`. Sirve el sitio editorial estático y enruta `/api`, `/media`, `/notas/:slug`, `/press-kit`, `/rss.xml`, `/sitemap.xml` y `/robots.txt` al gestor. Así el feed público y las notas publicadas funcionan en el mismo dominio; directorio, comunidad y publicación exigen autenticación. El túnel Cloudflare debe apuntar al servicio web (`http://localhost:8080`) y `PUBLIC_BASE_URL` debe usar ese dominio HTTPS.

Las propuestas autenticadas de `/publicar` entran como contenidos `idea` y quedan pendientes de moderación. El equipo puede completar autor, fotógrafo, fuente, SEO, créditos y destacar una nota desde `/admin`.

Cada entrada del directorio nace como `unverified` con fiabilidad 0. Un usuario autorizado debe revisarla desde `/admin/directorio` y marcarla como `verified`, `stale` o `incorrect`, con una fiabilidad de 0 a 100, fecha de revisión, responsable y notas. La operación se realiza mediante `POST /api/directory/:id/verification` y queda auditada.

## Flujo editorial

```text
idea → borrador → revisión → aprobado → programado → publicando → publicado
                                      └────────────→ publicando → error
error → borrador | aprobado | publicando
```

Una generación de IA nunca aprueba ni publica. La publicación manual pide confirmación y el endpoint solo acepta contenido aprobado, programado o fallido. **Simular publicación** ejecuta el flujo y genera IDs ficticios sin llamar a Meta.

Las solicitudes de acreditación también tienen **Simular** y **Enviar**. El envío real solo se habilita cuando SMTP está configurado; el modo simulación siempre permite revisar destinatario y asunto sin salir del sistema.
Los correos se envían con el nombre configurado en el dossier (`mediaKit.name`), `reply-to` del medio y una plantilla HTML/texto. Así no salen como mensajes personales del operador.

### Habilitar el envío real

El envío saliente necesita una cuenta SMTP de un proveedor de correo. Cloudflare
Email Routing por sí solo no reemplaza SMTP: sirve para recibir y enrutar correo,
pero las respuestas y notificaciones salientes salen por el transporte SMTP
configurado en el backend.

En producción, cargar estos valores en el Secret `medio-under-secrets` sin
guardarlos en Git:

```text
SMTP_HOST=smtp.proveedor.example
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=cuenta-de-envio
SMTP_PASS=secreto-del-proveedor
SMTP_FROM=prensa@afterstage.ar
INSURANCE_FROM_EMAIL=seguros@afterstage.ar
INSURANCE_RECIPIENT_EMAIL=destinatario-del-productor@example.com
```

Después de actualizar el Secret, reiniciar el deployment del backend y verificar
`/ready`: el campo `smtp` debe pasar a `true`. El endpoint de acreditaciones y
las respuestas de `/admin/correo` siguen usando `dryRun: true` por defecto; el
envío real requiere una acción explícita con `dryRun: false`.

El proveedor debe autorizar `SMTP_FROM` (incluyendo sus registros SPF/DKIM o la
verificación equivalente). Configurar una dirección no verificada puede hacer
que el proveedor rechace el mensaje o lo marque como spam; el backend no debe
usar una cuenta personal como remitente de producción.

Para correo entrante, desplegar `cloudflare/email-worker`, cargar el mismo
`INBOUND_EMAIL_WEBHOOK_SECRET` que existe en el Secret del backend y configurar
Cloudflare Email Routing para enviar las direcciones de `afterstage.ar` al
Worker. El Worker consulta las rutas de distribución en el backend, firma el
payload y reenvía el mensaje a los destinos configurados.

```bash
cd cloudflare/email-worker
npm ci --ignore-scripts
npx wrangler secret put INBOUND_EMAIL_WEBHOOK_SECRET
npx wrangler deploy
```

Antes del despliegue real, la validación reproducible es:

```bash
npx wrangler deploy --dry-run --outdir=/tmp/afterstage-email-worker
npm audit --omit=dev --audit-level=moderate
```

## Seguridad y operación

Las rutas privadas aceptan `Authorization: Bearer <JWT>` para integraciones o la sesión de navegador `HttpOnly` emitida por el login. Los JWT firman y validan algoritmo, emisor, audiencia, expiración, `nbf` cuando está presente, `sub` y `jti`; MongoDB revalida el usuario y la revocación individual del `jti` en cada request. La aplicación web usa sólo la cookie y no persiste el JWT en `localStorage`. Cada usuario tiene un array obligatorio de roles y otro de permisos; no existe un rol singular. `admin` controla todo; `editor` gestiona contenido; `press` gestiona acreditaciones, eventos y dossier; `directory` gestiona el catálogo; `community` puede enviar propuestas autenticadas; `auditor` sólo puede consultar contenido, prensa, directorio y postulaciones; `social` habilita la operación de Instagram. Los permisos granulares son `instagram:read`, `instagram:metrics` e `instagram:publish`; las métricas y la publicación de Instagram no se habilitan para un editor común. Roles y permisos se resuelven contra MongoDB en cada request. El cambio de contraseña consume el token de recuperación y actualiza la clave en una operación atómica, e invalida las sesiones anteriores. Al inicio las propuestas de comunidad se aprueban automáticamente (`AUTO_APPROVE_COMMUNITY_SUBMISSIONS=true` implícito); para exigir revisión manual configurar esa variable en `false`. Cada request queda registrado en `DATA_DIR/audit.jsonl` con un `X-Correlation-ID` saneado o generado; no se guarda la IP del cliente.

Para un backup local/Docker: `DATA_DIR=./data UPLOAD_DIR=./uploads ./scripts/backup.sh`. En Atlas, complementar con `mongodump` programado y retención en almacenamiento externo.

## MCP

El MCP se publica como `https://afterstage.ar/mcp`. El cliente descubre los metadatos OAuth en:

- `/.well-known/oauth-protected-resource/mcp`
- `/.well-known/oauth-authorization-server`

La primera vez que una cuenta usa una herramienta, el cliente abre la pantalla de conexión de Afterstage. El usuario inicia sesión en Afterstage y autoriza scopes. El login deja una cookie `HttpOnly`, `Secure` y `SameSite=Lax`; la pantalla de consentimiento sólo envía el `request_id`, nunca usuario ni contraseña. El servidor emite un access token MCP de corta duración y un refresh token; ambos quedan asociados al usuario, cliente y recurso. No se copia ningún JWT de usuario a `.env`, Git ni configuración del agente.

Scopes disponibles:

- `notes:read`: perfil y lectura de notas.
- `notes:write`: creación de borradores con IA; requiere usuario `editor` o `admin`.

Configuración remota de ejemplo:

```json
{
  "mcpServers": {
    "afterstage": {
      "url": "https://afterstage.ar/mcp"
    }
  }
}
```

Herramientas remotas:

- `crear_nota` — recibe una nota ya redactada por el agente y la guarda como borrador. El MCP no llama a una IA, no publica, no programa ni envía comunicaciones. Acepta `idempotencyKey` para repetir una solicitud sin crear otro borrador.
- `agregar_imagenes_nota` — adjunta imágenes a una nota existente sin publicarla. Cada imagen se envía como `base64` o data URL y puede incluir `mimeType`, `filename`, `altText` y `credit`. Se aceptan hasta 10 imágenes por operación; cada archivo decodificado puede pesar hasta 20 MB. El binario se guarda en `MEDIA_ROOT` y MongoDB conserva únicamente sus metadatos y URL pública.
- `listar_notas` — busca notas del workspace conectado y devuelve `{ notes, total, limit }` para mantener un contrato MCP de objeto, incluso sin resultados.
- `listar_agenda` — consulta eventos, acreditaciones y coberturas con filtros de texto, estado y fecha.
- `buscar_directorio` — busca entradas del directorio; los emails, teléfonos y contactos sólo se incluyen cuando se solicita y el rol está autorizado.
- `listar_reemplazos` — consulta búsquedas y, opcionalmente, sus postulaciones.
- `get_profile` — devuelve la identidad estable, roles y permisos de la cuenta conectada.

La disponibilidad de la IA interna opcional se expone en `GET /ready` como `ai` y en `GET /api/ops/status` como `ai.configured`, sin devolver nunca la clave. Esa señal sólo corresponde a las herramientas internas de regeneración; el MCP puede guardar notas redactadas por el agente aunque sea `false`.

El backend necesita sus secretos de servidor (`MONGODB_URI`, `JWT_SECRET` y, sólo si se usa la regeneración interna, `AI_API_KEY`), pero ninguno representa a un usuario del MCP. La conexión de cada usuario se autoriza por OAuth y se vuelve a validar contra MongoDB en cada llamada.

Ejemplo de instrucción para un agente:

```text
Generá una nota con los datos verificables, marcá con [VERIFICAR] lo que falte y usá `crear_nota` para guardar el título, la bajada y el cuerpo como borrador. No la publiques ni la programes.
```

Para incluir una imagen en `crear_nota`, el agente puede enviar una entrada como `{ "base64": "data:image/jpeg;base64,...", "altText": "...", "credit": "..." }`. También puede usar base64 sin prefijo y declarar `mimeType`. El servidor valida el MIME contra la firma real del archivo antes de escribirlo.

## API principal

- `GET/POST /api/content`
- `GET/PATCH/DELETE /api/content/:id`
- `POST /api/content/duplicates` — analiza similitud de título, resumen, cuerpo, slug y fuente antes de guardar; devuelve coincidencias explicadas.
- `POST /api/content/:id/generate`
- `POST /api/content/:id/publish`
- `POST /api/content/:id/metrics/instagram` — consulta y persiste insights de la publicación de Instagram.
- `GET /api/metrics/instagram` — resumen agregado de alcance, impresiones, interacciones, likes, comentarios, guardados, compartidos y reproducciones.
- `POST /api/assets/grants` — crea reservas Mongo y grants temporales para subir fotos directamente a R2.
- `POST /api/assets/:id/complete` — verifica el objeto en R2 y lo registra como subido.
- `DELETE /api/assets/:id` — elimina una foto R2 autorizada y libera la reserva.
- `POST /api/assets/maintenance` — ejecuta manualmente limpieza y reconciliación (admin).
- `POST /api/assets` — flujo local legado, disponible mientras `VITE_R2_MEDIA_UPLOADS` siga desactivado.
- `GET /media/<archivo>` — sirve únicamente archivos dentro de `MEDIA_ROOT`
- `GET /api/public/content` y `/api/public/content/:slug`
- `GET /notas/:slug` — vista pública segura de cada nota publicada en el canal web
- `GET /press-kit` — dossier público compartible con productoras y salas
- `GET /api/public/press-kit` — versión JSON del dossier y archivo de coberturas
- `GET /api/press/snapshot`
- `POST /api/press/events`, `PATCH/DELETE /api/press/events/:id`
- `POST /api/press/contacts`, `PATCH/DELETE /api/press/contacts/:id`
- `POST /api/press/accreditations`, `PATCH/DELETE /api/press/accreditations/:id`
- `POST /api/press/coverages`, `PATCH/DELETE /api/press/coverages/:id`
- `GET/POST/PATCH/DELETE /api/press/replacements` — búsquedas de fotógrafo/a, notero/a, cronista o videógrafo/a, asociadas a eventos y ubicación.
- `GET /api/press/replacements/:id/applications` — postulaciones recibidas (admin/press).
- `POST /api/public/replacements/:id/applications` — postulación autenticada de comunidad.
- `POST /api/press/replacement-applications/:id/assign` — asigna un reemplazo, rechaza los demás y notifica por email con la identidad del medio.
- `GET/PATCH /api/press/media-kit`
- `POST /api/press/accreditations/:id/send` — SMTP; recibe `dryRun: true` por defecto
- `POST /api/inbound/email` — webhook firmado del Worker de Cloudflare; no requiere login de usuario.
- `GET /api/mail/threads` — bandeja autenticada para admin, editor, prensa y comunidad.
- `GET /api/mail/threads/:id` — conversación autenticada; la marca como leída.
- `POST /api/mail/threads/:id/reply` — envía y persiste una respuesta por SMTP.
- `GET/POST/PATCH/DELETE /api/mail/routes` — administra alias y rutas de correo; una ruta con `destinations: []` archiva en la bandeja sin reenviar.
- `GET /health`
- `POST /api/auth/login` — recibe `identifier` (usuario o email) y la contraseña cifrada con la clave pública vigente; establece una cookie de sesión `HttpOnly` y devuelve la identidad, nunca el JWT.
- `POST /api/auth/register` — registra colaboradores y establece la misma cookie de sesión segura.
- `GET /api/auth/session` — devuelve la identidad de la sesión actual o `user: null` si no hay sesión.
- `POST /api/auth/logout` — elimina la cookie de sesión del navegador.
- `POST /api/auth/recover` y `POST /api/auth/reset` — envían un enlace de un solo uso con vencimiento de una hora y cambian la contraseña; requieren `JWT_SECRET`, MongoDB, `PUBLIC_BASE_URL` HTTPS y SMTP configurado.
- `GET /api/auth/me` — devuelve la identidad, roles y permisos del JWT actual.

El detector de duplicados bloquea al guardar coincidencias fuertes (HTTP 409), pero permite consultar coincidencias preliminares con un umbral más amplio para que edición o IA decidan si continuar.

Los listados públicos de contenido, eventos, directorio y reemplazos aplican un límite seguro por request (default 50, máximo 100). El backend devuelve sólo ese máximo efectivo; la paginación/cursor queda como siguiente evolución si el volumen editorial lo requiere.

Las rutas `/api/*` requieren un JWT Bearer de integración o la cookie de sesión del navegador; los roles, permisos y versión de sesión se validan contra MongoDB en cada request.

Cuando el flujo R2 está habilitado, la colección `media_assets` conserva una fila por foto y `media_quota` conserva los contadores reservados. Una foto queda en estado `uploaded` hasta que el contenido la referencia; al quitarla de una nota pasa a `delete_pending` y se elimina después del período de gracia. La reconciliación semanal detecta objetos de R2 sin fila Mongo y filas Mongo cuyo objeto ya no existe.

## Verificación

```bash
cd backend
npm test
npm run build
```

Antes de una publicación real: probá **Simular publicación**, verificá que las imágenes sean públicas, usá una cuenta de prueba de Meta y confirmá el contenido en el panel de Meta Business.

### Imágenes de prensa en borradores del radar

El radar de feed detecta el enlace oficial de material de prensa en los comunicados de CZ y lo guarda en las notas internas del borrador. La detección funciona sin credenciales y no cambia aprobación, programación ni publicación.

Para resolver automáticamente un afiche o tapa desde una carpeta pública de prensa, configurar `EDITORIAL_PRESS_DRIVE_API_KEY` como secreto del backend: una clave separada habilitada **solo** para Google Drive API. No necesita acceso a un Drive personal. La búsqueda se restringe a imágenes dentro de la carpeta enlazada por el comunicado. Si hay varias coincidencias, faltan datos o la carpeta no se puede leer, se conserva el enlace al kit para revisión. Para descargar y componer una imagen, además debe constar un crédito en la descripción del archivo y una política `EDITORIAL_PRESS_IMAGE_POLICIES_JSON` que cubra el uso y adaptación (origen `czcomunicacion.com`, imágenes `drive.google.com`, usos `instagram` y `adaptation`, con evidencia real de autorización). No activar una política por el solo hecho de que la carpeta sea pública.

### Autorización de UI y MCP

Cada deployment atiende un workspace. `AFTERSTAGE_WORKSPACE_ID` vale `afterstage`
por defecto. Para otro workspace se requiere una base MongoDB independiente
llamada `afterstage_<workspace>`. Los identificadores admiten letras minúsculas,
números y guiones. La separación de bases mantiene aislados los datos.

Los usuarios existentes sin `workspaceAccess` pertenecen al workspace
`afterstage`. Para cuentas con acceso explícito, el documento de usuario puede
contener `workspaceAccess` con entradas por identificador y sus `roles`,
`permissions` y `active` opcional. La aplicación consulta esa pertenencia en cada
request. La gestión de usuarios modifica los permisos del workspace actual.

OAuth conserva los scopes consentidos y registra las herramientas disponibles
al aprobar. Cada llamada vuelve a comprobar la identidad vigente, el workspace,
la audiencia, los scopes y ese límite. Las herramientas nuevas requieren una
entrada explícita en `src/interfaces/mcp/policy.ts` y quedan disponibles para
nuevos consentimientos compatibles. Los grants anteriores al registro por
herramienta se limitan al catálogo histórico. Revocar una conexión sigue
invalidando sus tokens.

### Cargas multipart privadas y escaneo

Los archivos grandes (más de `MEDIA_MAX_OBJECT_BYTES` y hasta `MEDIA_MAX_MULTIPART_OBJECT_BYTES`, por defecto 200 MiB) reservan cuota en Mongo con una clave idempotente por usuario y contenido. El backend autoriza cada operación por propietario; el Worker mantiene el bucket privado, aplica grants de corta duración y recibe cada parte para imponer longitud y checksum antes de escribirla en R2. Al completar, el Worker valida firma real (JPEG/PNG/WebP/GIF/MP4/QuickTime/WebM) y conserva el objeto en cuarentena. No se publica hasta obtener un resultado limpio.

La promoción requiere `MEDIA_SCANNER_URL` y `MEDIA_SCANNER_TOKEN`. El backend envía el cuerpo de cuarentena en streaming con bearer de servicio, `Content-Length` y los IDs del asset/contenido. El scanner debe devolver HTTP 2xx y JSON `{ "result": "clean", "bytesScanned": <tamaño exacto>, "sha256": "<64 hex>" }`; para rechazo, `{ "result": "infected", "reason": "..." }`. Cualquier error, respuesta incompleta o resultado desconocido deja el objeto privado en cuarentena, sin URL pública. Mantener el endpoint y token en red/secretos de servidor; el scanner debe calcular SHA-256 sobre el stream completo. `MEDIA_SCANNER_TIMEOUT_MS` controla el timeout (default 10 minutos); `MEDIA_PRIVATE_PREFIX` configura el prefijo privado. `MEDIA_QUARANTINE_TTL_MS` controla la expiración de cuarentena (default 7 días), y `MEDIA_MAINTENANCE_INTERVAL_MS` ejecuta limpieza/reconciliación a diario por defecto.

R2 S3 API documenta multipart y `ContentLength` en `UploadPart`, pero la integración usa el binding R2 del Worker: la documentación indica que el binding no genera URLs prefirmadas. No se distribuyen credenciales S3 a usuarios o al navegador ni se mantiene una ruta pública paralela para cuarentena. Referencias: [URLs prefirmadas R2](https://developers.cloudflare.com/r2/api/s3/presigned-urls/), [subida de objetos](https://developers.cloudflare.com/r2/objects/upload-objects/) y [compatibilidad de API S3](https://developers.cloudflare.com/r2/api/s3/api/).

## Private S3-compatible media uploads

The S3/MinIO adapter is optional and stays disabled unless `MEDIA_STORAGE_PROVIDER=s3` and its private endpoint, presign endpoint, bucket, public media base URL, and credentials are configured. Keep the bucket private. `MEDIA_S3_ENDPOINT_URL` is the backend-only service address; `MEDIA_S3_PRESIGN_ENDPOINT_URL` is the HTTPS origin browsers can reach and must resolve to the same S3 service. `MEDIA_S3_FORCE_PATH_STYLE` defaults to `true` for MinIO.

Use `MEDIA_S3_MULTIPART_PART_BYTES` (5–64 MiB, default 8 MiB) and `MEDIA_S3_PRESIGN_TTL_SECONDS` (60–900 seconds, default 300) to tune uploads. `MEDIA_MAX_MULTIPART_OBJECT_BYTES` caps the reserved total size. Each part URL binds one server-owned key, part number, exact part length, and SHA-256; credentials remain server-side. The browser uploads up to four parts at once, can reconcile remote parts after resume, and sends only incomplete parts again. Configure bucket CORS for the exact frontend origin, `PUT`, the checksum header, and expose `ETag`.

Keep `MEDIA_SCANNER_URL`, `MEDIA_SCANNER_TOKEN`, `MEDIA_SCANNER_MAX_BYTES`, `MEDIA_SCANNER_TIMEOUT_MS`, and `MEDIA_SCANNER_MAX_SIGNATURE_AGE_SECONDS` aligned with the private ClamAV scanner. The scanner must report a full byte count and SHA-256 before an object can leave quarantine. Missing/stale signatures, timeout, incomplete scan, mismatched type, or any non-clean response leave media private. Use the multipart complete route; the legacy simple-complete route rejects S3 sessions.

Do not enable the UI build flag `VITE_MULTIPART_MEDIA_UPLOADS` until the dedicated private S3 service, scanner, HTTPS presign hostname, CORS, quota, backup/restore, and signature readiness have passed a synthetic acceptance run. The disabled MinIO overlay and its secret-key names are documented in the CI/CD repository; supply values only through its SOPS workflow.
