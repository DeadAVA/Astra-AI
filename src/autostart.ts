import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Arranque automático de "astra servidor" al iniciar sesión en Windows (carpeta Inicio del usuario). */

function startupFile(): string | null {
  if (process.platform !== 'win32' || !process.env.APPDATA) return null;
  return path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'Astra servidor.cmd');
}

export function installAutostart(port: number): string {
  const file = startupFile();
  if (!file) {
    return [
      'El arranque automático solo se instala solo en Windows. En Linux, por ejemplo con cron:',
      `  @reboot ${process.execPath} ${process.argv[1]} servidor --puerto ${port}`,
    ].join('\n');
  }
  const script = [
    '@echo off',
    'rem Arranca el servidor de Astra al iniciar sesión (creado por "astra servidor --al-iniciar").',
    'rem Para quitarlo: astra servidor --quitar-inicio',
    `start "Astra servidor" /min cmd /k ""${process.execPath}" "${process.argv[1]}" servidor --puerto ${port}"`,
    '',
  ].join('\r\n');
  writeFileSync(file, script, 'utf8');
  return `Listo: el servidor arrancará minimizado cada vez que inicies sesión.\n  ${file}`;
}

export function removeAutostart(): string {
  const file = startupFile();
  if (!file || !existsSync(file)) return 'No había arranque automático instalado.';
  rmSync(file);
  return 'Arranque automático quitado.';
}
