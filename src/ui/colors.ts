/** Colores ANSI mínimos. Se desactivan si la salida no es una terminal o si existe NO_COLOR. */
export const colorsEnabled = Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined;

function style(open: number, close: number) {
  return (text: string): string => (colorsEnabled ? `\x1b[${open}m${text}\x1b[${close}m` : text);
}

export const c = {
  bold: style(1, 22),
  dim: style(2, 22),
  red: style(31, 39),
  green: style(32, 39),
  yellow: style(33, 39),
  magenta: style(35, 39),
  cyan: style(36, 39),
};
