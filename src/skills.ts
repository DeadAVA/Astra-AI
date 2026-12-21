import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Skills: carpetas con un SKILL.md (nombre, descripción e instrucciones) que el modelo carga cuando las necesita.
 *   ~/.astra/skills/<nombre>/SKILL.md          → globales (en el servidor: para todos sus usuarios)
 *   <proyecto>/.astra/skills/<nombre>/SKILL.md → solo de ese proyecto
 */
export interface Skill {
  name: string;
  description: string;
  body: string;
  scope: 'global' | 'proyecto';
}

const MAX_SKILLS = 30;
const MAX_BODY = 8000;
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function globalSkillsDir(home: string): string {
  return path.join(home, 'skills');
}

export function loadSkills(dir: string, scope: Skill['scope']): Skill[] {
  if (!existsSync(dir)) return [];
  const skills: Skill[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (skills.length >= MAX_SKILLS) break;
    const file = path.join(dir, entry, 'SKILL.md');
    if (!existsSync(file)) continue;
    try {
      const skill = parseSkill(readFileSync(file, 'utf8'), entry, scope);
      if (skill) skills.push(skill);
    } catch {
      // un SKILL.md ilegible no debe romper Astra
    }
  }
  return skills;
}

/** Lee el encabezado "--- name / description ---" y el cuerpo. */
export function parseSkill(text: string, folder: string, scope: Skill['scope']): Skill | null {
  const clean = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(clean);
  const meta: Record<string, string> = {};
  let body = clean;
  if (match) {
    for (const line of match[1].split('\n')) {
      const m = /^(\w+)\s*:\s*(.*)$/.exec(line.trim());
      if (m) meta[m[1].toLowerCase()] = m[2].trim().replace(/^["']|["']$/g, '');
    }
    body = match[2];
  }
  const name = (meta.name || folder).toLowerCase();
  if (!SKILL_NAME.test(name)) return null;
  return {
    name,
    description: (meta.description || body.trim().split('\n')[0] || '').slice(0, 300),
    body: body.trim().slice(0, MAX_BODY),
    scope,
  };
}

export function renderSkill(name: string, description: string, instructions: string): string {
  return `---\nname: ${name}\ndescription: ${description.replace(/\n/g, ' ').trim()}\n---\n\n${instructions.trim()}\n`;
}

export function skillFile(dir: string, name: string): string {
  return path.join(dir, name, 'SKILL.md');
}

export function saveSkill(dir: string, name: string, content: string): string {
  const file = skillFile(dir, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf8');
  return file;
}

/** Valida skills recibidas por la red (vienen de la PC del cliente). */
export function sanitizeSkills(value: unknown): Skill[] {
  if (!Array.isArray(value)) return [];
  const out: Skill[] = [];
  for (const raw of value.slice(0, MAX_SKILLS)) {
    if (!raw || typeof raw !== 'object') continue;
    const s = raw as Record<string, unknown>;
    if (typeof s.name !== 'string' || !SKILL_NAME.test(s.name)) continue;
    out.push({
      name: s.name,
      description: typeof s.description === 'string' ? s.description.slice(0, 300) : '',
      body: typeof s.body === 'string' ? s.body.slice(0, MAX_BODY) : '',
      scope: 'proyecto',
    });
  }
  return out;
}

/** Mensaje que se envía al modelo cuando el usuario escribe /nombre-de-skill. */
export function skillPrompt(skill: Skill, request: string): string {
  return `Sigue la skill "${skill.name}":\n\n${skill.body}\n\n---\nPetición: ${request || '(sin detalles adicionales: aplica la skill al proyecto actual)'}`;
}
