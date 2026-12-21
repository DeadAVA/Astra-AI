import { type Tool, ToolError, clipLines, optInt, rejection, str } from './types.js';

const ORIGIN = { local: 'documentación', user: 'nota del usuario', claude: 'aportado por Claude' } as const;

export const searchKnowledgeTool: Tool = {
  name: 'buscar_conocimiento',
  description:
    'Busca en la base de conocimiento del servidor: documentación oficial de frameworks y bases de datos (Django, FastAPI, Express, React, PostgreSQL…), los repositorios del usuario y notas guardadas. Úsalo ANTES de responder sobre APIs, opciones, configuración o buenas prácticas de un framework, y cuando el usuario mencione sus otros proyectos. Escribe la consulta con las palabras clave técnicas (nombres de funciones, errores, conceptos).',
  parameters: {
    type: 'object',
    properties: {
      consulta: { type: 'string', description: 'Qué buscar, por ejemplo "FastAPI dependencias con yield" o "índice parcial PostgreSQL".' },
      cantidad: { type: 'number', description: 'Número de fragmentos (1-10, por defecto 5).' },
    },
    required: ['consulta'],
  },
  label: (args) => `Buscar conocimiento: ${String(args.consulta ?? '').slice(0, 60)}`,
  async run(args, ctx) {
    if (!ctx.knowledge) throw new ToolError('La base de conocimiento no está disponible en este servidor.');
    const query = str(args, 'consulta').trim();
    const results = await ctx.knowledge.search(query, optInt(args, 'cantidad', 5, 1, 10), ctx.signal);
    if (results.length === 0) return 'Sin resultados en la base de conocimiento. Responde con lo que sepas y dilo, o busca de otra forma.';
    const text = results
      .map((r, i) => `[${i + 1}] ${r.name} · ${r.title}${r.url ? ` (${r.url})` : ''} — ${ORIGIN[r.origin] ?? r.origin}\n${r.text}`)
      .join('\n\n---\n\n');
    return clipLines(`${text}\n\nCita la fuente ([n]) cuando uses un fragmento.`, ctx.maxOutput);
  },
};

export const saveKnowledgeTool: Tool = {
  name: 'guardar_conocimiento',
  description:
    'Guarda en la base de conocimiento del servidor una explicación técnica reutilizable (cómo se hace algo en un framework, una solución a un error, un patrón de base de datos), para que Astra la encuentre en futuras conversaciones. Úsalo cuando resuelvas algo que valga la pena recordar en general; no para preferencias del usuario (eso es remember). El usuario debe aprobarlo.',
  parameters: {
    type: 'object',
    properties: {
      titulo: { type: 'string', description: 'Título corto y buscable, por ejemplo "Express: manejo de errores asíncronos".' },
      contenido: { type: 'string', description: 'La explicación completa, con código si ayuda. Que se entienda sin esta conversación.' },
    },
    required: ['titulo', 'contenido'],
  },
  label: (args) => `Guardar conocimiento: ${String(args.titulo ?? '').slice(0, 60)}`,
  async run(args, ctx) {
    if (!ctx.knowledge) throw new ToolError('La base de conocimiento no está disponible en este servidor.');
    const title = str(args, 'titulo').trim();
    const content = str(args, 'contenido').trim();
    const decision = await ctx.approve({ kind: 'memory', content: `📚 ${title}\n\n${content}`, scope: 'global' });
    if (!decision.approved) return rejection('guardar ese conocimiento', decision);
    const id = await ctx.knowledge.save(title, content, ctx.signal);
    return `Guardado en la base de conocimiento (${id}).`;
  },
};
