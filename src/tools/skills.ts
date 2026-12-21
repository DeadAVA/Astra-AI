import { SKILL_NAME, renderSkill } from '../skills.js';
import { type Tool, ToolError, rejection, str } from './types.js';

/** Carga las instrucciones completas de una skill (el prompt solo lleva nombre y descripción). */
export const useSkillTool: Tool = {
  name: 'use_skill',
  description: 'Carga las instrucciones completas de una skill de la lista "Skills disponibles". Úsalo antes de empezar una tarea que encaje con alguna.',
  parameters: {
    type: 'object',
    properties: { name: { type: 'string', description: 'Nombre de la skill.' } },
    required: ['name'],
  },
  label: (args) => `Usar skill ${String(args.name ?? '')}`,
  async run(args, ctx) {
    const name = str(args, 'name').trim().toLowerCase();
    const skill = ctx.skills?.().find((s) => s.name === name);
    if (!skill) {
      const names = ctx.skills?.().map((s) => s.name).join(', ') || 'ninguna';
      throw new ToolError(`No existe la skill "${name}". Disponibles: ${names}.`);
    }
    return `Skill "${skill.name}" (${skill.scope}). Sigue estas instrucciones:\n\n${skill.body}`;
  },
};

/** Crea o actualiza una skill global, con aprobación del usuario. */
export const createSkillTool: Tool = {
  name: 'create_skill',
  description:
    'Crea o actualiza una skill global (en ~/.astra/skills) cuando el usuario pide "créame una skill…". Escribe instrucciones claras, en pasos numerados, que tú mismo puedas seguir después. El usuario verá el archivo y debe aprobarlo. Para una skill solo de este proyecto, usa write_file en .astra/skills/<nombre>/SKILL.md.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Nombre corto en minúsculas con guiones, por ejemplo "revisar-web".' },
      description: { type: 'string', description: 'Una frase: qué hace y cuándo usarla.' },
      instructions: { type: 'string', description: 'Las instrucciones completas, en Markdown, con pasos numerados.' },
    },
    required: ['name', 'description', 'instructions'],
  },
  label: (args) => `Crear skill ${String(args.name ?? '')}`,
  async run(args, ctx) {
    const name = str(args, 'name').trim().toLowerCase().replace(/[\s_]+/g, '-');
    if (!SKILL_NAME.test(name)) throw new ToolError('Nombre inválido: usa minúsculas, números y guiones (máx. 40), por ejemplo "revisar-web".');
    if (!ctx.saveSkill || !ctx.skillPath) throw new Error('Aquí no se pueden guardar skills.');
    const content = renderSkill(name, str(args, 'description'), str(args, 'instructions'));
    const { path: file, before } = ctx.skillPath(name);
    if (before === content) return `La skill "${name}" ya tiene exactamente ese contenido.`;
    const decision = await ctx.approve({ kind: 'edit', path: file, before, after: content });
    if (!decision.approved) return rejection(`guardar la skill "${name}"`, decision);
    ctx.saveSkill(name, content);
    return `Skill "${name}" ${before === null ? 'creada' : 'actualizada'}. El usuario ya puede usarla con /${name}.`;
  },
};
