# One-step rewind

Rolls the last Turn of a conversation — and the workspace files that Turn
changed — back to the moment before that Turn started. It is a hard one-step
limit.

## Using it

Run `/rewind`. A confirmation dialog lists every file the Turn changed, warns
about any file that was edited again after the Turn finished, and offers
**确认撤回 / 取消**. On confirmation the window continues in a new conversation
that ends where the rewound Turn began; the old conversation is hidden from the
sidebar and deleted three days later.

If the last Turn is still running, the command refuses; interrupt with Esc
first, then rewind. A running Turn is never rewound.

The Turn's original text is printed in the result so it can be copied, edited,
and sent again. Images and file attachments are not restored; re-attach them if
the new message needs them.

## What it covers

Covered: the conversation history of the Turn, and the workspace files it
changed — including edits made by shell commands, because the file half is a
whole-tree snapshot rather than a record of file-tool calls.

Not covered, and stated in every confirmation: scheduled tasks, goals created
during the Turn, subagent output, and external side effects such as requests
already sent to a network service.

## How the file half works

Each Turn is preceded by a commit into a private git repository kept in the
temporary directory. Its `GIT_DIR` lives outside the project and its
`GIT_WORK_TREE` points at the Session's working directory, so the project's own
repository — or the absence of one — is never touched, and `node_modules`,
build output, and the project's own ignore rules are excluded.

If a snapshot cannot be taken (it takes longer than 20 seconds, or git fails),
that Turn is reported as non-rewindable instead of rewinding the conversation
while leaving the files behind.

## How the window follows the rewind

The Host cannot select a conversation — only the browser can. So the command
returns the new conversation's identity, the browser selects it, and only then
is the old conversation archived. Archiving happens about a second later
because archiving the open conversation would otherwise clear the window.

## Limits

- The snapshot lives only while this Host process is running: a conversation
  reopened after a restart has no rewind point for its earlier Turns.
- Content ignored by the project's `.gitignore` is not restored.
- A rewind never merges: a file modified after the Turn is overwritten, and the
  dialog says so before anything is touched.
- There is no button and no composer prefill: copy the text from the result.
- The three-day cleanup removes the archived conversation's log directory
  directly, because DSH offers no API for deleting a stored Session; the search
  index drops it on its next reconciliation.
