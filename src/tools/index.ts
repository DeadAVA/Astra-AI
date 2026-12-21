import type { ToolSchema } from '../ollama.js';
import { editFileTool, findFilesTool, listDirTool, readFileTool, searchTool, writeFileTool } from './files.js';
import { rememberTool } from './memory.js';
import { runCommandTool } from './shell.js';
import type { Tool } from './types.js';
import { webFetchTool } from './web.js';
import { browserTool } from './browser.js';
import { createSkillTool, useSkillTool } from './skills.js';
import { exploreTool, todoWriteTool } from './planning.js';
import { codeSearchTool } from './codesearch.js';
import { saveKnowledgeTool, searchKnowledgeTool } from './knowledge.js';

/** Herramientas que tocan el proyecto (o la red del usuario): se ejecutan en la PC de quien pregunta. */
const workspaceTools: Tool[] = [
  readFileTool,
  listDirTool,
  findFilesTool,
  searchTool,
  codeSearchTool,
  editFileTool,
  writeFileTool,
  runCommandTool,
  webFetchTool,
  browserTool,
];

export const WORKSPACE_TOOLS = new Map(workspaceTools.map((tool) => [tool.name, tool]));

/** Todas: las del proyecto más las que se ejecutan junto al agente (memoria y skills). */
export const TOOLS: Tool[] = [
  ...workspaceTools, rememberTool, useSkillTool, createSkillTool, todoWriteTool, exploreTool,
  searchKnowledgeTool, saveKnowledgeTool,
];

/** Solo existen donde corre el servicio de aprendizaje (base de conocimiento). */
export const KNOWLEDGE_TOOLS = [searchKnowledgeTool.name, saveKnowledgeTool.name];

/** Las que puede usar el subagente explorador: solo lectura. */
export const READ_ONLY_TOOLS = ['read_file', 'list_dir', 'find_files', 'search', 'buscar_codigo', 'web_fetch'];

export function toSchema(tool: Tool): ToolSchema {
  return { type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } };
}
