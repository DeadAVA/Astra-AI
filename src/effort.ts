/** Niveles de esfuerzo: cuánto razona y trabaja el asistente antes de responder. */
export type Effort = 'bajo' | 'medio' | 'alto' | 'max';

export const EFFORTS: Effort[] = ['bajo', 'medio', 'alto', 'max'];

export interface EffortSettings {
  /** Nivel de razonamiento para modelos con niveles (gpt-oss); false = sin razonar. */
  think: false | 'low' | 'medium' | 'high';
  maxSteps: number;
  /** Contexto mínimo en tokens (0 = usar el configurado). */
  minCtx: number;
  /** Instrucción que se añade al prompt del sistema. */
  instruction: string;
  description: string;
}

export const EFFORT_SETTINGS: Record<Effort, EffortSettings> = {
  bajo: {
    think: false,
    maxSteps: 10,
    minCtx: 0,
    instruction: 'Nivel de esfuerzo: bajo. Responde directo y rápido; usa herramientas solo si son imprescindibles.',
    description: 'rápido, sin razonar',
  },
  medio: {
    think: 'medium',
    maxSteps: 25,
    minCtx: 0,
    instruction: '',
    description: 'equilibrado',
  },
  alto: {
    think: 'high',
    maxSteps: 40,
    minCtx: 0,
    instruction:
      'Nivel de esfuerzo: alto. Investiga lo necesario antes de cambiar código y, si el proyecto tiene pruebas, ejecútalas después de cada cambio para verificarlo.',
    description: 'investiga y verifica con pruebas',
  },
  max: {
    think: 'high',
    maxSteps: 60,
    minCtx: 16384,
    instruction:
      'Nivel de esfuerzo: máximo. Antes de actuar, escribe un plan breve. Investiga a fondo, verifica cada cambio ejecutando las pruebas o el programa, y al final revisa todo lo que cambiaste buscando errores antes de dar la tarea por terminada.',
    description: 'planea, verifica y revisa (más lento, más memoria)',
  },
};

export function parseEffort(value: string): Effort | undefined {
  const v = value.trim().toLowerCase();
  const aliases: Record<string, Effort> = {
    bajo: 'bajo', low: 'bajo',
    medio: 'medio', medium: 'medio', normal: 'medio',
    alto: 'alto', high: 'alto',
    max: 'max', maximo: 'max', máximo: 'max',
  };
  return aliases[v];
}
