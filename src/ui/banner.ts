import { c, colorsEnabled } from './colors.js';

/** La estrella de Astra en bloques (como el cangrejo de Claude Code). */
const STAR = [
  '     ▄     ',
  '    ▄█▄    ',
  '▄▄▄█████▄▄▄',
  ' ▀▀▀███▀▀▀ ',
  '    ▀█▀    ',
  '     ▀     ',
];

const purple = (text: string) => (colorsEnabled ? `\x1b[38;2;198;120;221m${text}\x1b[39m` : text);

export interface BannerInfo {
  version: string;
  model: string;
  effort: string;
  user: string;
  root: string;
  server?: string;
}

export function banner(info: BannerInfo): string {
  const lines = [
    '',
    `${c.bold('Astra Code')} ${c.dim(`v${info.version}`)}`,
    c.dim(`${info.model} · esfuerzo ${info.effort} · ${info.user}`),
    c.dim(info.root),
    info.server ? c.dim(`servidor ${info.server}`) : '',
    '',
  ];
  return STAR.map((row, i) => `  ${purple(row)}   ${lines[i] ?? ''}`.trimEnd()).join('\n');
}
