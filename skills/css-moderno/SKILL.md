---
name: css-moderno
description: CSS moderno y mantenible - variables (tokens), Grid y Flexbox, diseño responsive móvil primero, clamp(), container queries, modo oscuro, animaciones y organización. Úsala al escribir o revisar cualquier CSS, SCSS o estilos de componentes.
---

# CSS moderno y mantenible

## 1. Orden del archivo

1. `@layer reset, tokens, base, layout, componentes, utilidades;`
2. Reset mínimo → tokens (`:root`) → estilos base de etiquetas → layout → componentes → utilidades.
3. Un componente = un bloque. Usa nombres de clase descriptivos (BEM: `.tarjeta`, `.tarjeta__titulo`, `.tarjeta--destacada`) o los de la librería del proyecto. Evita los selectores por id y los anidados de más de 3 niveles.

## 2. Reset y tokens

```css
@layer reset {
  *, *::before, *::after { box-sizing: border-box; }
  * { margin: 0; }
  html { -webkit-text-size-adjust: 100%; }
  body { min-height: 100dvh; line-height: 1.6; -webkit-font-smoothing: antialiased; }
  img, picture, svg, video { display: block; max-width: 100%; height: auto; }
  input, button, textarea, select { font: inherit; }
  p, h1, h2, h3 { overflow-wrap: break-word; }
}

@layer tokens {
  :root {
    color-scheme: light dark;
    /* Color: marca, neutros y estados */
    --c-marca: oklch(52% 0.14 150);
    --c-marca-hover: oklch(45% 0.14 150);
    --c-acento: oklch(72% 0.15 65);
    --c-fondo: oklch(99% 0.005 90);
    --c-superficie: #fff;
    --c-texto: oklch(22% 0.01 90);
    --c-texto-suave: oklch(45% 0.01 90);
    --c-borde: oklch(90% 0.01 90);
    --c-error: oklch(55% 0.2 25);
    /* Tipografía fluida: mínimo, ideal según el ancho y máximo */
    --fuente: "Inter", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --t-sm: 0.875rem;
    --t-base: 1rem;
    --t-lg: clamp(1.125rem, 1rem + 0.5vw, 1.25rem);
    --t-xl: clamp(1.5rem, 1.2rem + 1.2vw, 2rem);
    --t-2xl: clamp(2rem, 1.4rem + 2.6vw, 3.25rem);
    /* Espaciado 4/8 */
    --e-1: 0.25rem; --e-2: 0.5rem; --e-3: 0.75rem; --e-4: 1rem;
    --e-6: 1.5rem; --e-8: 2rem; --e-12: 3rem; --e-16: 4rem; --e-24: 6rem;
    --radio: 0.5rem; --radio-lg: 1rem;
    --sombra-1: 0 1px 2px rgb(0 0 0 / 0.06), 0 1px 3px rgb(0 0 0 / 0.08);
    --sombra-2: 0 8px 24px rgb(0 0 0 / 0.08);
    --ancho: 72rem;
    --dur: 200ms;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --c-fondo: oklch(18% 0.01 90); --c-superficie: oklch(23% 0.01 90);
      --c-texto: oklch(94% 0.01 90); --c-texto-suave: oklch(75% 0.01 90);
      --c-borde: oklch(32% 0.01 90);
    }
  }
}
```

Usa SIEMPRE las variables: `color: var(--c-texto)`, nunca `#333` suelto en un componente. Usa `rem` para tamaños de texto y espaciado, `px` solo para bordes finos y `%`, `fr` o `vw` para layout.

## 3. Layout

- **Grid** para layouts en 2 dimensiones y retículas de tarjetas; **Flexbox** para alinear en 1 dimensión (barras, botones, filas).
- Para contenedores y espaciado usa `gap`, no márgenes en los hijos.

```css
.contenedor { width: min(100% - 2 * var(--e-4), var(--ancho)); margin-inline: auto; }
.seccion { padding-block: clamp(var(--e-12), 8vw, var(--e-24)); }
.pila > * + * { margin-block-start: var(--e-4); }          /* ritmo vertical */
.retícula { display: grid; gap: var(--e-6);
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr)); } /* responsive sin media queries */
.fila { display: flex; flex-wrap: wrap; gap: var(--e-3); align-items: center; }
.tarjeta { display: flex; flex-direction: column; }
.tarjeta__accion { margin-top: auto; }                     /* botones alineados abajo */
```

## 4. Responsive (móvil primero)

1. Escribe los estilos base para móvil y amplía con `@media (min-width: …)`. Usa 3 o 4 puntos de corte: 40rem, 48rem, 64rem, 80rem.
2. Prefiere layouts intrínsecos (`auto-fit`, `minmax`, `clamp`, `min()`) antes que muchas media queries.
3. Para componentes reutilizables usa **container queries**:

```css
.tarjeta-envoltura { container-type: inline-size; }
@container (min-width: 30rem) { .tarjeta { flex-direction: row; } }
```

4. Usa `100dvh` en lugar de `100vh` en móvil. Prueba en 390, 768, 1024 y 1440 px sin scroll horizontal.
5. Para medios usa `aspect-ratio` y `object-fit: cover`.

## 5. Componentes base

```css
.boton {
  display: inline-flex; align-items: center; justify-content: center; gap: var(--e-2);
  min-height: 2.75rem; padding: var(--e-3) var(--e-6);
  border: 1px solid transparent; border-radius: var(--radio);
  background: var(--c-marca); color: #fff; font-weight: 600; text-decoration: none;
  cursor: pointer; transition: background-color var(--dur), transform var(--dur);
}
.boton:hover { background: var(--c-marca-hover); }
.boton:active { transform: translateY(1px); }
.boton:focus-visible { outline: 3px solid var(--c-acento); outline-offset: 2px; }
.boton:disabled { opacity: 0.55; cursor: not-allowed; }
.boton--contorno { background: transparent; color: var(--c-marca); border-color: currentColor; }
```

- Nunca uses `outline: none` sin un `:focus-visible` que lo reemplace.
- Para texto oculto pero legible por lectores de pantalla, usa la clase `.visualmente-oculto` (clip + 1px), no `display: none`.

## 6. Movimiento

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; scroll-behavior: auto !important; }
}
```

Anima solo `transform` y `opacity` (no `width`, `top` ni `box-shadow` en bucle). Usa `will-change` solo de forma temporal.

## 7. Reglas de calidad

- Especificidad baja y plana; `:where()` para estilos base fáciles de sobrescribir. `!important` solo en utilidades y en la regla de movimiento reducido.
- No repitas: si un valor se repite 3 veces, conviértelo en un token o en una clase.
- Usa propiedades lógicas (`margin-inline`, `padding-block`, `inset`) para soportar RTL.
- Selectores modernos con moderación: `:has()`, `:is()` y el anidamiento nativo de CSS (bien soportados en 2026).
- Agrupa los `z-index` en tokens (`--z-menu: 100; --z-modal: 1000`); nunca pongas `9999`.
- Si usas Tailwind: los tokens van en la configuración del tema (`@theme` en v4); no abuses de valores arbitrarios `[13px]` y extrae los componentes repetidos.
