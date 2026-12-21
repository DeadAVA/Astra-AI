import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';

export interface Config {
  /** Modelo de Ollama, por ejemplo "qwen3:8b". */
  model: string;
  ollamaUrl: string;
  /** Tamaño del contexto en tokens (num_ctx de Ollama). Más contexto = más VRAM. */
  numCtx: number;
  /** Activar el razonamiento en los modelos que lo admiten (más lento, suele ser mejor). */
  think: boolean;
  /** Mostrar el razonamiento en pantalla en vez de solo "pensando…". */
  showThinking: boolean;
  /** Contexto para modelos de Ollama Cloud (no dependen de tu GPU). Más contexto = más tokens cobrados por mensaje. */
  cloudNumCtx: number;
  /** Contexto para Claude (API): más contexto = más tokens cobrados por mensaje. */
  claudeNumCtx: number;
  /** Modelos de la nube que se ofrecen en /modelos y en el selector (requieren "ollama signin"). */
  cloudModels: string[];
  /** Nivel de esfuerzo por defecto: bajo, medio, alto o max. */
  effort: string;
  /** Cuánto tiempo mantiene Ollama el modelo cargado tras el último mensaje ("30m", "1h"…). */
  keepAlive: string;
  /** Servidor Astra al que conectarse (por ejemplo https://ia.astra.us.kg). Vacío = todo en esta PC. */
  server: string;
  /** Clave personal para el servidor (la da "astra usuario crear"). */
  apiKey: string;
  /** Puerto de "astra servidor". */
  port: number;
  /** Perfil: separa historial y memorias entre personas. */
  user: string;
  /** Carpeta de datos (por defecto ~/.astra). */
  home: string;
}

const DEFAULTS = {
  model: 'qwen3:8b',
  ollamaUrl: 'http://localhost:11434',
  numCtx: 8192,
  think: true,
  showThinking: false,
  keepAlive: '30m',
  effort: 'medio',
  cloudNumCtx: 32768,
  claudeNumCtx: 65536,
  cloudModels: ['glm-5.3:cloud', 'kimi-k3.1-pro:cloud', 'deepseek-v4-pro:cloud'],
  server: '',
  apiKey: '',
  port: 7860,
};

/** Combina, de menor a mayor prioridad: valores por defecto, ~/.astra/config.json y opciones de la línea de comandos. */
export function loadConfig(overrides: Partial<Config> = {}): Config {
  const home = process.env.ASTRA_HOME ? path.resolve(process.env.ASTRA_HOME) : path.join(homedir(), '.astra');
  mkdirSync(home, { recursive: true });

  const file = path.join(home, 'config.json');
  if (!existsSync(file)) writeFileSync(file, JSON.stringify(DEFAULTS, null, 2) + '\n');

  let saved: Partial<Config>;
  try {
    // Quitar el BOM que añade el Bloc de notas de Windows.
    saved = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')) as Partial<Config>;
  } catch (err) {
    throw new Error(`No pude leer ${file}: ${(err as Error).message}`);
  }

  const given = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
  const config: Config = { ...DEFAULTS, user: defaultUser(), ...saved, ...given, home };

  if (!Number.isInteger(config.numCtx) || config.numCtx < 2048) {
    throw new Error(`numCtx debe ser un entero de al menos 2048 (valor actual: ${config.numCtx}).`);
  }
  config.user = String(config.user).trim().toLowerCase();
  if (!config.user) throw new Error('El nombre de usuario no puede estar vacío.');
  return config;
}

function defaultUser(): string {
  try {
    return userInfo().username || 'usuario';
  } catch {
    return 'usuario';
  }
}
