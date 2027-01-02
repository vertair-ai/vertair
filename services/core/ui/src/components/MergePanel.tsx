import { useRef, useState } from 'react';
import type { MergeResult, UnmergedDocument } from '../platform/library';
import { useSendFocus } from './useSendFocus';

export interface RepoMergeState {
  busy: boolean;
  outcome: MergeResult | null;
}

/**
 * Merge to main, a visible act separate from Save (UI Core Views REQ-12): per repository, how many paths
 * differ between the working tree and main, the button, and a refusal's error with its paths when it has them.
 * Under the button stands the list of the documents that the merge takes (Document UI Improvement REQ-19); an "added" or
 * "changed" one opens through `onOpen`, a "removed" one is plain text. With no listing read the count is "?" and no list shows.
 */
export function MergePanel({
  repos,
  states,
  onMerge,
  onOpen,
  unsaved = false,
}: {
  repos: { repo: string; unmerged?: number; unmergedDocuments?: UnmergedDocument[] }[];
  states: Record<string, RepoMergeState | undefined>;
  onMerge: (repo: string) => void;
  /** Opens a document of the list by its ref, as any other way of opening does, with the question about unsaved changes. */
  onOpen?: (ref: string) => void;
  /** True while the open document has unsaved changes, which no merge takes. */
  unsaved?: boolean;
}) {
  // The repository whose button the person pressed last, and that button. The focus goes back only to it, once its own
  // request has ended, so a request of another repository never moves the focus.
  const [pressed, setPressed] = useState<string | null>(null);
  const pressedButton = useRef<HTMLButtonElement | null>(null);
  useSendFocus(pressed, pressed !== null && states[pressed]?.busy === true, pressedButton);
  return (
    <section aria-label="Merge to main" className="border-b border-border px-4 py-3">
      {repos.map(({ repo, unmerged, unmergedDocuments }) => {
        const state = states[repo];
        const outcome = state?.outcome ?? null;
        // The answer "Nothing to merge." of a merge already says what the empty list would say.
        const saidNothing = outcome !== null && outcome.ok && outcome.result !== 'merged';
        const prefix = `git/${repo}/`;
        return (
          <div key={repo} className="mb-2 min-w-0 last:mb-0">
            <div className="flex items-center gap-2">
              <span className="score-ui min-w-0 flex-1 truncate" aria-label={`${repo} unmerged`}>
                {repo}: <span data-field="unmerged">{unmerged ?? '?'}</span> unmerged
              </span>
              <button
                ref={repo === pressed ? pressedButton : undefined}
                type="button"
                aria-label={`Merge ${repo} to main`}
                disabled={state?.busy === true}
                onClick={() => {
                  setPressed(repo);
                  onMerge(repo);
                }}
                className="score-ui cursor-pointer rounded-control border border-primary bg-primary px-2 py-0.5 text-primary-foreground disabled:opacity-50"
              >
                Merge to main
              </button>
            </div>
            {outcome !== null && outcome.ok && (
              <p role="status" className="m-0 mt-1 text-[13px] text-muted-foreground">
                {outcome.result === 'merged' ? 'Merged to main.' : 'Nothing to merge.'}
              </p>
            )}
            {unmerged !== undefined && unmergedDocuments !== undefined && (
              <div className="mt-1 min-w-0 text-[13px] text-muted-foreground">
                {unmergedDocuments.length === 0 ? (
                  !saidNothing && <p className="m-0">Nothing to merge.</p>
                ) : (
                  <>
                    <p className="m-0">The merge takes everything that anyone has saved up to that moment.</p>
                    <ul aria-label={`Documents that ${repo} will merge`} className="m-0 mt-1 max-h-[240px] list-none overflow-y-auto p-0">
                      {unmergedDocuments.map(({ path, change }) => {
                        const shown = path.startsWith(prefix) ? path.slice(prefix.length) : path;
                        const label = (
                          <>
                            <span className="text-foreground">{change}</span> <span className="[overflow-wrap:anywhere]">{shown}</span>
                          </>
                        );
                        return (
                          <li key={path} className="min-w-0 py-0.5">
                            {change === 'removed' ? (
                              <span>{label}</span>
                            ) : (
                              <button
                                type="button"
                                aria-label={`${change} ${shown}`}
                                onClick={() => onOpen?.(path)}
                                className="cursor-pointer border-0 bg-transparent p-0 text-left text-primary underline [overflow-wrap:anywhere]"
                              >
                                {label}
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
                {unsaved && <p className="m-0 mt-1">Your unsaved changes are not included.</p>}
              </div>
            )}
            {outcome !== null && !outcome.ok && (
              <div role="alert" className="mt-1 text-[13px] text-destructive">
                <p className="m-0">{outcome.error}</p>
                {outcome.paths.length > 0 && (
                  <ul aria-label="Conflicting paths" className="m-0 pl-4">
                    {outcome.paths.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}
