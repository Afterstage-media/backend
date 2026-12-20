# Guía editorial para Novedades + IA

## Nota web

- Empezá por el hecho que cambia o importa; no por “X anunció” si el dato puede abrir la nota de forma más clara.
- Usá título específico y proporcional a la evidencia. El primer párrafo debe responder qué pasó y atribuirlo.
- Ordená después fecha, lugar, contexto y consecuencias confirmadas. Escribí párrafos cortos; no rellenes cuando el material es breve.
- Atribuí el comunicado o la declaración. Que una fuente no mencione algo no significa que no esté confirmado.
- Separá la noticia de datos calculados o inferidos. Para horarios locales, solo usar una conversión verificada para la fecha concreta.

## Instagram

- El primer renglón presenta la novedad concreta y ofrece una razón para seguir leyendo. Evitá arranques vacíos como “¡Atención!” y “se vienen”.
- Escribí como un medio de música que conoce a su audiencia: español rioplatense natural, directo y cálido. Usá “vos” cuando resulte natural; no fuerces lunfardo, emojis ni familiaridad.
- En dos o tres párrafos, añadí el dato que le sirve a la audiencia —por ejemplo, hora argentina, acceso o qué cambia— solo si está verificado. El caption complementa el arte.
- Favorecé información que alguien pueda guardar o enviar porque le resulta útil. No prometas alcance ni pidas likes, comentarios o compartidos por rutina. Una pregunta solo si abre una conversación real sobre la noticia.
- Usá entre tres y cinco hashtags específicos. No los uses para reemplazar contexto ni atribución.

## Validación editorial

La novedad debe ser correcta antes de ser atractiva: contrastá cada dato con la fuente, mostrá la atribución, distinguí hechos de conversiones editoriales y evitá afirmar disponibilidad regional cuando la fuente no la especifica. El tono cercano no autoriza a sumar opinión, urgencia, contexto inventado ni promesas.

Meta explica que compartir es una de varias señales que sus sistemas consideran y que no hay una sola predicción que determine el valor de una publicación. También dice que el contenido original puede entrar en recomendaciones y que el clickbait o el engagement bait pueden quedar fuera. Por eso esta guía busca utilidad y enfoque propio, sin garantizar viralidad.

## Imagen de prensa para borradores de Instagram

Los borradores automáticos solo pueden adjuntar una imagen cuando existe una política explícita de AfterStage en `EDITORIAL_PRESS_IMAGE_POLICIES_JSON`. La política enumera hosts exactos de las páginas y medios que el equipo ya autorizó, licencia/versión, URL de términos o permiso y usos permitidos. No se interpreta el nombre del medio ni un dominio como autorización por sí solos. La página fuente debe exponer `og:image` y un `og:image:credit`; tanto su host como el host de la imagen deben estar incluidos. Se limita la descarga a HTTPS público, sin redirecciones, con tamaños y formatos acotados.

La política debe ser configurada por el equipo solo después de verificar la licencia o permiso real. Ejemplo de forma (usar únicamente datos reales; este dominio es ficticio):

```json
[
  {
    "sourceHosts": ["press.example"],
    "imageHosts": ["press.example", "images.press.example"],
    "license": "Permiso escrito para uso de prensa",
    "licenseVersion": "2026-01",
    "licenseUrl": "https://press.example/press-terms",
    "permissionType": "written_permission",
    "termsUrl": "https://press.example/press-terms",
    "allowedUses": ["instagram"]
  }
]
```

La imagen original se conserva completa dentro de una placa 4:5: cabecera marfil con AFTER / STAGE. violeta, «AGENDA MUSICAL», contexto breve y un acento violeta fino. No se recorta ni se pinta sobre la imagen. El crédito y las URLs de origen/licencia quedan en el registro y en los metadatos del recurso, nunca como línea sobre la imagen. La revisión de derechos/autenticidad del recurso permanece pendiente y sigue siendo obligatoria antes de publicar. Si no hay una fuente configurada con crédito, el sistema guarda el texto como borrador con visual pendiente y no genera una placa genérica.

## Fuentes de novedades

Para el radar general, los feeds RSS/Atom y listados HTTPS registrados en AfterStage complementan a Google News. Solo entra al radar material dentro de la ventana pedida cuya fecha de publicación se pueda leer; la descarga no se usa como fecha editorial. Para listados HTML se lee `<time datetime="…">` o, si el formato del sitio lo requiere, el campo `datePattern`. Una fuente caída no invalida las demás.

Las variantes del mismo tema se agrupan y Gemini puede unir coberturas de un mismo anuncio. Se prefieren los enlaces directos y los extractos con contexto. Si un resultado solo repite el titular, sirve para investigar pero no para generar por sí solo un borrador automático. Las publicaciones siguen pasando por revisión editorial.

### Criterio del radar argentino

Buscamos novedades de festivales masivos, regionales e independientes; lanzamientos, presentaciones de discos, giras y anuncios de fechas de artistas de distintos géneros; bandas emergentes y circuitos under; y propuestas de radio o streaming cuando hay música en vivo. No hay una lista fija de artistas ni de festivales. La pauta rota enfoques cuando hay noticias de calidad similar, sin rellenar cupos ni privilegiar la fama por sí misma.

### Flujo desde MCP

1. Llamá a `buscar_novedades_semana` para refrescar fuentes, agrupar por hecho y ver la prioridad y los IDs de cada resultado.
2. Pasá los `itemIds` de **una** historia a `generar_borrador_novedad`. Gemini redacta con las fuentes de esa selección y devuelve el ID del post borrador, el copy y el estado del visual. La misma selección no crea otro borrador al repetir la llamada.
3. Revisá los datos, el tono y los derechos de imagen en AfterStage. La herramienta no programa ni publica. Si solo hay titulares, devolvé el tema a investigación; si falta una imagen de prensa compatible, el texto queda como borrador con visual pendiente.

## Entrega diaria al feed

El planificador existente reserva un cupo por fecha de Buenos Aires mediante
`weekly-news:YYYY-MM-DD`. Prioriza originales de prensa con permisos y crédito
documentados. Si la fuente oficial ofrece una grilla identificada y acreditada,
la coloca después de la portada. Si no hay material autorizado, usa una gráfica
editorial original con datos de fuentes directas. Como reserva final usa guías
originales de Afterstage dentro de su vigencia, sin repetir guías utilizadas en los últimos 30 días.
La reserva se mantiene en `src/application/editorial-reserve.ts` y debe renovarse
cuando se agote o venza.

La mesa puede usar `generar_borrador_novedad` con `dailyDelivery: true` para
reservar el mismo cupo. El planificador publica la pieza de esa cola y conserva
el ID remoto. La herramienta sin esa opción sigue creando borradores para revisión.
La noticia de BOM indicada para preparación queda excluida de la cola automática.

El 20 de diciembre de 2026 se habilita un ciclo de entrega al desplegar. Los días
siguientes conserva el horario de 09:00 y los reintentos de 09:15 y 14:15.
Un resultado remoto incierto requiere comprobar el estado antes de reintentar.
