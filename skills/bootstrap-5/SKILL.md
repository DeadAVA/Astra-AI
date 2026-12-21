---
name: bootstrap-5
description: Diseñar con Bootstrap 5.3 sin que parezca una plantilla de Bootstrap - instalación, retícula, utilidades, componentes accesibles, tema propio con variables CSS o Sass y modo oscuro. Úsala cuando el proyecto use Bootstrap o lo pidan.
---

# Bootstrap 5.3 bien usado

## 1. Antes de empezar

1. Mira qué versión usa el proyecto (`package.json`, la etiqueta `<link>` o `node_modules/bootstrap/package.json`) y no la cambies sin que lo pidan. Estas reglas son para la 5.3; Bootstrap 5 no necesita jQuery.
2. Instalación recomendada con npm: `npm i bootstrap @popperjs/core`, y en JS `import 'bootstrap/dist/js/bootstrap.bundle.min.js'` o solo los plugins usados (`import Modal from 'bootstrap/js/dist/modal'`).
3. Si usas CDN, copia las etiquetas `<link>` y `<script>` exactamente de getbootstrap.com (Inicio rápido), con sus atributos `integrity` y `crossorigin`. **Nunca inventes un hash `integrity`**: si no lo tienes, dilo y deja el enlace sin él para que el usuario lo copie.
4. Usa `bootstrap.bundle.min.js` (incluye Popper) al final del `body`.

## 2. Tema propio (lo que lo hace no parecer Bootstrap)

Personaliza siempre la marca. Con CSS (sin compilar), después del CSS de Bootstrap:

```css
:root, [data-bs-theme="light"] {
  --bs-primary: #1f6f4a;  --bs-primary-rgb: 31, 111, 74;
  --bs-body-font-family: "Inter", system-ui, sans-serif;
  --bs-body-color: #1d1f1e;  --bs-body-bg: #fbfaf7;
  --bs-border-radius: .625rem;  --bs-border-radius-lg: 1rem;
  --bs-link-color-rgb: 31, 111, 74;
}
.btn-primary {
  --bs-btn-bg: var(--bs-primary); --bs-btn-border-color: var(--bs-primary);
  --bs-btn-hover-bg: #185a3c;    --bs-btn-hover-border-color: #185a3c;
  --bs-btn-focus-shadow-rgb: 31, 111, 74;
}
```

Con Sass (mejor si hay build), en `scss/main.scss`:

```scss
$primary: #1f6f4a;
$font-family-sans-serif: "Inter", system-ui, sans-serif;
$border-radius: .625rem;
$enable-shadows: false;
$enable-negative-margins: true;
@import "bootstrap/scss/bootstrap";   // o importa solo los módulos que uses
```

- Cambia los botones con sus variables `--bs-btn-*`, no con `!important`.
- Modo oscuro: `<html data-bs-theme="dark">` o por sección; ajusta tus colores en `[data-bs-theme="dark"]`.

## 3. Retícula y layout

```html
<section class="seccion py-5">  <!-- .seccion añade más espacio en lg con tu CSS -->
  <div class="container">
    <div class="row g-4 align-items-center">
      <div class="col-12 col-lg-6">…</div>
      <div class="col-12 col-lg-6">…</div>
    </div>
    <div class="row row-cols-1 row-cols-sm-2 row-cols-lg-3 g-4 mt-2">
      <div class="col"><article class="card h-100">…</article></div>
    </div>
  </div>
</section>
```

- Todo `row` va dentro de un `container` y sus hijos directos son `col-*`. No anides `row` sin `col`.
- Móvil primero: `col-12 col-md-6 col-xl-4`. Para el espaciado entre columnas usa `g-*` (gutters), no márgenes en las tarjetas.
- Para tarjetas de igual altura: `h-100` en `.card` y el botón con `mt-auto` dentro de `.card-body.d-flex.flex-column`.
- Puntos de corte: sm 576, md 768, lg 992, xl 1200 y xxl 1400.

## 4. Utilidades con criterio

- Espaciado: `m*/p*-{0..5}`, `gap-*`; texto: `fs-*`, `fw-semibold`, `text-body-secondary`, `lh-lg`; display: `d-flex`, `d-none d-md-block`; `ratio ratio-16x9`, `object-fit-cover`, `rounded-3`, `shadow-sm`.
- Si un elemento acumula más de 8 a 10 utilidades o se repite el mismo grupo, crea una clase de componente en tu CSS.
- No combines utilidades contradictorias (`mt-3 mt-0`) ni uses estilos en línea.

## 5. Componentes accesibles (copia la estructura de la documentación)

**Navbar**
```html
<nav class="navbar navbar-expand-lg bg-body-tertiary" aria-label="Principal">
  <div class="container">
    <a class="navbar-brand fw-bold" href="/">Marca</a>
    <button class="navbar-toggler" type="button" data-bs-toggle="collapse" data-bs-target="#menu"
            aria-controls="menu" aria-expanded="false" aria-label="Abrir menú">
      <span class="navbar-toggler-icon"></span>
    </button>
    <div class="collapse navbar-collapse" id="menu">
      <ul class="navbar-nav ms-auto gap-lg-2">
        <li class="nav-item"><a class="nav-link active" aria-current="page" href="/">Inicio</a></li>
        <li class="nav-item"><a class="nav-link" href="/catalogo">Catálogo</a></li>
      </ul>
      <a class="btn btn-primary ms-lg-3" href="/contacto">Pedir cotización</a>
    </div>
  </div>
</nav>
```

**Modal**: `div.modal.fade` con `tabindex="-1"`, `aria-labelledby` apuntando al `h1/h2.modal-title` y un botón `btn-close` con `aria-label="Cerrar"`.

**Formularios**: `.form-label` + `.form-control`; validación con `.needs-validation`, `novalidate` y `.invalid-feedback`; `.form-floating` solo si el label sigue siendo claro.

- Los componentes con JS (tooltip, popover) se inicializan a mano:
  `document.querySelectorAll('[data-bs-toggle="tooltip"]').forEach(el => new bootstrap.Tooltip(el));`
- No pongas información esencial solo en un tooltip (no funciona en táctil).

## 6. Bootstrap en React

Usa **react-bootstrap** (componentes React) o Bootstrap CSS más tus componentes. No mezcles el JS de Bootstrap que manipula el DOM con el estado de React. Importa el CSS una vez en `main.tsx`/`layout.tsx`.

## 7. Lista final

- [ ] Colores, tipografía y radios propios (no el azul `#0d6efd` por defecto, salvo que lo pidan).
- [ ] Secciones con espaciado consistente (`py-5` o tu clase `.seccion`; Bootstrap no trae `py-6` salvo que amplíes `$spacers`), no cada una distinta.
- [ ] Sin scroll horizontal en móvil (cuidado con `row` fuera de `container` y con `g-5` en pantallas pequeñas).
- [ ] Componentes con sus atributos ARIA; foco visible.
- [ ] Solo cargas los plugins JS y los módulos Sass que usas.
- [ ] Sigue también la skill `diseno-web` para la composición y `html-semantico` para la estructura.
