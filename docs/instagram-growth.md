# Crecimiento de Instagram

AfterStage guarda lecturas de Meta junto a cada publicación. El mismo ciclo editorial
que ya actualizaba métricas intenta obtener lecturas a las 2 h, 24 h y 7 días.
El ciclo se ejecuta una vez por hora. Las historias tienen ventanas de 2 h y
20–24 h por su vencimiento. Las ventanas de publicaciones admiten 1–3 h,
20–28 h y 6–8 días. La edad y la fecha exactas de cada lectura se devuelven
para evaluar su comparabilidad. Una ventana perdida queda vacía. Las lecturas
posteriores de recuperación no reconstruyen el pasado.

Se conservan hasta 48 lecturas por nota, identificadas por el ID remoto. Al
recompartir se inicia la edad del nuevo medio y se excluyen las lecturas del
anterior. Una lectura anterior con `observed` puede aprovecharse si tiene fecha
válida. Los campos sin observación se representan como null en el análisis,
aunque el formato anterior de estadísticas use ceros. El alcance sumado es la
suma por publicación y puede incluir personas repetidas.

La cuenta se consulta con la conexión Meta existente. Se guarda como máximo un
conteo de seguidores por hora durante 35 días, sólo si Meta devuelve
`followers_count`. El cambio neto usa dos conteos de la misma cuenta, con una
lectura actual de hasta 2 h y una base a 24 h ± 2 h o 7 días ± 6 h. Se incluyen
ambas fechas. Si falta una lectura, el cambio es null. No representa altas y
bajas individuales ni atribuye seguidores a una publicación.

## Consultas

- MCP `analizar_crecimiento_instagram` acepta `days` (1–35, por defecto 30) y
  `limit` (1–100, por defecto 50). Devuelve publicaciones, ventanas, agregados
  por formato y ventana con cantidad de muestras, suma y media por métrica,
  y cambios de seguidores. El límite sólo afecta la lista de publicaciones.
- HTTP `GET /api/metrics/instagram/growth?days=30&limit=50` devuelve el mismo
  análisis y exige `instagram:metrics`.
- `obtener_estadisticas` incluye el análisis predeterminado cuando el usuario
  tiene permiso de métricas. Sus permisos editoriales existentes siguen vigentes.

El MCP requiere el scope `instagram:metrics`, la herramienta autorizada y
rol admin/social o el permiso de usuario `instagram:metrics`. La identidad,
workspace, actividad y permisos se resuelven mediante el proveedor OAuth
existente. `obtener_estadisticas` conserva su autorización editorial y sólo
incluye el análisis para usuarios con permiso de métricas. La instalación usa
la base configurada del workspace y no acepta un workspace arbitrario.

## Elección de proveedor

Consulta de documentación oficial del 20 de diciembre de 2026.

- [Metricool](https://metricool.com/pricing/) ofrece Free para una marca,
  20 publicaciones mensuales y 30 días de analítica. Su MCP está incluido
  también en Free. La API directa requiere Advanced o Custom. Los precios
  publicados en euros parten de 16 €/mes para Starter y 43 €/mes para Advanced,
  sujetos a modalidad y facturación. [Límites del MCP](https://help.metricool.com/mcp-limits-and-plan-requirements-h72jg)
  y [acceso API](https://help.metricool.com/integrations-via-the-metricool-api-an8ch).
- [Grafana OSS](https://grafana.com/docs/learning-hub/which-grafana/02-understand-your-options/03-grafana-oss/)
  es gratuito y requiere operar la infraestructura y la fuente de datos.
  El conector MongoDB oficial figura entre las fuentes de
  [Grafana Enterprise](https://grafana.com/docs/grafana/latest/introduction/grafana-enterprise/).
  [Grafana Cloud](https://grafana.com/pricing/) ofrece un nivel gratuito con
  límites y servicios pagos. Un tablero por sí solo no captura métricas de Meta.
- Se eligió ampliar AfterStage para reutilizar la conexión, almacenamiento y
  controles existentes. Evita una nueva suscripción y una integración externa,
  aunque consume almacenamiento, llamadas a Meta y mantenimiento del servicio.
  No se crearon cuentas ni se contrataron planes.

Referencias de Meta
[Insights](https://developers.facebook.com/docs/insights/overview) y
[campos de IGUser](https://developers.facebook.com/docs/graph-api/reference/shadow-ig-user/).
La disponibilidad de métricas depende del formato, la versión y los permisos
de Meta. Una respuesta ausente no se considera cero.
