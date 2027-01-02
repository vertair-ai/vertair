import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiError, GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { newRequestId, proposedFolder, readPrdRequestProjects, requestPrd, type PrdRequestProject } from '../platform/prdRequests';
import type { Route } from '../route';
import { button } from '../components/WorkItemModal';
import { useSendFocus } from '../components/useSendFocus';

type NewPrdRoute = Extract<Route, { view: 'new-prd' }>;

/** What the form says when no answer arrived to a Save. The id is kept, so Save again cannot make a second request. */
export const LOST =
  'No answer arrived, so the request may or may not have been made. Save again: the same request is sent, and it does not make a second one.';

const field = 'w-full min-w-0 rounded-control border border-border bg-surface-sunken px-2 py-1';

/**
 * The New PRD form (New PRD REQ-03, and REQ-06 of the shared library): Project, Title, Folder and Brief, and one Save. With
 * one project Project is the one select of before. With several, the person chooses one or more and says which one is first;
 * the first one chosen is first until they change it. Folder follows the title with the proposal of the first project until
 * the person edits it. Only the first project's reason stops the request. The request's id is chosen when the form opens and
 * kept until Core accepts the request, so a Save after a lost answer sends the same request again and creates nothing new;
 * the list of projects and its order are part of that request, as every other field is. After success the first project's
 * task view opens with the drafting task in the modal.
 */
export function NewPrdView({ route, go }: { route: NewPrdRoute; go: (next: Route) => void }) {
  const [projects, setProjects] = useState<PrdRequestProject[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Chosen once, when the form opens; never changed while it is open.
  const [id] = useState(newRequestId);
  // The projects the person chose, in the order they chose them; null until they choose, which keeps the opening choice.
  const [picked, setPicked] = useState<string[] | null>(null);
  // The project the person named first; null until they do, which makes the first one chosen first.
  const [namedFirst, setNamedFirst] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  // The person's own folder, once they edit the field; until then the field shows the proposal.
  const [ownFolder, setOwnFolder] = useState<string | null>(null);
  const [brief, setBrief] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // A ref as well as the state, so that a second submit before the re-render sends nothing.
  const busy = useRef(false);
  const live = useRef(true);
  const sendButton = useRef<HTMLButtonElement>(null);
  useSendFocus(notice, sending, sendButton);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  const ids = useId();

  useEffect(() => {
    readPrdRequestProjects().then(
      (list) => live.current && setProjects(list),
      (e) => live.current && !(e instanceof GateError) && setLoadError(refusalText(e)),
    );
  }, []);

  const several = (projects?.length ?? 0) > 1;
  // The opening choice is the route's project when Core knows it, else the first project, as before.
  const opening = projects?.find((p) => p.project === route.project) ?? projects?.[0];
  const chosen = picked ?? (opening === undefined ? [] : [opening.project]);
  const firstName = namedFirst !== null && chosen.includes(namedFirst) ? namedFirst : chosen[0];
  // The request's order: the first project, then the others in the order they were chosen.
  const ordered = firstName === undefined ? [] : [firstName, ...chosen.filter((n) => n !== firstName)];
  const project = projects?.find((p) => p.project === firstName);
  const proposal = project?.folder == null ? '' : proposedFolder(project.folder, title);
  const folder = ownFolder ?? proposal;
  const refused = project?.reason ?? null;
  const blank = [title, folder, brief].some((v) => v.trim() === '');

  const toggle = (name: string, on: boolean) =>
    setPicked(on ? (chosen.includes(name) ? chosen : [...chosen, name]) : chosen.filter((n) => n !== name));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy.current || project === undefined || refused !== null || blank) return;
    busy.current = true;
    setSending(true);
    setNotice(null);
    try {
      const answer = await requestPrd({ id, projects: ordered, title, folder, brief });
      if (!live.current) return;
      go({ view: 'tasks', project: project.project, mine: false, item: answer.draftingTask });
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      // A refusal shows Core's own words; every field keeps its text either way.
      setNotice(err instanceof ApiError ? refusalText(err) : LOST);
    } finally {
      if (live.current) {
        busy.current = false;
        setSending(false);
      }
    }
  };

  return (
    <div className="mx-auto w-full min-w-0 max-w-[40rem] px-4 py-6 md:px-6">
      <h1 className="score-subheading m-0 mb-4">New PRD</h1>
      {loadError !== null && (
        <p role="alert" className="m-0 break-words rounded-control border border-destructive px-3 py-2 text-destructive">
          {loadError}
        </p>
      )}
      {projects === null && loadError === null && <p className="text-muted-foreground">Loading…</p>}
      {projects !== null && projects.length === 0 && <p className="text-muted-foreground">There is no project to request a PRD for.</p>}
      {projects !== null && opening !== undefined && (
        <form aria-label="New PRD" onSubmit={(e) => void submit(e)} className="flex min-w-0 flex-col gap-3">
          {several ? (
            <>
              <fieldset className="m-0 flex min-w-0 flex-col gap-1 border-0 p-0">
                <legend className="mb-1 p-0">Projects</legend>
                {projects.map((p) => (
                  // A whole row is the touch target, tall enough for a finger on a phone.
                  <label key={p.project} className="flex min-h-11 min-w-0 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={chosen.includes(p.project)}
                      onChange={(e) => toggle(p.project, e.target.checked)}
                      className="h-5 w-5 shrink-0"
                    />
                    <span className="min-w-0 break-words">{p.project}</span>
                  </label>
                ))}
              </fieldset>
              {chosen.length > 1 && firstName !== undefined && (
                <label className="flex min-w-0 flex-col gap-1">
                  First project
                  <select value={firstName} onChange={(e) => setNamedFirst(e.target.value)} className={field}>
                    {chosen.map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </>
          ) : (
            <label className="flex min-w-0 flex-col gap-1">
              Project
              <select value={firstName} onChange={(e) => setPicked([e.target.value])} className={field}>
                {projects.map((p) => (
                  <option key={p.project} value={p.project}>
                    {p.project}
                  </option>
                ))}
              </select>
            </label>
          )}
          {project !== undefined && refused !== null && (
            <p role="alert" data-field="reason" className="m-0 break-words rounded-control border border-caution px-3 py-2">
              A PRD cannot be requested for {project.project}: {refused.message}
            </p>
          )}
          <label className="flex min-w-0 flex-col gap-1">
            Title
            <input value={title} onChange={(e) => setTitle(e.target.value)} className={field} />
          </label>
          <label className="flex min-w-0 flex-col gap-1">
            Folder
            <input
              value={folder}
              onChange={(e) => setOwnFolder(e.target.value)}
              aria-describedby={project !== undefined && project.folder === null ? `${ids}-folder` : undefined}
              className={field}
            />
          </label>
          {project !== undefined && project.folder === null && (
            <p id={`${ids}-folder`} data-field="no-repository" className="m-0 break-words text-[13px] text-muted-foreground">
              {project.project} is not connected to a library. Name a folder in a library repository: its name, a slash, and the path
              inside it.
            </p>
          )}
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${ids}-brief-field`}>Brief</label>
            {/* Beside the field, outside its label, so the field's name stays "Brief" and the sentence is its description. */}
            <span id={`${ids}-brief`} className="text-[13px] text-muted-foreground">
              Write what the PRD should cover, in your own words.
            </span>
            <textarea
              id={`${ids}-brief-field`}
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
              rows={8}
              aria-describedby={`${ids}-brief`}
              className={field}
            />
          </div>
          {refused === null && (
            <div>
              <button ref={sendButton} type="submit" disabled={sending || blank || project === undefined} className={button}>
                Save
              </button>
            </div>
          )}
          {notice !== null && (
            <p role="alert" data-field="notice" className="m-0 break-words text-[13px] text-destructive">
              {notice}
            </p>
          )}
        </form>
      )}
    </div>
  );
}
