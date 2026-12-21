---
name: html-semantico
description: Buenas prácticas de HTML5 - estructura semántica, accesibilidad (WCAG 2.2), SEO, formularios, imágenes y rendimiento. Úsala al escribir o revisar cualquier HTML, plantilla o JSX.
---

# HTML semántico, accesible y rápido

## 1. Esqueleto base

```html
<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Página concreta · Marca</title>
  <meta name="description" content="Resumen de 140 a 160 caracteres con lo que ofrece esta página.">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/css/estilos.css">
</head>
<body>
  <a class="saltar" href="#contenido">Saltar al contenido</a>
  <header>…<nav aria-label="Principal">…</nav></header>
  <main id="contenido">…</main>
  <footer>…</footer>
  <script src="/js/app.js" type="module"></script>
</body>
</html>
```

- Nunca uses `maximum-scale=1` ni `user-scalable=no`: impiden hacer zoom.
- Pon los scripts al final o usa `type="module"` o `defer`. No los cargues de forma bloqueante en `<head>`.

## 2. Etiquetas correctas (no todo es `div`)

| Necesitas | Usa |
| --- | --- |
| Cabecera y pie de página o de sección | `header`, `footer` |
| Menú de navegación | `nav` con `aria-label` si hay más de uno |
| Contenido principal (uno por página) | `main` |
| Bloque temático con título | `section` (con un `h2` o `h3`) |
| Contenido independiente (post, tarjeta de producto) | `article` |
| Contenido relacionado secundario | `aside` |
| Acción en la página (abrir, enviar, alternar) | `button type="button"` |
| Ir a otra URL o a un `#id` | `a href` |
| Listas de elementos (menús, tarjetas, pasos) | `ul`/`ol` + `li` |
| Datos tabulares | `table` con `caption`, `thead` y `th scope` |
| Imagen con pie | `figure` + `figcaption` |
| Fechas | `time datetime="2026-12-20"` |
| Desplegable sin JS | `details` + `summary` |

- Un solo `h1` por página. Los títulos bajan de nivel en orden (`h2` → `h3`); no elijas el nivel por su tamaño, el tamaño se cambia con CSS.
- Nunca uses `div onclick` como botón ni `a` sin `href` como botón.

## 3. Accesibilidad (WCAG 2.2 AA)

1. **Texto alternativo**: `alt` describe la función o el contenido ("Sofá de tres plazas en roble"); las imágenes decorativas llevan `alt=""`. Nunca escribas "imagen de…".
2. **Botones con ícono** sin texto visible: `<button aria-label="Cerrar menú"><svg aria-hidden="true" focusable="false">…</svg></button>`.
3. **ARIA solo si el HTML no alcanza**. La primera regla de ARIA es no usar ARIA si hay una etiqueta nativa. Estados útiles: `aria-expanded`, `aria-controls`, `aria-current="page"` y `aria-live="polite"` para mensajes dinámicos.
4. **Teclado**: todo lo interactivo se alcanza con Tab en un orden lógico. No uses `tabindex` positivo. Los modales atrapan el foco y se cierran con Esc (mejor el `<dialog>` nativo con `showModal()`).
5. **Enlaces con sentido**: "Ver precios de muebles", no "clic aquí". Si se abre otra pestaña, avísalo y añade `rel="noopener"`.
6. Idioma correcto en `lang` y `lang="en"` en los fragmentos en otro idioma.

## 4. Formularios

```html
<form action="/contacto" method="post" novalidate>
  <div class="campo">
    <label for="email">Correo electrónico</label>
    <input id="email" name="email" type="email" autocomplete="email" required
           aria-describedby="email-ayuda email-error">
    <p id="email-ayuda" class="ayuda">Te responderemos en 24 h.</p>
    <p id="email-error" class="error" hidden>Escribe un correo válido.</p>
  </div>
  <fieldset>
    <legend>Forma de contacto</legend>
    <label><input type="radio" name="via" value="tel"> Teléfono</label>
    <label><input type="radio" name="via" value="mail" checked> Correo</label>
  </fieldset>
  <button type="submit">Enviar mensaje</button>
</form>
```

- Cada campo lleva un `label` visible; el placeholder no sustituye al label.
- Usa el `type` correcto (`email`, `tel`, `url`, `number`, `date`) y `autocomplete` para que el móvil muestre el teclado adecuado y autocomplete.
- Al fallar la validación, marca el campo con `aria-invalid="true"`, muestra el error junto al campo y pon el foco en el primer error.
- Nunca pongas claves, tokens ni credenciales en el HTML o el JS del cliente.

## 5. Imágenes y medios

```html
<img src="sala-800.webp"
     srcset="sala-400.webp 400w, sala-800.webp 800w, sala-1600.webp 1600w"
     sizes="(min-width: 1024px) 50vw, 100vw"
     width="800" height="600" alt="Sala con sofá de roble y lámpara de pie"
     loading="lazy" decoding="async">
```

- Siempre `width` y `height` (evitan saltos de diseño, CLS).
- La imagen principal del hero NO lleva `loading="lazy"`; ponle `fetchpriority="high"`.
- Formatos: AVIF o WebP para fotos, SVG para logos e íconos. Usa `<picture>` para el arte dirigido.
- Video: `<video controls preload="metadata" poster="…">` con subtítulos (`<track kind="captions">`).

## 6. SEO y metadatos

- `title` único por página (50 a 60 caracteres) y `meta description`.
- Open Graph para compartir: `og:title`, `og:description`, `og:image` (1200×630) y `og:url`.
- `<link rel="canonical">` en las páginas con parámetros. URLs legibles (`/muebles/sofas`).
- Datos estructurados JSON-LD (`Organization`, `Product`, `LocalBusiness`, `BreadcrumbList`) solo con datos reales.
- El contenido importante va en HTML, no solo en imágenes ni generado por JS.

## 7. Rendimiento

- Una hoja CSS principal; nada de CSS en línea repetido.
- Fuentes web: como máximo 2 archivos `woff2`, con `font-display: swap` y `preload` solo para la fuente principal.
- `preconnect` solo a los orígenes que de verdad se usan al cargar.
- Objetivo de Core Web Vitals: LCP < 2.5 s, CLS < 0.1, INP < 200 ms.

## 8. Validar

Antes de entregar: HTML sin errores (anidamiento correcto, ids únicos, sin etiquetas sin cerrar), Tab recorre la página en orden, el zoom al 200 % no rompe nada y cada imagen tiene `alt`.
