import type { SkillLoadProblem } from "./types";

/**
 * AI apps such as Claude can load the team's skills through the Baalda connector
 * (docs/SKILLS.md §3.5). What to say on a skill's page when one can't, or may
 * not; null when there is nothing to say, an older server or a reason this
 * version doesn't know included.
 */
const WORDS: Record<SkillLoadProblem, string> = {
  too_many_files: "AI apps can't load this skill from the web: it has too many files.",
  too_large: "AI apps can't load this skill from the web: it is too big.",
  skill_md_too_large: "AI apps can't load this skill from the web: its SKILL.md is too long.",
  unclear_header: "AI apps can't load this skill from the web: they can't read the top part of its SKILL.md.",
  reserved_name: "AI apps can't load this skill from the web: Claude keeps this name for itself.",
  list_full: "AI apps can't load this skill from the web: they take only so many skills, and your team has more.",
  file_names: "Claude may not load this skill from the web: some file names have spaces or special letters.",
  file_types: "Claude may not load this skill from the web: some of its files are a type Claude doesn't take.",
  header_values: "Some AI apps may not load this skill from the web: the extra details at the top of its SKILL.md should be plain text.",
};

export function loadProblemText(problem: SkillLoadProblem | null | undefined): string | null {
  return problem && Object.prototype.hasOwnProperty.call(WORDS, problem) ? WORDS[problem] : null;
}
