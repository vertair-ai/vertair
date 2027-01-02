import type { WorkItemMoves } from '../../platform/moves';

/**
 * A full answer of `GET /api/work-item-moves` (work-item paths REQ-12): the output of
 * `services/core/workitems/move_paths.py` `drawing()` at Source 24591ea, with every row, start, path and group.
 * The texts of the paths, moves, events and groups live here and in Core, never in the view.
 */
export const MOVES: WorkItemMoves = {
  "kinds": [
    {
      "id": "story",
      "name": "Stories"
    },
    {
      "id": "part",
      "name": "Parts of a story"
    },
    {
      "id": "task",
      "name": "Tasks and bugs"
    },
    {
      "id": "release",
      "name": "Releases"
    },
    {
      "id": "decision",
      "name": "Decisions"
    },
    {
      "id": "approval",
      "name": "Approvals"
    }
  ],
  "moves": [
    {
      "id": "hand-task",
      "kinds": [
        "task"
      ],
      "from": "any status",
      "to": "any status",
      "maker": "A person",
      "sentence": "A person can set any status of a task or a bug by hand.",
      "conditions": {
        "task": [
          "Another item that blocks this one is not done yet.",
          "An audit pass needs a recorded verdict. An audit needs a pass."
        ]
      },
      "full_sentence": "A person moves a task or a bug from any status to any status. A person can set any status of a task or a bug by hand."
    },
    {
      "id": "hand-part",
      "kinds": [
        "part"
      ],
      "from": "any status",
      "to": "any status",
      "maker": "A person",
      "sentence": "A person can set any status of a part of a story by hand.",
      "conditions": {
        "part": [
          "Another item that blocks this one is not done yet.",
          "An audit pass needs a recorded verdict. An audit needs a pass."
        ]
      },
      "full_sentence": "A person moves a part of a story from any status to any status. A person can set any status of a part of a story by hand."
    },
    {
      "id": "hand-story",
      "kinds": [
        "story"
      ],
      "from": "any status",
      "to": "any status",
      "maker": "A person",
      "sentence": "A person can set any status of a story by hand. Only the administration form and the outside interface offer \"done\".",
      "conditions": {
        "story": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope.",
          "Another item that blocks this one is not done yet.",
          "A delivered story is done only when a person accepts it.",
          "An audit pass needs a recorded verdict. An audit needs a pass."
        ]
      },
      "full_sentence": "A person moves a story from any status to any status. A person can set any status of a story by hand. Only the administration form and the outside interface offer \"done\"."
    },
    {
      "id": "hand-release",
      "kinds": [
        "release"
      ],
      "from": "any status",
      "to": "any status",
      "maker": "A person",
      "sentence": "A person can set the status of a release by hand, but only in the administration form or through the outside interface.",
      "conditions": {
        "release": [
          "A release is done only by its approval. A merged release keeps its status.",
          "Another item that blocks this one is not done yet."
        ]
      },
      "full_sentence": "A person moves a release from any status to any status. A person can set the status of a release by hand, but only in the administration form or through the outside interface."
    },
    {
      "id": "hand-decision",
      "kinds": [
        "decision"
      ],
      "from": "any status",
      "to": "any status",
      "maker": "A person",
      "sentence": "A person can set the status of a decision by hand. While the decision is open, only the administration form and the outside interface offer this, and the outside interface cannot close the decision.",
      "conditions": {
        "decision": [
          "Another item that blocks this one is not done yet.",
          "A decision that went back to the one who asked cannot be closed. Vertair itself closes a decision only when it stores the record of the answer."
        ]
      },
      "full_sentence": "A person moves a decision from any status to any status. A person can set the status of a decision by hand. While the decision is open, only the administration form and the outside interface offer this, and the outside interface cannot close the decision."
    },
    {
      "id": "story-accepted",
      "kinds": [
        "story"
      ],
      "from": "\"in-review\"",
      "to": "\"done\"",
      "maker": "A person",
      "sentence": "A person accepts every criterion of the story.",
      "conditions": {
        "story": [
          "The story, its check or Beta changed while the person read, or a criterion has no decision."
        ]
      },
      "full_sentence": "A person moves a story from \"in-review\" to \"done\". A person accepts every criterion of the story."
    },
    {
      "id": "story-rejected",
      "kinds": [
        "story"
      ],
      "from": "\"in-review\"",
      "to": "\"in-progress\"",
      "maker": "A person",
      "sentence": "A person rejects a criterion, and the story goes back to work.",
      "conditions": {
        "story": [
          "The story, its check or Beta changed while the person read, or a criterion has no decision."
        ]
      },
      "full_sentence": "A person moves a story from \"in-review\" to \"in-progress\". A person rejects a criterion, and the story goes back to work."
    },
    {
      "id": "release-requested",
      "kinds": [
        "release"
      ],
      "from": "\"proposed\"",
      "to": "\"in-progress\"",
      "maker": "A person",
      "sentence": "A person requests the release.",
      "conditions": {
        "release": []
      },
      "full_sentence": "A person moves a release from \"proposed\" to \"in-progress\". A person requests the release."
    },
    {
      "id": "release-cancelled",
      "kinds": [
        "release"
      ],
      "from": "any status",
      "to": "\"cancelled\"",
      "maker": "A person",
      "sentence": "A person cancels the release before it is merged.",
      "conditions": {
        "release": [
          "A release is done only by its approval. A merged release keeps its status."
        ]
      },
      "full_sentence": "A person moves a release from any status to \"cancelled\". A person cancels the release before it is merged."
    },
    {
      "id": "release-approved",
      "kinds": [
        "release"
      ],
      "from": "\"in-review\"",
      "to": "\"done\"",
      "maker": "A person",
      "sentence": "A person approves the release candidate.",
      "conditions": {
        "release": [
          "The candidate changed, its check is not finished, or a check is missing."
        ]
      },
      "full_sentence": "A person moves a release from \"in-review\" to \"done\". A person approves the release candidate."
    },
    {
      "id": "decision-marked-done",
      "kinds": [
        "decision"
      ],
      "from": "any open status",
      "to": "\"done\"",
      "maker": "A person",
      "sentence": "The person who answered marks the decision done.",
      "conditions": {
        "decision": [
          "The decision has no answer yet.",
          "A decision that went back to the one who asked cannot be closed. Vertair itself closes a decision only when it stores the record of the answer."
        ]
      },
      "full_sentence": "A person moves a decision from any open status to \"done\". The person who answered marks the decision done."
    },
    {
      "id": "approval-given",
      "kinds": [
        "approval"
      ],
      "from": "\"ready\"",
      "to": "\"done\"",
      "maker": "A person",
      "sentence": "The person approves the document.",
      "conditions": {
        "approval": [
          "Only the person who was asked can answer."
        ]
      },
      "full_sentence": "A person moves an approval from \"ready\" to \"done\". The person approves the document."
    },
    {
      "id": "approval-sent-back",
      "kinds": [
        "approval"
      ],
      "from": "\"ready\"",
      "to": "\"cancelled\"",
      "maker": "A person",
      "sentence": "The person sends the document back.",
      "conditions": {
        "approval": [
          "Only the person who was asked can answer."
        ]
      },
      "full_sentence": "A person moves an approval from \"ready\" to \"cancelled\". The person sends the document back."
    },
    {
      "id": "work-resumed",
      "kinds": [
        "story",
        "part",
        "task"
      ],
      "from": "any status",
      "to": "\"ready\"",
      "maker": "A person",
      "sentence": "A person resumes work that Vertair stopped.",
      "conditions": {
        "story": [
          "The item is not stopped for a person, or a story check stopped it.",
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope.",
          "Another item that blocks this one is not done yet."
        ],
        "part": [
          "The item is not stopped for a person, or a story check stopped it.",
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope.",
          "Another item that blocks this one is not done yet."
        ],
        "task": [
          "The item is not stopped for a person, or a story check stopped it.",
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope.",
          "Another item that blocks this one is not done yet."
        ]
      },
      "full_sentence": "A person moves a story, a part of a story, a task or a bug from any status to \"ready\". A person resumes work that Vertair stopped."
    },
    {
      "id": "check-run-again",
      "kinds": [
        "story"
      ],
      "from": "\"done\" or \"cancelled\" or \"failed\"",
      "to": "\"ready\"",
      "maker": "A person",
      "sentence": "A person runs the check of a release again after it ended without a verdict.",
      "conditions": {
        "story": [
          "The check still runs, or it has a verdict.",
          "Another item that blocks this one is not done yet."
        ]
      },
      "full_sentence": "A person moves a story from \"done\" or \"cancelled\" or \"failed\" to \"ready\". A person runs the check of a release again after it ended without a verdict."
    },
    {
      "id": "draft-sent-back",
      "kinds": [
        "task"
      ],
      "from": "\"done\" or \"needs-clarification\" or \"failed\" or \"cancelled\"",
      "to": "\"ready\"",
      "maker": "A person",
      "sentence": "A person sends a draft back, and the agent that wrote it works on it again.",
      "conditions": {
        "task": [
          "Another item that blocks this one is not done yet."
        ]
      },
      "full_sentence": "A person moves a task or a bug from \"done\" or \"needs-clarification\" or \"failed\" or \"cancelled\" to \"ready\". A person sends a draft back, and the agent that wrote it works on it again."
    },
    {
      "id": "draft-answered",
      "kinds": [
        "task"
      ],
      "from": "any open status",
      "to": "\"done\"",
      "maker": "A person",
      "sentence": "A person answers the review of a draft.",
      "conditions": {
        "task": []
      },
      "full_sentence": "A person moves a task or a bug from any open status to \"done\". A person answers the review of a draft."
    },
    {
      "id": "parts-finished",
      "kinds": [
        "part",
        "task"
      ],
      "from": "any status",
      "to": "\"done\"",
      "maker": "Vertair itself",
      "sentence": "Every item under this one is done.",
      "conditions": {
        "part": [
          "A part is not done yet.",
          "An audit pass needs a recorded verdict. An audit needs a pass."
        ],
        "task": [
          "A part is not done yet.",
          "An audit pass needs a recorded verdict. An audit needs a pass."
        ]
      },
      "full_sentence": "Vertair itself moves a part of a story, a task or a bug from any status to \"done\". Every item under this one is done."
    },
    {
      "id": "story-parts-finished",
      "kinds": [
        "story"
      ],
      "from": "any open status except \"in-review\"",
      "to": "\"in-review\"",
      "maker": "Vertair itself",
      "sentence": "Every part of the story is done. The Quality Engineer holds the story, so it gets no story check.",
      "conditions": {
        "story": [
          "A part is not done yet."
        ]
      },
      "full_sentence": "Vertair itself moves a story from any open status except \"in-review\" to \"in-review\". Every part of the story is done. The Quality Engineer holds the story, so it gets no story check."
    },
    {
      "id": "story-check-passed",
      "kinds": [
        "story"
      ],
      "from": "any open status except \"in-review\"",
      "to": "\"in-review\"",
      "maker": "Vertair itself",
      "sentence": "The check of the story on Beta passed.",
      "conditions": {
        "story": [
          "The check on Beta did not pass, or a newer delivery replaced it."
        ]
      },
      "full_sentence": "Vertair itself moves a story from any open status except \"in-review\" to \"in-review\". The check of the story on Beta passed."
    },
    {
      "id": "blockers-finished",
      "kinds": [
        "story",
        "part",
        "task",
        "release",
        "decision"
      ],
      "from": "\"waiting-on-dependency\"",
      "to": "\"ready\"",
      "maker": "Vertair itself",
      "sentence": "Every item that this one waited for is done.",
      "conditions": {
        "story": [
          "Another item that blocks this one is not done yet."
        ],
        "part": [
          "Another item that blocks this one is not done yet."
        ],
        "task": [
          "Another item that blocks this one is not done yet."
        ],
        "release": [
          "Another item that blocks this one is not done yet."
        ],
        "decision": [
          "Another item that blocks this one is not done yet."
        ]
      },
      "full_sentence": "Vertair itself moves a story, a part of a story, a task, a bug, a release or a decision from \"waiting-on-dependency\" to \"ready\". Every item that this one waited for is done."
    },
    {
      "id": "decision-answer-recorded",
      "kinds": [
        "part",
        "task"
      ],
      "from": "\"proposed\"",
      "to": "\"ready\"",
      "maker": "Vertair itself",
      "sentence": "The person answered the decision, so its recording starts.",
      "conditions": {
        "part": [],
        "task": []
      },
      "full_sentence": "Vertair itself moves a part of a story, a task or a bug from \"proposed\" to \"ready\". The person answered the decision, so its recording starts."
    },
    {
      "id": "part-on-beta",
      "kinds": [
        "part"
      ],
      "from": "any open status",
      "to": "\"done\"",
      "maker": "Vertair itself",
      "sentence": "The merged change runs on Beta.",
      "conditions": {
        "part": [
          "The change does not run on Beta yet."
        ]
      },
      "full_sentence": "Vertair itself moves a part of a story from any open status to \"done\". The merged change runs on Beta."
    },
    {
      "id": "work-on-beta",
      "kinds": [
        "story",
        "task"
      ],
      "from": "any open status",
      "to": "\"in-review\"",
      "maker": "Vertair itself",
      "sentence": "The merged change runs on Beta. Now a person looks at it.",
      "conditions": {
        "story": [
          "The change does not run on Beta yet.",
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "task": [
          "The change does not run on Beta yet.",
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ]
      },
      "full_sentence": "Vertair itself moves a story, a task or a bug from any open status to \"in-review\". The merged change runs on Beta. Now a person looks at it."
    },
    {
      "id": "candidate-built",
      "kinds": [
        "release"
      ],
      "from": "\"in-progress\"",
      "to": "\"in-review\"",
      "maker": "Vertair itself",
      "sentence": "The release candidate is built.",
      "conditions": {
        "release": []
      },
      "full_sentence": "Vertair itself moves a release from \"in-progress\" to \"in-review\". The release candidate is built."
    },
    {
      "id": "candidate-refused",
      "kinds": [
        "release"
      ],
      "from": "\"in-progress\"",
      "to": "\"proposed\"",
      "maker": "Vertair itself",
      "sentence": "The release candidate cannot be made. A comment says why.",
      "conditions": {
        "release": []
      },
      "full_sentence": "Vertair itself moves a release from \"in-progress\" to \"proposed\". The release candidate cannot be made. A comment says why."
    },
    {
      "id": "pass-refused",
      "kinds": [
        "task"
      ],
      "from": "any open status",
      "to": "\"cancelled\"",
      "maker": "Vertair itself",
      "sentence": "An audit pass may not start with this session, and a new pass takes its place.",
      "conditions": {
        "task": []
      },
      "full_sentence": "Vertair itself moves a task or a bug from any open status to \"cancelled\". An audit pass may not start with this session, and a new pass takes its place."
    },
    {
      "id": "audit-passed",
      "kinds": [
        "task"
      ],
      "from": "any open status",
      "to": "\"done\"",
      "maker": "Vertair itself",
      "sentence": "A pass of the audit found nothing that must change.",
      "conditions": {
        "task": [
          "An audit pass needs a recorded verdict. An audit needs a pass."
        ]
      },
      "full_sentence": "Vertair itself moves a task or a bug from any open status to \"done\". A pass of the audit found nothing that must change."
    },
    {
      "id": "pass-recorded",
      "kinds": [
        "task"
      ],
      "from": "any open status",
      "to": "\"done\"",
      "maker": "Vertair itself",
      "sentence": "The audit pass has its verdict.",
      "conditions": {
        "task": [
          "An audit pass needs a recorded verdict. An audit needs a pass."
        ]
      },
      "full_sentence": "Vertair itself moves a task or a bug from any open status to \"done\". The audit pass has its verdict."
    },
    {
      "id": "split-refused",
      "kinds": [
        "story",
        "part",
        "task"
      ],
      "from": "any status",
      "to": "\"needs-clarification\"",
      "maker": "Vertair itself",
      "sentence": "The split of this item into parts was refused. A comment says why.",
      "conditions": {
        "story": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "part": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "task": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ]
      },
      "full_sentence": "Vertair itself moves a story, a part of a story, a task or a bug from any status to \"needs-clarification\". The split of this item into parts was refused. A comment says why."
    },
    {
      "id": "split-off",
      "kinds": [
        "part",
        "task"
      ],
      "from": "\"proposed\" or \"waiting-on-dependency\"",
      "to": "\"ready\"",
      "maker": "Vertair itself",
      "sentence": "The item was split off from its parent, and nothing blocks it.",
      "conditions": {
        "part": [
          "Another item that blocks this one is not done yet."
        ],
        "task": [
          "Another item that blocks this one is not done yet."
        ]
      },
      "full_sentence": "Vertair itself moves a part of a story, a task or a bug from \"proposed\" or \"waiting-on-dependency\" to \"ready\". The item was split off from its parent, and nothing blocks it."
    },
    {
      "id": "work-started",
      "kinds": [
        "story",
        "part",
        "task"
      ],
      "from": "\"ready\"",
      "to": "\"in-progress\"",
      "maker": "Vertair itself",
      "sentence": "An agent starts the work.",
      "conditions": {
        "story": [],
        "part": [],
        "task": []
      },
      "full_sentence": "Vertair itself moves a story, a part of a story, a task or a bug from \"ready\" to \"in-progress\". An agent starts the work."
    },
    {
      "id": "work-started-again",
      "kinds": [
        "story",
        "part",
        "task"
      ],
      "from": "any status",
      "to": "\"in-progress\"",
      "maker": "Vertair itself",
      "sentence": "Vertair gives the item to its agent again.",
      "conditions": {
        "story": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "part": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "task": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ]
      },
      "full_sentence": "Vertair itself moves a story, a part of a story, a task or a bug from any status to \"in-progress\". Vertair gives the item to its agent again."
    },
    {
      "id": "agent-asks",
      "kinds": [
        "story",
        "part",
        "task"
      ],
      "from": "any status",
      "to": "\"needs-clarification\"",
      "maker": "Vertair itself",
      "sentence": "The agent needs an answer or a login, or Vertair refused its request.",
      "conditions": {
        "story": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "part": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "task": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ]
      },
      "full_sentence": "Vertair itself moves a story, a part of a story, a task or a bug from any status to \"needs-clarification\". The agent needs an answer or a login, or Vertair refused its request."
    },
    {
      "id": "blocker-ended",
      "kinds": [
        "story",
        "part",
        "task",
        "release",
        "decision"
      ],
      "from": "\"ready\" or \"waiting-on-dependency\"",
      "to": "\"needs-clarification\"",
      "maker": "Vertair itself",
      "sentence": "An item that this one waits for failed or was cancelled.",
      "conditions": {
        "story": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "part": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "task": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "release": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "decision": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ]
      },
      "full_sentence": "Vertair itself moves a story, a part of a story, a task, a bug, a release or a decision from \"ready\" or \"waiting-on-dependency\" to \"needs-clarification\". An item that this one waits for failed or was cancelled."
    },
    {
      "id": "work-stuck",
      "kinds": [
        "story",
        "part",
        "task"
      ],
      "from": "any status except \"done\" and \"cancelled\"",
      "to": "\"needs-clarification\"",
      "maker": "Vertair itself",
      "sentence": "The work does not get further by itself: the agent ended twice without a result, it could not solve a merge conflict, or the corrections after a failed check did not help.",
      "conditions": {
        "story": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "part": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "task": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ]
      },
      "full_sentence": "Vertair itself moves a story, a part of a story, a task or a bug from any status except \"done\" and \"cancelled\" to \"needs-clarification\". The work does not get further by itself: the agent ended twice without a result, it could not solve a merge conflict, or the corrections after a failed check did not help."
    },
    {
      "id": "corrections-go-on",
      "kinds": [
        "story",
        "part",
        "task"
      ],
      "from": "\"needs-clarification\"",
      "to": "\"in-progress\"",
      "maker": "Vertair itself",
      "sentence": "Vertair goes on with the corrections.",
      "conditions": {
        "story": [
          "The item is not stopped for a person, or a story check stopped it."
        ],
        "part": [
          "The item is not stopped for a person, or a story check stopped it."
        ],
        "task": [
          "The item is not stopped for a person, or a story check stopped it."
        ]
      },
      "full_sentence": "Vertair itself moves a story, a part of a story, a task or a bug from \"needs-clarification\" to \"in-progress\". Vertair goes on with the corrections."
    },
    {
      "id": "usage-limit",
      "kinds": [
        "story",
        "part",
        "task"
      ],
      "from": "any status",
      "to": "\"ready\"",
      "maker": "Vertair itself",
      "sentence": "A usage limit was reached. Vertair starts the work again later.",
      "conditions": {
        "story": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope.",
          "Another item that blocks this one is not done yet."
        ],
        "part": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope.",
          "Another item that blocks this one is not done yet."
        ],
        "task": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope.",
          "Another item that blocks this one is not done yet."
        ]
      },
      "full_sentence": "Vertair itself moves a story, a part of a story, a task or a bug from any status to \"ready\". A usage limit was reached. Vertair starts the work again later."
    },
    {
      "id": "work-failed",
      "kinds": [
        "story",
        "part",
        "task"
      ],
      "from": "any status",
      "to": "\"failed\"",
      "maker": "Vertair itself",
      "sentence": "The agent reports a failure, or its session failed too often.",
      "conditions": {
        "story": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "part": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ],
        "task": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ]
      },
      "full_sentence": "Vertair itself moves a story, a part of a story, a task or a bug from any status to \"failed\". The agent reports a failure, or its session failed too often."
    },
    {
      "id": "work-stopped",
      "kinds": [
        "story",
        "part",
        "task"
      ],
      "from": "any status",
      "to": "\"cancelled\"",
      "maker": "Vertair itself",
      "sentence": "The agent reports that the work was cancelled or refused.",
      "conditions": {
        "story": [],
        "part": [],
        "task": []
      },
      "full_sentence": "Vertair itself moves a story, a part of a story, a task or a bug from any status to \"cancelled\". The agent reports that the work was cancelled or refused."
    },
    {
      "id": "draft-finished",
      "kinds": [
        "part",
        "task"
      ],
      "from": "any status except \"done\" and \"cancelled\"",
      "to": "\"done\"",
      "maker": "Vertair itself",
      "sentence": "The agent finished work that needs no pull request.",
      "conditions": {
        "part": [
          "An audit pass needs a recorded verdict. An audit needs a pass."
        ],
        "task": [
          "An audit pass needs a recorded verdict. An audit needs a pass."
        ]
      },
      "full_sentence": "Vertair itself moves a part of a story, a task or a bug from any status except \"done\" and \"cancelled\" to \"done\". The agent finished work that needs no pull request."
    },
    {
      "id": "decision-closed",
      "kinds": [
        "decision"
      ],
      "from": "any status",
      "to": "\"done\"",
      "maker": "Vertair itself",
      "sentence": "Vertair closes the decision when it stores the record of the answer.",
      "conditions": {
        "decision": [
          "A decision that went back to the one who asked cannot be closed. Vertair itself closes a decision only when it stores the record of the answer."
        ]
      },
      "full_sentence": "Vertair itself moves a decision from any status to \"done\". Vertair closes the decision when it stores the record of the answer."
    },
    {
      "id": "decision-sent-back",
      "kinds": [
        "decision"
      ],
      "from": "any open status",
      "to": "\"needs-clarification\"",
      "maker": "Vertair itself",
      "sentence": "The person's answer does not settle the question, so the decision goes back to the one who asked.",
      "conditions": {
        "decision": []
      },
      "full_sentence": "Vertair itself moves a decision from any open status to \"needs-clarification\". The person's answer does not settle the question, so the decision goes back to the one who asked."
    },
    {
      "id": "decision-put-again",
      "kinds": [
        "decision"
      ],
      "from": "any open status",
      "to": "\"cancelled\"",
      "maker": "Vertair itself",
      "sentence": "The one who asked put the decision again, so the earlier one ends.",
      "conditions": {
        "decision": []
      },
      "full_sentence": "Vertair itself moves a decision from any open status to \"cancelled\". The one who asked put the decision again, so the earlier one ends."
    },
    {
      "id": "decision-answered",
      "kinds": [
        "decision"
      ],
      "from": "any open status",
      "to": "\"in-progress\"",
      "maker": "Vertair itself",
      "sentence": "The person's answer settles the decision, and Vertair records the answer.",
      "conditions": {
        "decision": []
      },
      "full_sentence": "Vertair itself moves a decision from any open status to \"in-progress\". The person's answer settles the decision, and Vertair records the answer."
    },
    {
      "id": "correction-prepared",
      "kinds": [
        "part"
      ],
      "from": "\"proposed\"",
      "to": "\"ready\"",
      "maker": "Vertair itself",
      "sentence": "The check of the story on Beta failed, so Vertair prepared a task that corrects it.",
      "conditions": {
        "part": [
          "Another item that blocks this one is not done yet."
        ]
      },
      "full_sentence": "Vertair itself moves a part of a story from \"proposed\" to \"ready\". The check of the story on Beta failed, so Vertair prepared a task that corrects it."
    },
    {
      "id": "check-prepared",
      "kinds": [
        "story"
      ],
      "from": "\"proposed\"",
      "to": "\"ready\"",
      "maker": "Vertair itself",
      "sentence": "The check is ready for the Quality Engineer.",
      "conditions": {
        "story": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope.",
          "Another item that blocks this one is not done yet."
        ]
      },
      "full_sentence": "Vertair itself moves a story from \"proposed\" to \"ready\". The check is ready for the Quality Engineer."
    },
    {
      "id": "check-finished",
      "kinds": [
        "story"
      ],
      "from": "any status except \"done\"",
      "to": "\"done\"",
      "maker": "Vertair itself",
      "sentence": "The Quality Engineer gave a verdict.",
      "conditions": {
        "story": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope.",
          "A delivered story is done only when a person accepts it.",
          "An audit pass needs a recorded verdict. An audit needs a pass."
        ]
      },
      "full_sentence": "Vertair itself moves a story from any status except \"done\" to \"done\". The Quality Engineer gave a verdict."
    },
    {
      "id": "check-not-needed",
      "kinds": [
        "story"
      ],
      "from": "any status except \"done\" and \"cancelled\"",
      "to": "\"cancelled\"",
      "maker": "Vertair itself",
      "sentence": "The check is not needed any more, or a newer one replaced it.",
      "conditions": {
        "story": []
      },
      "full_sentence": "Vertair itself moves a story from any status except \"done\" and \"cancelled\" to \"cancelled\". The check is not needed any more, or a newer one replaced it."
    },
    {
      "id": "check-tried-again",
      "kinds": [
        "story"
      ],
      "from": "\"failed\" or \"cancelled\"",
      "to": "\"ready\"",
      "maker": "Vertair itself",
      "sentence": "Vertair tries the check again.",
      "conditions": {
        "story": [
          "Another item that blocks this one is not done yet."
        ]
      },
      "full_sentence": "Vertair itself moves a story from \"failed\" or \"cancelled\" to \"ready\". Vertair tries the check again."
    },
    {
      "id": "check-too-late",
      "kinds": [
        "story"
      ],
      "from": "any open status",
      "to": "\"failed\"",
      "maker": "Vertair itself",
      "sentence": "No verdict arrived within 60 minutes.",
      "conditions": {
        "story": [
          "A story that leaves \"proposed\" needs its behavior, acceptance criteria, constraints, edge cases and out of scope."
        ]
      },
      "full_sentence": "Vertair itself moves a story from any open status to \"failed\". No verdict arrived within 60 minutes."
    },
    {
      "id": "outside-tool",
      "kinds": [
        "story",
        "part",
        "task",
        "release",
        "decision"
      ],
      "from": "any status",
      "to": "any status",
      "maker": "The outside tool",
      "sentence": "Where an outside tool records the status, Core follows that tool.",
      "conditions": {
        "story": [],
        "part": [],
        "task": [],
        "release": [],
        "decision": []
      },
      "full_sentence": "The outside tool moves any item but an approval from any status to any status. Where an outside tool records the status, Core follows that tool."
    }
  ],
  "starts": [
    {
      "kinds": [
        "story",
        "task"
      ],
      "sentence": "A story, a task or a bug starts at \"proposed\". A person writes the item and can choose another status."
    },
    {
      "kinds": [
        "part"
      ],
      "sentence": "A part of a story starts at \"proposed\" or \"waiting-on-dependency\". The Product Manager splits the story. A part that needs another one waits."
    },
    {
      "kinds": [
        "release"
      ],
      "sentence": "A release starts at \"proposed\". A person creates the release."
    },
    {
      "kinds": [
        "decision"
      ],
      "sentence": "A decision starts at \"ready\". An agent or a session asks a person."
    },
    {
      "kinds": [
        "approval"
      ],
      "sentence": "An approval starts at \"ready\". A document waits for a person's approval."
    }
  ],
  "paths": [
    {
      "id": "story",
      "name": "Story",
      "items": "Stories",
      "ends": "A person accepts it",
      "note": null,
      "steps": [
        {
          "type": "status",
          "statuses": [
            "proposed"
          ],
          "waits_for_person": true,
          "gate": null
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "hand-story",
              "from": "proposed",
              "to": "ready"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "ready"
          ],
          "waits_for_person": false,
          "gate": null
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "work-started",
              "from": "ready",
              "to": "in-progress"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "in-progress"
          ],
          "waits_for_person": false,
          "gate": null
        },
        {
          "type": "event",
          "name": "The split into parts",
          "text": "The Product Manager splits the story into parts. Each part then follows its own path.",
          "moves": []
        },
        {
          "type": "event",
          "name": "The work on the parts",
          "text": "The parts are built, checked and merged. The story stays \"in-progress\".",
          "moves": []
        },
        {
          "type": "event",
          "name": "Beta",
          "text": "The merged change is installed on Beta.",
          "moves": []
        },
        {
          "type": "event",
          "name": "The story check",
          "text": "Where the project has story checks, the Quality Engineer checks the finished story on Beta. The check is a work item of its own.",
          "moves": [
            "check-prepared",
            "check-finished",
            "check-not-needed",
            "check-tried-again",
            "check-too-late"
          ]
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "story-check-passed",
              "from": "in-progress",
              "to": "in-review"
            },
            {
              "id": "story-parts-finished",
              "from": "in-progress",
              "to": "in-review"
            },
            {
              "id": "work-on-beta",
              "from": "in-progress",
              "to": "in-review"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "in-review"
          ],
          "waits_for_person": true,
          "gate": {
            "decides": "A person",
            "pass": {
              "id": "story-accepted",
              "from": "in-review",
              "to": "done"
            },
            "fail": {
              "id": "story-rejected",
              "from": "in-review",
              "to": "in-progress"
            },
            "returns_to": "in-progress",
            "ends_at": null,
            "words": "Returns to in-progress."
          }
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "story-accepted",
              "from": "in-review",
              "to": "done"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "done"
          ],
          "waits_for_person": false,
          "gate": null
        }
      ],
      "exceptions": [
        {
          "type": "move",
          "id": "story-rejected",
          "from": "in-review",
          "to": "in-progress"
        },
        {
          "type": "move",
          "id": "correction-prepared",
          "from": "proposed",
          "to": "ready"
        }
      ]
    },
    {
      "id": "part",
      "name": "Part of a story",
      "items": "Parts of a story",
      "ends": "It closes itself when it runs on Beta",
      "note": null,
      "steps": [
        {
          "type": "status",
          "statuses": [
            "proposed",
            "waiting-on-dependency"
          ],
          "waits_for_person": false,
          "gate": null
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "split-off",
              "from": "proposed",
              "to": "ready"
            },
            {
              "id": "blockers-finished",
              "from": "waiting-on-dependency",
              "to": "ready"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "ready"
          ],
          "waits_for_person": false,
          "gate": null
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "work-started",
              "from": "ready",
              "to": "in-progress"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "in-progress"
          ],
          "waits_for_person": false,
          "gate": null
        },
        {
          "type": "event",
          "name": "Development",
          "text": "The agent builds the change and opens a pull request.",
          "moves": []
        },
        {
          "type": "event",
          "name": "The checks",
          "text": "The Quality Engineer checks the pull request. The check is a work item of its own. After a failed check the agent corrects the change.",
          "moves": [
            "check-prepared",
            "check-finished",
            "check-not-needed",
            "check-tried-again",
            "check-too-late"
          ]
        },
        {
          "type": "event",
          "name": "The merge",
          "text": "The change is merged. This changes no status.",
          "moves": []
        },
        {
          "type": "event",
          "name": "Beta",
          "text": "The merged change is installed on Beta.",
          "moves": []
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "part-on-beta",
              "from": "in-progress",
              "to": "done"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "done"
          ],
          "waits_for_person": false,
          "gate": null
        }
      ],
      "exceptions": [
        {
          "type": "move",
          "id": "draft-finished",
          "from": "any status",
          "to": "done"
        },
        {
          "type": "move",
          "id": "parts-finished",
          "from": "any status",
          "to": "done"
        }
      ]
    },
    {
      "id": "task",
      "name": "Task or bug",
      "items": "Tasks and bugs",
      "ends": "It waits at \"in-review\" until a person closes it",
      "note": "Every type without a path of its own moves this way too.",
      "steps": [
        {
          "type": "status",
          "statuses": [
            "proposed"
          ],
          "waits_for_person": true,
          "gate": null
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "hand-task",
              "from": "proposed",
              "to": "ready"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "ready"
          ],
          "waits_for_person": false,
          "gate": null
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "work-started",
              "from": "ready",
              "to": "in-progress"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "in-progress"
          ],
          "waits_for_person": false,
          "gate": null
        },
        {
          "type": "event",
          "name": "Development",
          "text": "The agent builds the change and opens a pull request.",
          "moves": []
        },
        {
          "type": "event",
          "name": "The checks",
          "text": "The Quality Engineer checks the pull request. The check is a work item of its own. After a failed check the agent corrects the change.",
          "moves": [
            "check-prepared",
            "check-finished",
            "check-not-needed",
            "check-tried-again",
            "check-too-late"
          ]
        },
        {
          "type": "event",
          "name": "The merge",
          "text": "The change is merged. This changes no status.",
          "moves": []
        },
        {
          "type": "event",
          "name": "Beta",
          "text": "The merged change is installed on Beta.",
          "moves": []
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "work-on-beta",
              "from": "in-progress",
              "to": "in-review"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "in-review"
          ],
          "waits_for_person": true,
          "gate": {
            "decides": "A person",
            "pass": {
              "id": "hand-task",
              "from": "in-review",
              "to": "done"
            },
            "fail": {
              "id": "hand-task",
              "from": "in-review",
              "to": "in-progress"
            },
            "returns_to": "in-progress",
            "ends_at": null,
            "words": "Returns to in-progress."
          }
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "hand-task",
              "from": "in-review",
              "to": "done"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "done"
          ],
          "waits_for_person": false,
          "gate": null
        }
      ],
      "exceptions": [
        {
          "type": "move",
          "id": "draft-finished",
          "from": "any status",
          "to": "done"
        },
        {
          "type": "move",
          "id": "draft-sent-back",
          "from": "done",
          "to": "ready"
        },
        {
          "type": "move",
          "id": "draft-answered",
          "from": "any open status",
          "to": "done"
        },
        {
          "type": "move",
          "id": "parts-finished",
          "from": "any status",
          "to": "done"
        },
        {
          "type": "move",
          "id": "decision-answer-recorded",
          "from": "proposed",
          "to": "ready"
        },
        {
          "type": "event",
          "name": "An audit",
          "text": "An audit checks documents before the build. It is an item of its own, with its passes below it, and it ends by itself when a pass finds nothing that must change.",
          "moves": [
            "pass-recorded",
            "pass-refused",
            "audit-passed"
          ]
        }
      ]
    },
    {
      "id": "release",
      "name": "Release",
      "items": "Releases",
      "ends": "A person approves it, and production follows",
      "note": null,
      "steps": [
        {
          "type": "status",
          "statuses": [
            "proposed"
          ],
          "waits_for_person": true,
          "gate": null
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "release-requested",
              "from": "proposed",
              "to": "in-progress"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "in-progress"
          ],
          "waits_for_person": false,
          "gate": null
        },
        {
          "type": "event",
          "name": "The build of the candidate",
          "text": "Vertair collects what runs on Beta and builds the release candidate.",
          "moves": []
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "candidate-built",
              "from": "in-progress",
              "to": "in-review"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "in-review"
          ],
          "waits_for_person": true,
          "gate": {
            "decides": "A person",
            "pass": {
              "id": "release-approved",
              "from": "in-review",
              "to": "done"
            },
            "fail": {
              "id": "release-cancelled",
              "from": "in-review",
              "to": "cancelled"
            },
            "returns_to": "proposed",
            "ends_at": "cancelled",
            "words": "Ends at cancelled. A new item starts at proposed."
          }
        },
        {
          "type": "event",
          "name": "The release check",
          "text": "The Quality Engineer checks the candidate. The check is a work item of its own.",
          "moves": [
            "check-prepared",
            "check-finished",
            "check-not-needed",
            "check-too-late",
            "check-run-again"
          ]
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "release-approved",
              "from": "in-review",
              "to": "done"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "done"
          ],
          "waits_for_person": false,
          "gate": null
        },
        {
          "type": "event",
          "name": "Production",
          "text": "The approved release is merged and installed in production. This changes no status.",
          "moves": []
        }
      ],
      "exceptions": [
        {
          "type": "move",
          "id": "candidate-refused",
          "from": "in-progress",
          "to": "proposed"
        },
        {
          "type": "move",
          "id": "release-cancelled",
          "from": "any status",
          "to": "cancelled"
        },
        {
          "type": "move",
          "id": "check-run-again",
          "from": "failed",
          "to": "ready"
        }
      ]
    },
    {
      "id": "decision",
      "name": "Decision",
      "items": "Decisions",
      "ends": "The person marks it done, or Vertair closes it once the answer is recorded",
      "note": null,
      "steps": [
        {
          "type": "status",
          "statuses": [
            "ready"
          ],
          "waits_for_person": true,
          "gate": null
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "decision-answered",
              "from": "ready",
              "to": "in-progress"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "in-progress"
          ],
          "waits_for_person": false,
          "gate": null
        },
        {
          "type": "event",
          "name": "The record of the answer",
          "text": "A task writes the answer into the document that it belongs to.",
          "moves": []
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "decision-marked-done",
              "from": "in-progress",
              "to": "done"
            },
            {
              "id": "decision-closed",
              "from": "in-progress",
              "to": "done"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "done"
          ],
          "waits_for_person": false,
          "gate": null
        }
      ],
      "exceptions": [
        {
          "type": "move",
          "id": "decision-sent-back",
          "from": "any open status",
          "to": "needs-clarification"
        },
        {
          "type": "move",
          "id": "decision-put-again",
          "from": "any open status",
          "to": "cancelled"
        }
      ]
    },
    {
      "id": "approval",
      "name": "Approval",
      "items": "Approvals",
      "ends": "The person approves it or sends it back",
      "note": null,
      "steps": [
        {
          "type": "status",
          "statuses": [
            "ready"
          ],
          "waits_for_person": true,
          "gate": {
            "decides": "A person",
            "pass": {
              "id": "approval-given",
              "from": "ready",
              "to": "done"
            },
            "fail": {
              "id": "approval-sent-back",
              "from": "ready",
              "to": "cancelled"
            },
            "returns_to": "ready",
            "ends_at": "cancelled",
            "words": "Ends at cancelled. A new item starts at ready."
          }
        },
        {
          "type": "moves",
          "moves": [
            {
              "id": "approval-given",
              "from": "ready",
              "to": "done"
            },
            {
              "id": "approval-sent-back",
              "from": "ready",
              "to": "cancelled"
            }
          ]
        },
        {
          "type": "status",
          "statuses": [
            "done",
            "cancelled"
          ],
          "waits_for_person": false,
          "gate": null
        }
      ],
      "exceptions": []
    }
  ],
  "on_the_way": {
    "sentence": "This can happen to stories, parts of a story, tasks and bugs. A release and a decision can also wait for another item.",
    "groups": [
      {
        "name": "Waiting for another item",
        "waits_for_person": false,
        "moves": [
          "blocker-ended"
        ],
        "starts": [
          "A part of a story starts at \"proposed\" or \"waiting-on-dependency\". The Product Manager splits the story. A part that needs another one waits."
        ],
        "way_back": [
          "blockers-finished"
        ],
        "way_back_text": null
      },
      {
        "name": "A question to a person",
        "waits_for_person": true,
        "moves": [
          "agent-asks",
          "work-stuck",
          "split-refused"
        ],
        "starts": [],
        "way_back": [
          "work-resumed",
          "corrections-go-on",
          "hand-story",
          "hand-part",
          "hand-task"
        ],
        "way_back_text": null
      },
      {
        "name": "A usage limit",
        "waits_for_person": false,
        "moves": [
          "usage-limit"
        ],
        "starts": [],
        "way_back": [
          "work-started"
        ],
        "way_back_text": "Vertair starts the work again by itself."
      },
      {
        "name": "A failure",
        "waits_for_person": false,
        "moves": [
          "work-failed"
        ],
        "starts": [],
        "way_back": [],
        "way_back_text": "A person sets \"ready\", and the work starts again."
      },
      {
        "name": "A cancellation",
        "waits_for_person": false,
        "moves": [
          "work-stopped",
          "hand-story",
          "hand-part",
          "hand-task"
        ],
        "starts": [],
        "way_back": [],
        "way_back_text": "A person can set \"ready\" again."
      }
    ]
  }
};
