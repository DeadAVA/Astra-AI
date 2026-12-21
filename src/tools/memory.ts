import { type Tool, rejection, str } from './types.js';

export const rememberTool: Tool = {
  name: 'remember',
  description:
    'Guarda una preferencia o corrección duradera del usuario para futuras conversaciones, por ejemplo "En este proyecto se usa pnpm" o "Prefiere los comentarios en español". Úsalo solo cuando el usuario te corrija o exprese una preferencia que valga la pena recordar. El usuario debe aprobarlo.',
  parameters: {
    type: 'object',
    properties: {
      content: { type: 'string', description: 'La preferencia, en una frase clara que se entienda sin más contexto.' },
      scope: {
        type: 'string',
        enum: ['proyecto', 'global'],
        description: '"proyecto" si solo aplica a este proyecto (por defecto); "global" si aplica a todos.',
      },
    },
    required: ['content'],
  },
  label: (args) => `Recordar (${args.scope === 'global' ? 'global' : 'proyecto'})`,
  async run(args, ctx) {
    const content = str(args, 'content').trim();
    const global = args.scope === 'global';
    const decision = await ctx.approve({ kind: 'memory', content, scope: global ? 'global' : 'proyecto' });
    if (!decision.approved) return rejection('guardar esa memoria', decision);
    if (!ctx.saveMemory) throw new Error('Aquí no se pueden guardar memorias.');
    const id = ctx.saveMemory(content, global);
    return `Guardado como memoria #${id} (${global ? 'global' : 'de este proyecto'}).`;
  },
};
