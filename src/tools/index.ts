import type { ToolSchema } from '../ollama.js';
import { editFileTool, findFilesTool, listDirTool, readFileTool, searchTool, writeFileTool } from './files.js';
import { rememberTool } from './memory.js';
import { runCommandTool } from './shell.js';
import type { Tool } from './types.js';
import { webFetchTool } from './web.js';
import { browserTool } from './browser.js';
import { createSkillTool, useSkillTool } from './skills.js';
import { exploreTool, todoWriteTool } from './planning.js';

/** Herramientas que tocan el proyecto (o la red del usuario): se ejecutan en la PC de quien pregunta. */
const workspaceTools: Tool[] = [
  readFileTool,
  listDirTool,
  findFilesTool,
  searchTool,
  editFileTool,
  writeFileTool,
  runCommandTool,
  webFetchTool,
  browserTool,
];

export const WORKSPACE_TOOLS = new Map(workspaceTools.map((tool) => [tool.name, tool]));

/** Todas: las del proyecto más las que se ejecutan junto al agente (memoria y skills). */
export const TOOLS: Tool[] = [...workspaceTools, rememberTool, useSkillTool, createSkillTool, todoWriteTool, exploreTool];

/** Las que puede usar el subagente explorador: solo lectura. */
export const READ_ONLY_TOOLS = ['read_file', 'list_dir', 'find_files', 'search', 'web_fetch'];

export function toSchema(tool: Tool): ToolSchema {
  return { type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } };
}
