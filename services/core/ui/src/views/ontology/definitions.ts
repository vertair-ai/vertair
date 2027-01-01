// The definitions the Ontology page's lookup shows (Ontology View REQ-06, REQ-08): the work item types, the statuses and
// the document types by name, and the classes, properties and workflow steps that the built-in profile gives no comment,
// by their full IRI.
//
// These definitions are text for a person to read. No code decides anything from them: a type, a status or a term means
// what Core and the profile make of it, and these sentences only say it in plain words. The texts exist in this file only.

export interface Definition {
  name: string;
  definition: string;
}

export interface WorkItemTypeDefinition extends Definition {
  /** The line from "Not the same as", when the type has one. */
  notSameAs?: string;
}

const AIG = 'urn:vertair:ontology:';
const DCTERMS = 'http://purl.org/dc/terms/';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';

export const WORK_ITEM_TYPES: WorkItemTypeDefinition[] = [
  { name: 'story', definition: 'A piece of work described by what a user needs and how to tell that it is met. Vertair splits it into subtasks.', notSameAs: 'A task has no story fields.' },
  { name: 'task', definition: 'One piece of work with a clear end, for an agent or a person.', notSameAs: 'A story states a user\'s need and is split up.' },
  { name: 'subtask', definition: 'A piece of work that is part of a larger work item, usually a story.', notSameAs: 'A task can stand alone.' },
  { name: 'bug', definition: "Code that doesn't work as intended.", notSameAs: 'An improvement: the code does what it should, but it is poorly designed.' },
  { name: 'improvement', definition: 'A change to something that works as intended but is poorly designed, or costs too much to keep.', notSameAs: 'A bug: the code does not do what it should.' },
  { name: 'decision', definition: 'A question that a person answers. No agent works on it.', notSameAs: 'An approval asks for a yes to a finished document or result.' },
  { name: 'approval', definition: 'A request to one person to approve something or send it back.', notSameAs: 'A decision asks a person to choose an answer.' },
  { name: 'release', definition: "A version of the product that waits for a person's approval before it goes live." },
];

export const STATUSES: Definition[] = [
  { name: 'proposed', definition: 'Suggested, and not yet released for work. No agent starts on it.' },
  { name: 'ready', definition: 'Released for work. If an agent is assigned, Vertair starts it when nothing holds the item.' },
  { name: 'waiting-on-dependency', definition: 'Waits for another work item to finish first. No agent starts on it.' },
  { name: 'assigned', definition: 'Has an owner, but work has not started.' },
  { name: 'in-progress', definition: 'Work has started.' },
  { name: 'needs-clarification', definition: 'Work has stopped until a person answers a question or gives missing input.' },
  { name: 'in-review', definition: "The work is finished and waits for a check or a person's acceptance." },
  { name: 'done', definition: 'Finished.' },
  { name: 'cancelled', definition: 'Stopped on purpose. It will not be finished.' },
  { name: 'failed', definition: 'The attempt ended with an error and did not finish the work.' },
];

export const DOCUMENT_TYPES: Definition[] = [
  { name: 'Major-version PRD', definition: 'States what a product or a large change must achieve, for whom, and how success is judged.' },
  { name: 'Release Brief', definition: 'States what one smaller release contains. It does not repeat the PRD.' },
  { name: 'Feature Specification', definition: 'States what one feature must do, with a test for each requirement.' },
  { name: 'Build Brief', definition: 'Divides approved work into parts and says in which order to build them.' },
  { name: 'Test Plan', definition: 'Lists the tests that show that a version works.' },
  { name: 'Squash list', definition: 'Lists the open bugs that one version takes on.' },
  { name: 'Shovel Ready Audit', definition: 'Records the checks that decide whether the documents are clear enough to build from.' },
  { name: 'Doc-vs-Code Audit', definition: 'Records where the built code and its documents differ.' },
  { name: 'Decision Record', definition: 'Records a question, its options, the answer and the reason.' },
  { name: 'Research', definition: 'Records what was found out about a question, without a promise to build anything.' },
  { name: 'Parked Item', definition: 'Describes an idea that is kept for later.' },
  { name: 'Release Notes', definition: 'Tell what changed in a released version.' },
  { name: 'Post-mortem', definition: 'Looks back at finished work and says what to do differently.' },
  { name: 'Design System', definition: 'Sets how the product looks and reads: colours, type, logo and words.' },
];

/** Classes, properties and workflow steps the profile gives no comment, by full IRI. */
export const TERM_DEFINITIONS: Record<string, string> = {
  // Workflow steps: the profile gives each a name but no comment.
  [`${AIG}lifecycleStep1`]: 'A person names what to build, in a short text or by picking an entry of the roadmap.',
  [`${AIG}lifecycleStep2`]: "The product's goals, limits and acceptance criteria are written down.",
  [`${AIG}lifecycleStep4`]: 'Each feature gets a specification with testable requirements.',
  [`${AIG}lifecycleStep6`]: 'The documents are checked again and again until nothing in them would stop a builder.',
  [`${AIG}lifecycleStep7`]: 'The approved features are divided into pieces of work that can be built, in order.',
  // Classes.
  [`${AIG}Category`]: 'Says how a statement came to be in the graph: derived, asserted or promoted.',
  [`${SKOS}Concept`]: 'One entry of a fixed list of terms, such as one document type.',
  [`${SKOS}ConceptScheme`]: 'A fixed list of terms, such as the list of document types.',
  // Properties.
  [`${AIG}supersededBy`]: 'The newer one that replaces this one.',
  [`${AIG}sourceReference`]: 'Where this statement came from.',
  [`${AIG}lineStart`]: 'The first line of the source text.',
  [`${AIG}lineEnd`]: 'The last line of the source text.',
  [`${AIG}code`]: 'The short name of the kind of problem that a diagnostic reports.',
  [`${AIG}shape`]: 'The rule set that the reported data did not meet.',
  [`${AIG}constraint`]: 'The single rule that the reported data broke.',
  [`${AIG}path`]: 'The property on which the problem was found.',
  [`${AIG}value`]: 'The value that caused the problem.',
  [`${AIG}message`]: 'The text that explains the problem.',
  [`${AIG}implementedBy`]: 'The work item that carries out this requirement.',
  [`${AIG}commentOn`]: 'The work item that this comment belongs to.',
  [`${AIG}producedBy`]: 'The work item that produced this result.',
  [`${AIG}promotedAt`]: 'When a person promoted the claim to a fact.',
  [`${DCTERMS}references`]: 'Another document that this one refers to.',
  [`${DCTERMS}replaces`]: 'An older one that this one replaces.',
  [`${DCTERMS}identifier`]: 'The name or number that identifies something.',
  [`${DCTERMS}title`]: 'The title.',
  [`${DCTERMS}type`]: "The kind of thing this is, such as a document's type.",
  [`${SKOS}prefLabel`]: 'The name to show for a term.',
  [`${SKOS}inScheme`]: 'The list that a term belongs to.',
};
