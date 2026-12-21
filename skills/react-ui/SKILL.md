---
name: react-ui
description: Interfaces con React 19 y TypeScript (Vite o Next.js) - estructura de carpetas, componentes reutilizables y accesibles, estado y hooks, formularios, estilos (CSS Modules o Tailwind), datos y rendimiento. Úsala al crear o revisar componentes, páginas o apps React/Next.
---

# React y UI con buenas prácticas

## 1. Antes de escribir

1. Lee `package.json`: versión de React, framework (Vite, Next.js App Router o Pages), estilos (CSS Modules, Tailwind, styled-components, Bootstrap) y librerías ya instaladas. Usa lo que hay y no añadas dependencias sin preguntar.
2. Proyecto nuevo: `npm create vite@latest mi-app -- --template react-ts`, o Next.js si necesita SEO, SSR o rutas de servidor.
3. Escribe en TypeScript con `strict: true`. Evita `any`; tipa las props con `type` o `interface`.

## 2. Estructura

```text
src/
  components/ui/        Boton.tsx, Campo.tsx, Tarjeta.tsx, Modal.tsx  (genéricos, sin lógica de negocio)
  features/catalogo/    ListaProductos.tsx, useProductos.ts, api.ts   (por funcionalidad)
  hooks/                useMediaQuery.ts, useDebounce.ts
  lib/                  formato.ts, fetcher.ts
  styles/               tokens.css, globals.css
  app/ o pages/         rutas
```

- Un componente por archivo, en PascalCase. Hooks con prefijo `use`. Agrupa por funcionalidad, no por tipo, cuando la app crezca.
- Los componentes de más de ~150 líneas o con 3 responsabilidades se dividen.

## 3. Componentes

```tsx
import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import styles from './Boton.module.css';

type Variante = 'primario' | 'contorno' | 'texto';
type Props = ComponentPropsWithoutRef<'button'> & { variante?: Variante; icono?: ReactNode };

export function Boton({ variante = 'primario', icono, className, children, type = 'button', ...rest }: Props) {
  return (
    <button type={type} className={[styles.boton, styles[variante], className].filter(Boolean).join(' ')} {...rest}>
      {icono && <span aria-hidden="true">{icono}</span>}
      {children}
    </button>
  );
}
```

- Acepta y reenvía las props nativas (`...rest`, `className`). En React 19 `ref` es una prop normal; en 18 usa `forwardRef`.
- Composición antes que configuración: `<Tarjeta><Tarjeta.Titulo/>…</Tarjeta>` o `children`, en lugar de 15 props booleanas.
- Las listas llevan `key` estable (el id), nunca el índice si la lista cambia de orden.
- Usa HTML semántico también en JSX (`button`, `nav`, `ul`, `label htmlFor`), siguiendo la skill `html-semantico`.

## 4. Estado y efectos

1. **Estado mínimo**: lo que se puede calcular a partir de props o estado se calcula al renderizar; no lo copies en `useState`.
2. **`useEffect` solo para sincronizar con algo externo** (suscripciones, DOM, red sin librería). No lo uses para transformar datos ni para reaccionar a eventos: eso va en el manejador del evento.
3. Los efectos limpian lo que crean (`return () => …`) y declaran todas sus dependencias. No silencies `react-hooks/exhaustive-deps`.
4. Sube el estado al ancestro común más cercano; para estado compartido lejano usa Context (para valores poco cambiantes: tema, usuario) o Zustand. Para datos del servidor usa **TanStack Query**, SWR o los Server Components de Next, no `useEffect` + `fetch` a mano.
5. Los hooks se llaman siempre en el nivel superior, nunca dentro de `if` ni de bucles.
6. Guarda el estado de la UI que deba compartirse o recargarse (filtros, página, pestaña) en la URL.

## 5. Datos, carga y errores

Cada vista que pide datos muestra 4 estados: **cargando** (esqueleto con el tamaño real, no un spinner que hace saltar la página), **error** (mensaje claro + "Reintentar"), **vacío** (explica qué hacer) y **con datos**. Usa `<Suspense>` y error boundaries donde el framework lo soporte. Nunca pongas claves de API en el cliente: en Vite solo las variables `VITE_*`, que son públicas; los secretos van en el servidor.

## 6. Formularios

- Para formularios grandes usa **React Hook Form + Zod** (validación tipada); en Next 15+, Server Actions con `useActionState`.
- Cada campo tiene `<label htmlFor>`, el error se asocia con `aria-describedby`, `aria-invalid` cuando falla, y el botón se deshabilita con "Enviando…" mientras se envía. Valida también en el servidor.

## 7. Estilos

- **CSS Modules** + tokens en `styles/tokens.css` (variables CSS, como en la skill `css-moderno`), o **Tailwind** con el tema configurado. Elige uno y no mezcles estilos en línea.
- Las variantes de componentes se manejan con clases (o `cva`/`clsx` en Tailwind), no con objetos `style` calculados.
- Para componentes accesibles complejos (menú, combobox, diálogo, pestañas) usa primitivas probadas (**Radix UI**, React Aria, shadcn/ui) en lugar de inventarlos.

## 8. Accesibilidad en apps

- Al cambiar de ruta o abrir un modal, mueve el foco a algo lógico (el título o el diálogo) y devuélvelo al cerrarlo.
- Anuncia los cambios asíncronos ("Guardado", "3 resultados") con una región `aria-live="polite"`.
- Nada de `div onClick`: usa `button`. Si de verdad no puedes, añade `role`, `tabIndex={0}` y manejo de Enter y Espacio.

## 9. Rendimiento

- Primero mide (React DevTools Profiler). No pongas `useMemo`/`useCallback` en todo; con React Compiler suelen sobrar.
- Divide el código por ruta (`lazy` + `Suspense`, o dinámico en Next). Usa `next/image` o imágenes con `width`/`height` y `loading="lazy"`.
- Para listas de más de ~200 elementos usa virtualización (TanStack Virtual).
- Evita crear contextos con objetos nuevos en cada render (memoiza su `value`).

## 10. Calidad

- ESLint (`eslint-plugin-react-hooks`, `jsx-a11y`) + Prettier. Pruebas con Vitest + Testing Library, consultando por rol y texto (`getByRole('button', { name: 'Guardar' })`), no por clases.
- Antes de entregar: `npm run build` y `npm run lint` sin errores, sin `console.log` olvidados y sin advertencias de `key`.
- Explica qué componentes creaste, dónde están y cómo usarlos.
