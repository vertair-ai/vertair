import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, GateError } from '../platform/api';
import { createWorkItem, FILES_LABEL, FILES_TEXT, linesOf, readNewWorkItemOffer, SERVICES_LABEL, SERVICES_TEXT, STORY_FIELDS, type NewStory, type NewWorkItemOffer, type NewWorkItemProject, type NewWorkItemRequest } from '../platform/newWorkItem';
import { newRequestId } from '../platform/prdRequests';
import { formatRoute, type Route } from '../route';
import { agentSentence, FEATURES_UNREAD_TEXT, FeatureOptions, useFeatureChoices } from '../components/ItemChange';
import { button } from '../components/WorkItemModal';
import { useSendFocus } from '../components/useSendFocus';

/** What the form says when no answer arrived to a Save. The id is kept, so Save again cannot create a second item. */
export const LOST =
  'No answer arrived, so the work item may or may not have been created. Save again: the same request is sent, and it does not create a second item.';

/** Where this browser keeps the project of its last accepted save in this form (Write a Story REQ-05). */
export const LAST_PROJECT_KEY = 'vertair.newWorkItem.project';

// The shared texts live in platform/newWorkItem.ts, so the item's editor can use them without importing this view.
export { FILES_LABEL, FILES_TEXT, SERVICES_LABEL, SERVICES_TEXT, STORY_FIELDS } from '../platform/newWorkItem';
export const NONE_TEXT = 'Write None in a story field that does not apply.';

/** Priority's choices, in the order of Core's list: 0 sorts last, 1 is the most urgent. */
const PRIORITIES: { value: number; label: string }[] = [
  { value: 0, label: 'None (sorted last)' },
  { value: 1, label: '1 (most urgent)' },
  { value: 2, label: '2' },
  { value: 3, label: '3' },
  { value: 4, label: '4 (least urgent)' },
];

const START_STATUS = 'proposed';
const STORY = 'story';
const EMPTY_STORY: NewStory = { behavior: '', acceptanceCriteria: '', constraints: '', edgeCases: '', outOfScope: '' };

const field = 'w-full min-w-0 rounded-control border border-border bg-surface-sunken px-2 py-1';

/** The project of this browser's last accepted save, or null. A browser that refuses storage does not stop the form. */
function storedProject(): string | null {
  try {
    return window.localStorage.getItem(LAST_PROJECT_KEY);
  } catch {
    return null;
  }
}

function storeProject(project: string): void {
  try {
    window.localStorage.setItem(LAST_PROJECT_KEY, project);
  } catch {
    // Storage is a convenience: the save stands without it.
  }
}

/** A project's start status: `proposed`, or the project's first status when it does not offer `proposed`. */
const startStatus = (p: NewWorkItemProject) => (p.statuses.includes(START_STATUS) ? START_STATUS : (p.statuses[0] ?? START_STATUS));

/** The words for a refusal: Core's `message` for a coded refusal, else this form's own text, as Core's bare `error` is no sentence for a person. */
function refusalOf(e: ApiError, what: string): string {
  if (typeof e.body.message === 'string') return e.body.message;
  return `Core refused to ${what} (status ${e.status}).`;
}

/** A labelled field, with an optional sentence that becomes the field's accessible description. */
function Field({ id, label, hint, children }: { id: string; label: ReactNode; hint?: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id}>{label}</label>
      {hint !== undefined && (
        <span id={`${id}-hint`} className="break-words text-[13px] text-muted-foreground">
          {hint}
        </span>
      )}
      {children}
    </div>
  );
}

/**
 * The form for a new work item (Write a Story REQ-04 to REQ-07): a story or a task, with its five story fields, status,
 * assignees, priority and the files and services it will change, and one Save. The request's id is chosen when the form
 * opens and kept until Core accepts the save, so a Save after a lost answer sends the same request and creates nothing new.
 * After success the project's task view opens with the new item in the modal.
 *
 * `project` is the project the view's address names, if any; `go` opens another view.
 */
export function NewWorkItemView({ project: addressed, go }: { project?: string; go: (next: Route) => void }) {
  const [offer, setOffer] = useState<NewWorkItemOffer | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Chosen once, when the form opens; never changed while it is open.
  const [id] = useState(newRequestId);
  const [stored] = useState(storedProject);
  const [chosenProject, setChosenProject] = useState<string | null>(null);
  const [chosenType, setChosenType] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [story, setStory] = useState<NewStory>(EMPTY_STORY);
  const [description, setDescription] = useState('');
  // null is the start value: `proposed` for the status, "Nobody" for each assignee.
  const [status, setStatus] = useState<string | null>(null);
  const [agent, setAgent] = useState<string | null>(null);
  const [person, setPerson] = useState<string | null>(null);
  const [priority, setPriority] = useState(0);
  // Features View REQ-03: null is "No feature", the default.
  const [feature, setFeature] = useState<string | null>(null);
  const [files, setFiles] = useState('');
  const [services, setServices] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // Set when Core answers ID_IN_USE after a lost answer: the item that may be this form's own.
  const [inUse, setInUse] = useState<{ project: string } | null>(null);
  // A ref as well as the state, so that a second submit before the re-render sends nothing.
  const busy = useRef(false);
  // Whether an answer to this form's id was ever lost: only then can an ID_IN_USE be this form's own item.
  const lostOnce = useRef(false);
  const live = useRef(true);
  const sendButton = useRef<HTMLButtonElement>(null);
  useSendFocus(notice, sending, sendButton);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  const ids = useId();

  useEffect(() => {
    readNewWorkItemOffer().then(
      (o) => live.current && setOffer(o),
      (e) => {
        if (!live.current || e instanceof GateError) return;
        setLoadError(e instanceof ApiError ? refusalOf(e, 'read what the form offers') : 'Core did not answer. Reload the page to try again.');
      },
    );
  }, []);

  const projects = offer?.projects ?? [];
  const find = (name: string | null | undefined) => (name == null ? undefined : projects.find((p) => p.project === name));
  // REQ-05: the person's choice, else the address's project, else the last accepted save's, else the first.
  const project = find(chosenProject) ?? find(addressed) ?? find(stored) ?? projects[0];
  const types = offer?.types ?? [];
  const type = chosenType !== null && types.includes(chosenType) ? chosenType : types.includes(STORY) ? STORY : (types[0] ?? STORY);
  const isStory = type === STORY;
  const statusShown = project === undefined ? START_STATUS : status !== null && project.statuses.includes(status) ? status : startStatus(project);
  const agentShown = project !== undefined && agent !== null && project.agents.includes(agent) ? agent : null;
  const personShown = project !== undefined && person !== null && project.people.includes(person) ? person : null;
  const refused = project?.reason ?? null;
  // The choices are read for a story only, and again for each project; an answer for an earlier project never shows.
  const featureChoices = useFeatureChoices(isStory && project !== undefined ? project.project : undefined);
  const featureShown = featureChoices.state === 'ok' && feature !== null && featureChoices.groups.some((g) => g.features.some((f) => f.id === feature)) ? feature : null;

  // REQ-06: every story field is asked for at every status, `proposed` included.
  const missing = [...(name.trim() === '' ? ['Name'] : []), ...(isStory ? STORY_FIELDS.filter((f) => story[f.key].trim() === '').map((f) => f.label) : [])];
  const sentence = agentSentence({ status: null, agent: null }, { status: statusShown, agent: agentShown });

  // A change of the project keeps every text, and sets a choice back to its start value when the new project does not offer it.
  const chooseProject = (next: string) => {
    const p = find(next);
    if (p === undefined) return;
    setChosenProject(next);
    // REQ-03: a change of project clears the chosen feature, and the new project's choices are read.
    if (next !== project?.project) setFeature(null);
    setStatus((s) => (s !== null && p.statuses.includes(s) ? s : null));
    setAgent((a) => (a !== null && p.agents.includes(a) ? a : null));
    setPerson((u) => (u !== null && p.people.includes(u) ? u : null));
  };

  const request = (p: NewWorkItemProject): NewWorkItemRequest => {
    const r: NewWorkItemRequest = { id, project: p.project, type, status: statusShown, name };
    if (description.trim() !== '') r.description = description;
    if (isStory) r.story = { ...story };
    // Only a chosen feature is sent, and only for a story.
    if (isStory && featureShown !== null) r.feature = featureShown;
    // Nobody is an absent key; the empty text would be a wrong form.
    if (agentShown !== null) r.assigneeAgentId = agentShown;
    if (personShown !== null) r.assigneeUser = personShown;
    if (priority !== 0) r.priority = priority;
    const writesFiles = linesOf(files);
    if (writesFiles.length > 0) r.writesFiles = writesFiles;
    const writesServices = linesOf(services);
    if (writesServices.length > 0) r.writesServices = writesServices;
    return r;
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy.current || project === undefined || refused !== null || missing.length > 0) return;
    busy.current = true;
    setSending(true);
    setNotice(null);
    setInUse(null);
    try {
      const item = await createWorkItem(request(project));
      if (!live.current) return;
      storeProject(project.project);
      go({ view: 'tasks', project: item.project, mine: false, item: item.id });
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      // A refusal shows Core's own words; every field and the id keep their values either way.
      if (err instanceof ApiError) {
        setNotice(refusalOf(err, 'save the work item'));
        if (err.body.error === 'ID_IN_USE' && lostOnce.current) setInUse({ project: project.project });
      } else {
        lostOnce.current = true;
        setNotice(LOST);
      }
    } finally {
      if (live.current) {
        busy.current = false;
        setSending(false);
      }
    }
  };

  const openItem = { view: 'tasks', project: inUse?.project, mine: false, item: id } satisfies Route;

  return (
    <div className="mx-auto w-full min-w-0 max-w-[40rem] px-4 py-6 md:px-6">
      <h1 className="score-subheading m-0 mb-4">New work item</h1>
      {loadError !== null && (
        <p role="alert" className="m-0 break-words rounded-control border border-destructive px-3 py-2 text-destructive">
          {loadError}
        </p>
      )}
      {offer === null && loadError === null && <p className="text-muted-foreground">Loading…</p>}
      {offer !== null && project === undefined && <p className="text-muted-foreground">There is no project to create a work item in.</p>}
      {offer !== null && project !== undefined && (
        <form aria-label="New work item" onSubmit={(e) => void submit(e)} className="flex min-w-0 flex-col gap-3">
          <Field id={`${ids}-project`} label="Project">
            <select id={`${ids}-project`} value={project.project} onChange={(e) => chooseProject(e.target.value)} className={field}>
              {projects.map((p) => (
                <option key={p.project} value={p.project}>
                  {p.project}
                </option>
              ))}
            </select>
          </Field>
          {refused !== null && (
            <p role="alert" data-field="reason" className="m-0 break-words rounded-control border border-caution px-3 py-2">
              A work item cannot be created in {project.project}: {refused.message}
            </p>
          )}
          <Field id={`${ids}-type`} label="Type">
            <select id={`${ids}-type`} value={type} onChange={(e) => setChosenType(e.target.value)} className={field}>
              {types.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </Field>
          {isStory && (
            <Field id={`${ids}-feature`} label="Feature">
              <select
                id={`${ids}-feature`}
                value={featureShown ?? ''}
                onChange={(e) => setFeature(e.target.value === '' ? null : e.target.value)}
                aria-describedby={featureChoices.state === 'failed' ? `${ids}-feature-unread` : undefined}
                className={field}
              >
                <FeatureOptions choices={featureChoices} />
              </select>
              {featureChoices.state === 'failed' && (
                <span id={`${ids}-feature-unread`} data-field="features-unread" className="break-words text-[13px] text-muted-foreground">
                  {FEATURES_UNREAD_TEXT}
                </span>
              )}
            </Field>
          )}
          <Field id={`${ids}-name`} label="Name">
            <input id={`${ids}-name`} value={name} onChange={(e) => setName(e.target.value)} aria-required="true" className={field} />
          </Field>
          {isStory &&
            STORY_FIELDS.map((f) => (
              <Field key={f.key} id={`${ids}-${f.key}`} label={f.label}>
                <textarea
                  id={`${ids}-${f.key}`}
                  value={story[f.key]}
                  onChange={(e) => setStory((s) => ({ ...s, [f.key]: e.target.value }))}
                  rows={3}
                  aria-required="true"
                  className={field}
                />
              </Field>
            ))}
          <Field id={`${ids}-description`} label={isStory ? 'Description' : 'Description (the agent reads its instructions here)'}>
            <textarea id={`${ids}-description`} value={description} onChange={(e) => setDescription(e.target.value)} rows={isStory ? 3 : 6} className={field} />
          </Field>
          <Field id={`${ids}-status`} label="Status">
            <select id={`${ids}-status`} value={statusShown} onChange={(e) => setStatus(e.target.value)} className={field}>
              {project.statuses.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </Field>
          <Field id={`${ids}-agent`} label="Agent">
            <select id={`${ids}-agent`} value={agentShown ?? ''} onChange={(e) => setAgent(e.target.value === '' ? null : e.target.value)} className={field}>
              <option value="">Nobody</option>
              {project.agents.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </Field>
          <Field id={`${ids}-person`} label="Person">
            <select id={`${ids}-person`} value={personShown ?? ''} onChange={(e) => setPerson(e.target.value === '' ? null : e.target.value)} className={field}>
              <option value="">Nobody</option>
              {project.people.map((u) => (
                <option key={u} value={u}>
                  {u}
                </option>
              ))}
            </select>
          </Field>
          <Field id={`${ids}-priority`} label="Priority">
            <select id={`${ids}-priority`} value={priority} onChange={(e) => setPriority(Number(e.target.value))} className={field}>
              {PRIORITIES.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
          </Field>
          <Field id={`${ids}-files`} label={FILES_LABEL} hint={FILES_TEXT}>
            <textarea id={`${ids}-files`} value={files} onChange={(e) => setFiles(e.target.value)} rows={3} aria-describedby={`${ids}-files-hint`} className={field} />
          </Field>
          <Field id={`${ids}-services`} label={SERVICES_LABEL} hint={SERVICES_TEXT}>
            <textarea id={`${ids}-services`} value={services} onChange={(e) => setServices(e.target.value)} rows={2} aria-describedby={`${ids}-services-hint`} className={field} />
          </Field>
          {sentence !== null && (
            <p data-sentence className="m-0 break-words text-[13px] text-muted-foreground">
              {sentence}
            </p>
          )}
          {missing.length > 0 && (
            <p id={`${ids}-missing`} data-field="missing" className="m-0 break-words text-[13px] text-muted-foreground">
              Still blank: {missing.join(', ')}.{isStory ? ` ${NONE_TEXT}` : ''}
            </p>
          )}
          <div>
            <button
              ref={sendButton}
              type="submit"
              disabled={sending || refused !== null || missing.length > 0}
              aria-describedby={missing.length > 0 ? `${ids}-missing` : undefined}
              className={button}
            >
              Save
            </button>
          </div>
          {notice !== null && (
            <p role="alert" data-field="notice" className="m-0 break-words text-[13px] text-destructive">
              {notice}
              {inUse !== null && (
                <>
                  {' '}
                  <a
                    href={formatRoute(openItem)}
                    onClick={(e) => {
                      e.preventDefault();
                      go(openItem);
                    }}
                    className="underline"
                  >
                    Open the work item with this id
                  </a>
                </>
              )}
            </p>
          )}
        </form>
      )}
    </div>
  );
}
