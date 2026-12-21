import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Sube desde `start` hasta encontrar un .git o un ASTRA.md; si no hay, usa `start`.
 * La carpeta personal no cuenta como proyecto (a veces tiene un .git de configuración).
 */
export function findProjectRoot(start: string): string {
  const origin = path.resolve(start);
  const home = projectKeyOf(path.resolve(homedir()));
  let dir = origin;
  for (;;) {
    if (projectKeyOf(dir) === home && projectKeyOf(origin) !== home) return origin;
    if (existsSync(path.join(dir, '.git')) || existsSync(path.join(dir, 'ASTRA.md'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return origin;
    dir = parent;
  }
}

/** Clave estable del proyecto para la base de datos (en Windows las rutas no distinguen mayúsculas). */
export function projectKeyOf(root: string): string {
  return process.platform === 'win32' ? root.toLowerCase() : root;
}
