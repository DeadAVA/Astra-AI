---
name: diseno-web
description: Úsala SIEMPRE que pidan diseñar, crear, rediseñar o mejorar una página web, landing, sitio, dashboard o componente visual (HTML, CSS, Bootstrap, React, Tailwind). Proceso de diseño, sistema visual y lista de revisión final.
---

# Diseño web profesional

Objetivo: entregar interfaces que parezcan hechas por un diseñador con criterio, no una plantilla genérica. Funcionan en 390 px y en 1440 px, son accesibles y el código se puede mantener.

## 1. Entender el encargo (antes de escribir código)

1. Identifica: tipo de página, público, acción principal (comprar, registrarse, contactar), tono de la marca y la tecnología (HTML+CSS, Bootstrap, React…).
2. Si el proyecto ya existe, lee sus archivos (estilos, componentes, `package.json`) y respeta su stack, sus colores y sus convenciones. No metas otra librería si ya hay una.
3. Si falta información clave (nombre del negocio, contenido real), pregúntala. Nunca inventes testimonios, cifras, premios, clientes ni direcciones: usa texto de ejemplo claro, por ejemplo "[Nombre del cliente]".
4. Según el stack, carga también la skill que toque: `html-semantico` (siempre), `css-moderno` (siempre que escribas CSS), `bootstrap-5` o `react-ui`.

## 2. Definir el sistema visual (tokens)

Decide esto primero y escríbelo como variables CSS (o el tema de Bootstrap/Tailwind):

- **Color**: 1 color de marca + 1 acento como máximo, neutros (texto, fondo, bordes) y estados (éxito, error, aviso). El texto normal necesita contraste de 4.5:1 o más; el texto grande y los íconos, 3:1. No uses gris claro sobre blanco para texto importante.
- **Tipografía**: 1 familia (2 como máximo). Escala modular (1.25): 14, 16, 20, 25, 31, 39, 49 px. Cuerpo de 16 a 18 px, `line-height` de 1.5 a 1.7 en párrafos y de 1.1 a 1.25 en títulos. Líneas de 60 a 75 caracteres (`max-width: 65ch`).
- **Espaciado**: escala de 4/8 px (4, 8, 12, 16, 24, 32, 48, 64, 96). Nunca uses valores al azar como 13 px o 27 px.
- **Radios y sombras**: 1 o 2 radios (por ejemplo, 8 y 16 px) y 2 o 3 niveles de sombra suaves. Usa lo mismo en toda la página.

## 3. Componer la página

1. **Jerarquía**: un solo H1 y una sola acción principal por pantalla, destacada; las acciones secundarias van como botón contorno o enlace.
2. **Primera pantalla (hero)**: título que diga el beneficio (no "Bienvenido a…"), una frase de apoyo, el botón principal y un elemento visual. Todo debe verse sin hacer scroll en móvil.
3. **Ritmo**: secciones con el mismo espaciado vertical (64 a 96 px en escritorio, 48 a 64 px en móvil). Alterna fondos de forma sutil para separarlas, sin rayas de colores chillones.
4. **Alineación**: todo sigue una retícula (contenedor de 1120 a 1280 px de ancho máximo, padding lateral de 16 a 24 px). Alinea los textos a la izquierda; centra solo los bloques cortos.
5. **Espacio en blanco**: si dudas, añade espacio. Agrupa lo relacionado (proximidad) y separa lo distinto.
6. **Contenido primero**: diseña con textos de longitud realista. Las tarjetas de una misma fila tienen la misma altura y sus botones quedan alineados abajo.
7. **Móvil primero**: una columna en móvil y luego 2, 3 o 4 columnas. Los objetivos táctiles miden 44×44 px o más. Nada debe desbordar horizontalmente en 390 px.

## 4. Evitar el "aspecto de IA genérica"

- Nada de degradados morado-azul en todo, emojis como íconos, sombras enormes, todo centrado ni textos de relleno como "Soluciones innovadoras de vanguardia".
- No pongas 6 tarjetas iguales con un ícono, un título y "Lorem ipsum". Da a cada sección un propósito y un diseño distintos (lista, comparación, pasos numerados, preguntas frecuentes, galería).
- Usa microcopy específico del negocio, verbos de acción en los botones ("Reservar mesa", no "Enviar") y estados vacíos, de carga y de error pensados.
- Los íconos deben ser SVG consistentes (mismo grosor de trazo y tamaño), no mezclas de estilos.

## 5. Estados e interacción

Todo elemento interactivo tiene estados `:hover`, `:focus-visible` (contorno visible, nunca `outline: none` sin reemplazo), `:active` y `disabled`. Las transiciones duran de 150 a 250 ms y solo animan `transform` y `opacity`. Respeta `prefers-reduced-motion`.

## 6. Revisión final (hazla siempre antes de entregar)

Recorre esta lista y corrige lo que falle:

1. [ ] HTML válido y semántico: `lang`, `title`, meta viewport, un H1 y títulos sin saltos de nivel.
2. [ ] Sin desbordamiento horizontal en 390 px; se ve bien en 768 y 1440 px.
3. [ ] Contraste suficiente; foco visible; se puede usar solo con teclado.
4. [ ] Imágenes con `alt` útil (o `alt=""` si son decorativas) y con `width` y `height`.
5. [ ] Todos los colores, espacios y radios salen de los tokens; no hay valores sueltos.
6. [ ] Sin datos inventados; los enlaces y botones llevan a algún sitio real o a un `#id` que existe.
7. [ ] Sin código muerto, sin `!important` innecesarios y sin estilos en línea repetidos.
8. [ ] Si tienes `browser` o `web_fetch`, abre la página, revisa escritorio y móvil, y corrige lo que veas.

Al entregar, explica en 3 a 5 líneas las decisiones de diseño (paleta, tipografía, estructura) y qué falta por completar (textos o imágenes reales).
