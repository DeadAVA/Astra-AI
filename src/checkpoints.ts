import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Puntos de restauración: antes de que Astra cambie un archivo se guarda cómo estaba.
 * /deshacer devuelve todos los archivos del último mensaje a su estado anterior.
 * Se guardan en disco (~/.astra/checkpoints/<proyecto>/), así sobreviven a cerrar Astra o apagar la PC.
 * Viven en la PC donde están los archivos (la del usuario), nunca en el servidor.
 */
interface SavedTurn {
  label: string;
  time: string;
  /** Contenido original de cada archivo (null = no existía). */
  files: { path: string; before: string | null }[];
}

const MAX_TURNS = 50;
/** Archivos más grandes no se guardan (para no llenar el disco); se avisa al deshacer. */
const MAX_FILE_BYTES = 2_000_000;

export class Checkpoints {
  private dir: string;
  private current: { file: string; turn: SavedTurn } | null = null;

  constructor(root: string, home?: string) {
    const base = home ?? (process.env.ASTRA_HOME ? path.resolve(process.env.ASTRA_HOME) : path.join(homedir(), '.astra'));
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    this.dir = path.join(base, 'checkpoints', createHash('sha1').update(key).digest('hex').slice(0, 16));
  }

  /** Se llama al enviar cada mensaje: los cambios siguientes pertenecen a este punto. */
  startTurn(label: string): void {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    this.current = {
      file: path.join(this.dir, `${stamp}-${Math.random().toString(36).slice(2, 6)}.json`),
      turn: { label: label.replace(/\s+/g, ' ').slice(0, 80), time: new Date().toISOString(), files: [] },
    };
  }

  /** Guarda el estado original de un archivo (solo la primera vez en cada mensaje). */
  record(absPath: string, before: string | null): void {
    if (!this.current) this.startTurn('(cambios)');
    const { file, turn } = this.current!;
    if (turn.files.some((f) => f.path === absPath)) return;
    if (before !== null && Buffer.byteLength(before) > MAX_FILE_BYTES) return;
    turn.files.push({ path: absPath, before });
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(file, JSON.stringify(turn));
    this.prune();
  }

  /** Puntos guardados, del más reciente al más antiguo. */
  list(): { file: string; label: string; time: string; count: number }[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .reverse()
      .flatMap((name) => {
        const file = path.join(this.dir, name);
        try {
          const turn = JSON.parse(readFileSync(file, 'utf8')) as SavedTurn;
          return turn.files.length > 0 ? [{ file, label: turn.label, time: turn.time, count: turn.files.length }] : [];
        } catch {
          return [];
        }
      });
  }

  get available(): number {
    return this.list().length;
  }

  /** Restaura los archivos del último mensaje que cambió algo. */
  undo(): { label: string; files: string[] } | null {
    const latest = this.list()[0];
    if (!latest) return null;
    const turn = JSON.parse(readFileSync(latest.file, 'utf8')) as SavedTurn;
    const restored: string[] = [];
    for (const { path: file, before } of turn.files) {
      if (before === null) {
        if (existsSync(file)) rmSync(file);
      } else if (!existsSync(file) || readFileSync(file, 'utf8') !== before) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, before, 'utf8');
      }
      restored.push(file);
    }
    rmSync(latest.file);
    if (this.current?.file === latest.file) this.current = null;
    return { label: turn.label, files: restored };
  }

  private prune(): void {
    const all = readdirSync(this.dir).filter((f) => f.endsWith('.json')).sort();
    for (const old of all.slice(0, Math.max(0, all.length - MAX_TURNS))) {
      try {
        const file = path.join(this.dir, old);
        if (statSync(file).isFile()) rmSync(file);
      } catch {
        // ya borrado
      }
    }
  }
}
