import { findRepository } from '../relayout-git';
import { findPreviousRun, previousRunMessage } from '../relayout-journal';

/**
 * What to do about a docs relayout that's still going, or that stopped halfway.
 * Until it's settled, files may be in neither place, so there's nothing sound to
 * plan from.
 */
export async function unfinishedRelayout(
  root: string,
): Promise<string | undefined> {
  const repository = await findRepository(root);
  const previous =
    repository && (await findPreviousRun(repository.gitDirectory));
  return previous && previousRunMessage(previous);
}
