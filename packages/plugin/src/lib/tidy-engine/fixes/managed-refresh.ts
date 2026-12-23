import { posix } from 'node:path';
import { readArtifactRegistry } from '../../managed-artifacts';
import {
  applyManagedSkillTemplates,
  loadManagedSkillTemplates,
} from '../../managed-skills';
import type { TidyFix } from '../types';

/**
 * Writes the installed plugin's version of a managed skill that nobody has
 * edited. Skills are the only managed files that health reports as outdated.
 */
export const managedRefresh: TidyFix = {
  id: 'managed-refresh',
  group: 'managed',
  codes: ['managed-skill-outdated'],
  headline: (count) => `${count} skills are behind the installed plugin`,
  plan({ fingerprint }, context) {
    const name = fingerprint?.split(':').at(-1);
    const template = loadManagedSkillTemplates().find(
      (candidate) => candidate.name === name,
    );
    if (!template) return;
    const directory = `.agents/skills/${name}`;
    const artifact = readArtifactRegistry(context.tree).artifacts.find(
      ({ target }) => target === directory,
    );
    // Without a registry entry, the skill predates the registry. Moving it over
    // is a migration, which is workspace-init's job.
    if (!artifact?.files) return;
    const listed = new Set(artifact.files);
    const wanted = Object.keys(template.files);
    const inTheWay = wanted.filter(
      (file) =>
        !listed.has(file) && context.tree.exists(`${directory}/${file}`),
    );
    const dropped = artifact.files.filter((file) => !wanted.includes(file));
    const [blocker] = [...inTheWay, ...dropped];
    const summary = `${directory} is behind the installed plugin`;
    if (blocker)
      return {
        safe: false,
        summary,
        next: `The new version ${inTheWay.length ? 'would overwrite' : 'no longer has'} ${posix.join(directory, blocker)}. Move or delete that file yourself, then run workspace-init.`,
        command: `${context.nx} g @megamono/plugin:workspace-init --dry-run`,
      };
    return {
      safe: true,
      summary,
      apply: (tree) => {
        applyManagedSkillTemplates(tree, [template]);
      },
    };
  },
};
